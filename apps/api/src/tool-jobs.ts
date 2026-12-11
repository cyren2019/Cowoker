import { Inject } from '@nestjs/common';
import { mkdirSync } from 'node:fs';
import { Pool } from 'pg';
import { missingRequiredArtifacts, nodeArtifactSpecs } from './artifacts';
import { PG_POOL } from './db';
import type { RunEvent, RunState } from './engine';
import { errorMessage } from './errors';
import {
  ExecutorError,
  TimeoutError,
  ToolExecutor,
  type ExecutorArtifact,
  type HttpJob,
} from './executors';
import {
  PluginRegistry,
  validateOperationInput,
  type PluginOperation,
  type ResolvedOperation,
} from './plugins';
import type { GraphNode } from './projects';
import {
  parseToolNodeConfig,
  toolPollDelayMs,
  withNodeTimeout,
  type ToolNodeConfig,
} from './tool-nodes';

/** DI tokens: one shared executor/store so in-memory job state is not split. */
export const TOOL_JOBS = 'TOOL_JOBS';
export const EXTERNAL_JOBS = 'EXTERNAL_JOBS';
export const PLUGIN_SOURCES = 'PLUGIN_SOURCES';

/** A run as the tool-job service needs it: identity, graph and live state. */
export interface ToolRun {
  id: string;
  projectId: string;
  /** Immutable, validated pipeline snapshot the run binds to. */
  pipeline?: { nodes: GraphNode[] };
  state: RunState;
}

/** Durable record of an accepted external job (v1 spec §5.8). */
export interface ExternalJobRow {
  jobId: string;
  runId: string;
  nodeId: string;
  origin: string;
  deadline: number;
  pluginId: string;
  pluginVersion: string;
  operationId: string;
}

export interface ExternalJobStore {
  /** Written before the run records the job, so a restart can resume it. */
  save(row: ExternalJobRow): Promise<void>;
  settle(jobId: string, status: 'done' | 'failed' | 'cancelled'): Promise<void>;
  /** Jobs still polling, oldest first. */
  active(): Promise<ExternalJobRow[]>;
}

/** The plugin manifests available to tool nodes; empty when none installed. */
export interface PluginSources {
  readonly registry?: PluginRegistry;
}

/** Appends run events for the nodes this service drives. */
export interface RunEventSink {
  appendSystem(
    runId: string,
    event: Partial<RunEvent> & { type: string },
  ): Promise<RunState>;
}

export interface ToolJobServiceOptions {
  executor: ToolExecutor;
  /** The manifest registry; absent means no plugin is installed. */
  sources: PluginSources;
  sink: RunEventSink;
  /** A node's declared plugin secrets, resolved by name. */
  secrets: (run: ToolRun | null, nodeId: string, declared: string[]) => Promise<Record<string, string>>;
  /** The node's private directory. */
  workspace: (run: ToolRun, nodeId: string) => string;
  /** Reads the latest persisted run (there is no other source after restart). */
  loadRun?: (runId: string) => Promise<ToolRun | null>;
  store?: ExternalJobStore;
  /** Domain audit for accepted/completed/failed jobs; failures are logged. */
  audit?: (action: string, target: string, detail: Record<string, unknown>) => Promise<void>;
  /** Poll cadence; defaults to the declared interval with 1.5x backoff. */
  pollDelay?: (previousDelayMs?: number, operation?: PluginOperation) => number;
  /** Test hook that replaces waiting between polls. */
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

export type StartResult =
  /** Executor completed synchronously; `node.done` was written. */
  | { kind: 'completed' }
  /** Accepted; `node.external` was written. Polling continues in the background. */
  | { kind: 'accepted'; jobId: string }
  /** The attempt ended in `node.fail`; polling either finished or never started. */
  | { kind: 'failed'; error: string };

const DEFAULT_TIMEOUT_SECONDS = 30;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class ConfigError extends Error {}

/** The graph node a run binds for `nodeId`; null when it is not in the graph. */
export function nodeOf(run: ToolRun, nodeId: string): GraphNode | null {
  return run.pipeline?.nodes.find((node) => node.id === nodeId) ?? null;
}

/**
 * Drives a tool node's operation through the executor (v1 spec §5.8):
 * submit → completed, or accepted + jobId → poll → done/failed. Declared
 * outputs are checked before any `done`, so a missing artifact cannot finish
 * the node.
 */
export class ToolJobService {
  private readonly executor: ToolExecutor;
  private readonly sink: RunEventSink;
  private readonly options: ToolJobServiceOptions;
  private readonly polling = new Map<string, Promise<void>>();
  private readonly cancelled = new Set<string>();
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (message: string) => void;
  private closed = false;

  constructor(options: ToolJobServiceOptions) {
    this.options = options;
    this.executor = options.executor;
    this.sink = options.sink;
    this.sleep = options.sleep ?? wait;
    this.log = options.log ?? ((message) => console.log(`[tool-jobs] ${message}`));
  }

  /**
   * Submits a ready tool node. A binding that is not installed fails the node
   * as retryable after `node.start`: fixing the install and retrying is enough.
   */
  async start(run: ToolRun, nodeId: string): Promise<StartResult> {
    // A retry after an explicit cancel is a fresh attempt.
    this.cancelled.delete(`${run.id}:${nodeId}`);
    await this.sink.appendSystem(run.id, { type: 'node.start', nodeId });

    let binding: ResolvedOperation;
    let config: ToolNodeConfig;
    let secrets: Record<string, string>;
    try {
      config = this.config(run, nodeId);
      binding = this.resolve(config);
      secrets = await this.options.secrets(run, nodeId, binding.operation.secrets);
      for (const name of binding.operation.secrets) {
        if (!secrets[name]) {
          throw new ConfigError(`缺少插件密钥 ${name}：项目未配置对应凭据`);
        }
      }
    } catch (error) {
      const message = errorMessage(error);
      await this.fail(run, nodeId, message, { retryable: true });
      return { kind: 'failed', error: message };
    }

    const operation = withNodeTimeout(binding.operation, config.timeoutSeconds);
    const workspace = this.options.workspace(run, nodeId);
    mkdirSync(workspace, { recursive: true });

    try {
      const result = await this.executor.submit({
        manifest: binding.manifest,
        operation,
        input: config.inputs,
        workspace,
        secrets,
        env: config.env,
      });

      if (result.status === 'accepted') {
        const recorded = await this.accepted(run, nodeId, binding, operation, result.jobId);
        return recorded
          ? { kind: 'accepted', jobId: result.jobId }
          : { kind: 'failed', error: '节点已取消，外部作业已删除' };
      }

      const artifacts = await this.checkOutputs(run, nodeId, result.artifacts);
      if (artifacts === null) return { kind: 'failed', error: '交付物检查未通过' };
      await this.sink.appendSystem(run.id, {
        type: 'node.done',
        nodeId,
        result: result.result,
        artifacts,
      });
      await this.record('tool.node.completed', run.id, nodeId, {
        artifacts: artifacts.map((artifact) => artifact.path),
      });
      return { kind: 'completed' };
    } catch (error) {
      const message = errorMessage(error);
      await this.fail(run, nodeId, message, {});
      return { kind: 'failed', error: message };
    }
  }

  /** Cancels a node's external jobs; returns the job ids that were deleted. */
  async cancel(runId: string, nodeId: string): Promise<string[]> {
    this.cancelled.add(`${runId}:${nodeId}`);
    return this.cancelRows(await this.rowsFor(runId, nodeId));
  }

  /** Cancels every external job of a run; returns the deleted job ids. */
  async cancelRun(runId: string): Promise<string[]> {
    const rows = ((await this.options.store?.active()) ?? []).filter(
      (row) => row.runId === runId,
    );
    for (const row of rows) this.cancelled.add(`${row.runId}:${row.nodeId}`);
    return this.cancelRows(rows);
  }

  private async cancelRows(rows: ExternalJobRow[]): Promise<string[]> {
    const cancelled: string[] = [];
    for (const row of rows) {
      this.cancelled.add(row.jobId);
      await this.executor.cancelAt(row.origin, row.jobId);
      await this.settle(row.jobId, 'cancelled');
      cancelled.push(row.jobId);
    }
    return cancelled;
  }

  /**
   * Resumes polling for accepted jobs after a restart. A job whose plugin or
   * operation is gone fails with a readable reason; without that information
   * the job cannot be polled.
   */
  async resume(): Promise<void> {
    if (!this.options.store) return;
    for (const row of await this.options.store.active()) {
      const run = await this.options.loadRun?.(row.runId);
      const node = run?.state.nodes[row.nodeId];
      if (!run || !node) {
        await this.settle(row.jobId, 'failed');
        continue;
      }
      // The node already left `waiting_external` before the restart: the job
      // no longer owns it and must not poll again.
      if (node.status === 'done' || run.state.status === 'completed') {
        await this.settle(row.jobId, 'done');
        continue;
      }
      if (node.status === 'cancelled' || node.status === 'failed' || run.state.status === 'cancelled') {
        // §5.1: a cancelled run or node terminates its external jobs, even when
        // the process died before the DELETE went out.
        await this.cancelRows([row]);
        continue;
      }
      if (!this.resolvable(row)) {
        await this.settle(row.jobId, 'failed');
        await this.fail(
          run,
          row.nodeId,
          `外部作业 ${row.jobId} 无法恢复：插件 ${row.pluginId}@${row.pluginVersion} 的 operation ${row.operationId} 不可用`,
          {},
        );
        continue;
      }
      this.ensurePolling(row, run);
    }
  }

  private resolvable(row: ExternalJobRow): boolean {
    try {
      this.options.sources.registry?.operation(row.pluginId, row.operationId, row.pluginVersion);
      return Boolean(this.options.sources.registry);
    } catch {
      return false;
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.polling.values()]);
  }

  private config(run: ToolRun, nodeId: string): ToolNodeConfig {
    const graphNode = nodeOf(run, nodeId);
    if (!graphNode) throw new ConfigError(`未知工具节点：${nodeId}`);
    return parseToolNodeConfig(graphNode);
  }

  private resolve(config: ToolNodeConfig): ResolvedOperation {
    const registry = this.options.sources.registry;
    if (!registry) throw new ConfigError('工具插件未安装');
    const binding = registry.operation(config.pluginId, config.operationId, config.pluginVersion);
    const problems = validateOperationInput(binding.operation, config.inputs);
    if (problems.length) {
      throw new ConfigError(`输入不符合插件 schema：${problems.join('；')}`);
    }
    return binding;
  }

  /** Records acceptance; false means the node was cancelled in the meantime. */
  private async accepted(
    run: ToolRun,
    nodeId: string,
    binding: ResolvedOperation,
    operation: PluginOperation,
    jobId: string,
  ): Promise<boolean> {
    const endpoint = operation.executor.endpoint;
    if (!endpoint) throw new ExecutorError('http 插件缺少 endpoint');
    const row: ExternalJobRow = {
      jobId,
      runId: run.id,
      nodeId,
      origin: new URL(endpoint).origin,
      deadline: Date.now() + (operation.executor.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000,
      pluginId: binding.manifest.id,
      pluginVersion: binding.manifest.version,
      operationId: binding.operation.id,
    };

    await this.options.store?.save(row);
    try {
      await this.sink.appendSystem(run.id, { type: 'node.external', nodeId, jobId });
    } catch {
      // The node was cancelled while the submit was in flight: the accepted
      // job must not keep running unseen.
      this.cancelled.add(jobId);
      await this.executor.cancel(jobId);
      await this.settle(jobId, 'cancelled');
      return false;
    }
    this.ensurePolling(row, run);
    await this.record('tool.job.accepted', run.id, nodeId, {
      jobId,
      deadline: new Date(row.deadline).toISOString(),
    });
    return true;
  }

  private ensurePolling(row: ExternalJobRow, run: ToolRun): void {
    if (this.closed || this.polling.has(row.jobId)) return;
    this.restoreJob(row, run);
    const promise = this.poll(row)
      .catch((error) => this.log(`poll ${row.jobId}: ${errorMessage(error)}`))
      .finally(() => this.polling.delete(row.jobId));
    this.polling.set(row.jobId, promise);
  }

  /** A fresh process has no in-memory job; rebuild it from the durable row. */
  private restoreJob(row: ExternalJobRow, run: ToolRun): void {
    if (this.executor.state(row.jobId)) return;
    const registry = this.options.sources.registry;
    if (!registry) return;
    let binding: ResolvedOperation;
    try {
      binding = registry.operation(row.pluginId, row.operationId, row.pluginVersion);
    } catch {
      return;
    }
    const workspace = this.options.workspace(run, row.nodeId);
    const job: HttpJob = {
      jobId: row.jobId,
      manifest: binding.manifest,
      operation: binding.operation,
      workspace,
      origin: row.origin,
      deadline: row.deadline,
      secrets: {},
    };
    this.executor.restore(job);
  }

  private async poll(row: ExternalJobRow): Promise<void> {
    const operation = this.operationFor(row);
    let delay = this.options.pollDelay?.(undefined, operation) ?? toolPollDelayMs(operation);

    while (!this.closed) {
      if (this.cancelled.has(row.jobId) || this.cancelled.has(`${row.runId}:${row.nodeId}`)) return;
      await this.sleep(delay);
      if (this.closed) return;

      let result: Awaited<ReturnType<ToolExecutor['poll']>>;
      try {
        result = await this.executor.poll(row.jobId);
      } catch (error) {
        const reason =
          error instanceof TimeoutError
            ? error.message
            : /未知外部作业/.test(errorMessage(error))
              ? `外部作业 ${row.jobId} 已不存在或已过期`
              : errorMessage(error);
        await this.settle(row.jobId, 'failed');
        await this.failLatest(row, reason);
        return;
      }

      if (result.status === 'running') {
        delay =
          this.options.pollDelay?.(delay, operation) ?? toolPollDelayMs(operation, delay);
        continue;
      }

      // A cancellation may land while the poll was in flight; the run state
      // already recorded it, so this result must not complete the node.
      if (this.cancelled.has(row.jobId) || this.cancelled.has(`${row.runId}:${row.nodeId}`)) {
        return;
      }

      const run = await this.options.loadRun?.(row.runId);
      if (!run || !run.state.nodes[row.nodeId]) {
        await this.settle(row.jobId, 'done');
        return;
      }

      const artifacts = await this.checkOutputs(run, row.nodeId, result.artifacts);
      if (artifacts === null) {
        // The executor finished, but the node's own output check failed and
        // `node.fail` was already recorded. Settle the job as `done` because
        // the external work itself completed; the node, not the job, failed.
        await this.settle(row.jobId, 'done');
        return;
      }
      // Settle last: the row stays visible until its result is recorded.
      await this.sink.appendSystem(run.id, {
        type: 'node.done',
        nodeId: row.nodeId,
        result: result.result,
        artifacts,
      });
      await this.record('tool.node.completed', run.id, row.nodeId, {
        jobId: row.jobId,
        artifacts: artifacts.map((artifact) => artifact.path),
      });
      await this.settle(row.jobId, 'done');
      return;
    }
  }

  /**
   * Executor artifact checks cover the operation declaration; the node's own
   * output spec must also match before the node may be done.
   */
  private async checkOutputs(
    run: ToolRun,
    nodeId: string,
    artifacts: ExecutorArtifact[],
  ): Promise<ExecutorArtifact[] | null> {
    // §4.3 declares node outputs as `outputs` (or the `artifactSpecs` alias);
    // the shared helper accepts both, and a node override wins over a role card.
    const specs = nodeArtifactSpecs(nodeOf(run, nodeId)) ?? [];
    if (!specs.length) return artifacts;

    try {
      const missing = missingRequiredArtifacts(this.options.workspace(run, nodeId), specs);
      if (missing.length) {
        const text = missing.map((spec) => `${spec.name}（${spec.glob}）`).join('、');
        await this.fail(run, nodeId, `缺少交付物：${text}`, {});
        return null;
      }
    } catch (error) {
      await this.fail(run, nodeId, `无法检查输出声明：${errorMessage(error)}`, {});
      return null;
    }
    return artifacts;
  }

  private async failLatest(row: ExternalJobRow, error: string): Promise<void> {
    const run = await this.options.loadRun?.(row.runId);
    if (!run || !run.state.nodes[row.nodeId]) return;
    await this.fail(run, row.nodeId, error, {});
  }

  private async fail(
    run: ToolRun,
    nodeId: string,
    error: string,
    options: { retryable?: boolean },
  ): Promise<void> {
    try {
      await this.sink.appendSystem(run.id, {
        type: 'node.fail',
        nodeId,
        error,
        ...(options.retryable ? { retryable: true } : {}),
      });
    } catch (failure) {
      this.log(`fail ${run.id}/${nodeId}: ${errorMessage(failure)}`);
    }
    await this.record('tool.node.failed', run.id, nodeId, {
      error,
      ...(options.retryable ? { retryable: true } : {}),
    });
  }

  private async record(
    action: string,
    runId: string,
    nodeId: string,
    detail: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.options.audit?.(action, `${runId}/${nodeId}`, detail);
    } catch (error) {
      this.log(`audit ${action}: ${errorMessage(error)}`);
    }
  }

  private operationFor(row: ExternalJobRow): PluginOperation {
    try {
      return this.options.sources.registry!.operation(
        row.pluginId,
        row.operationId,
        row.pluginVersion,
      ).operation;
    } catch {
      return { id: row.operationId, executor: { type: 'http' }, artifacts: [], secrets: [] };
    }
  }

  private async rowsFor(runId: string, nodeId: string): Promise<ExternalJobRow[]> {
    const rows = (await this.options.store?.active()) ?? [];
    return rows.filter((row) => row.runId === runId && row.nodeId === nodeId);
  }

  private async settle(jobId: string, status: 'done' | 'failed' | 'cancelled'): Promise<void> {
    try {
      await this.options.store?.settle(jobId, status);
    } catch (error) {
      this.log(`settle ${jobId}: ${errorMessage(error)}`);
    }
  }
}

/** Postgres backing for accepted external jobs. */
export class PgExternalJobStore implements ExternalJobStore {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async save(row: ExternalJobRow): Promise<void> {
    await this.pool.query(
      `insert into external_jobs
         (job_id, run_id, node_id, origin, deadline, plugin_id, plugin_version, operation_id, status)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'submitted')
       on conflict (job_id) do nothing`,
      [
        row.jobId,
        row.runId,
        row.nodeId,
        row.origin,
        new Date(row.deadline).toISOString(),
        row.pluginId,
        row.pluginVersion,
        row.operationId,
      ],
    );
  }

  async settle(jobId: string, status: 'done' | 'failed' | 'cancelled'): Promise<void> {
    await this.pool.query(
      `update external_jobs
          set status = $2, updated_at = now()
        where job_id = $1 and status = 'submitted'`,
      [jobId, status],
    );
  }

  async active(): Promise<ExternalJobRow[]> {
    const { rows } = await this.pool.query(
      `select job_id, run_id, node_id, origin, deadline,
              plugin_id, plugin_version, operation_id
         from external_jobs
        where status = 'submitted'
        order by created_at, job_id`,
    );
    return rows.map((row) => ({
      jobId: row.job_id,
      runId: row.run_id,
      nodeId: row.node_id,
      origin: row.origin,
      deadline: new Date(row.deadline).getTime(),
      pluginId: row.plugin_id,
      pluginVersion: row.plugin_version,
      operationId: row.operation_id,
    }));
  }
}
