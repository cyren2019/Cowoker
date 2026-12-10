import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { recordAuditSafely, type AuditSink } from './audit-sink';
import {
  COWOKER_LABELS,
  HARNESS_CONTAINER_KIND,
  stopFailureAction,
  type ContainerRunner,
} from './container-runner';
import { errorMessage } from './errors';
import { DATA_DIR } from './paths';

/** A directory an agent may read as an input: an upstream node's private directory. */
export interface UpstreamDirectory {
  nodeId: string;
  dir: string;
}

export interface AgentExecution {
  runId: string;
  projectId: string;
  nodeId: string;
  nodeName: string;
  round: number;
  attempt: number;
  /** Host path of the node private directory. */
  nodeDir: string;
  upstream: UpstreamDirectory[];
}

export type AgentRunOutcome =
  | { ok: true; summary?: string }
  | { ok: false; error: string };

/**
 * Agent nodes execute only through this port (ADR-0004, ADR-0005).
 * The real implementation runs a harness container; tests and local demos use
 * FakeAgentRuntime via an explicit AGENT_RUNTIME=fake opt-in.
 */
export interface AgentRuntime {
  execute(execution: AgentExecution): Promise<AgentRunOutcome>;
  shutdown(): Promise<void>;
}

/** Run-state transitions the executor reports back to the coordinator. */
export interface AgentNodeSink {
  done(runId: string, nodeId: string, note?: string): Promise<void>;
  fail(runId: string, nodeId: string, error: string): Promise<void>;
}

export class AgentNodeExecutor {
  constructor(
    private readonly runtime: AgentRuntime,
    private readonly sink: AgentNodeSink,
    private readonly audit: AuditSink,
  ) {}

  async run(execution: AgentExecution): Promise<void> {
    const target = execution.runId;
    const detail = {
      nodeId: execution.nodeId,
      projectId: execution.projectId,
      round: execution.round,
      attempt: execution.attempt,
    };

    let outcome: AgentRunOutcome;
    try {
      outcome = await this.runtime.execute(execution);
    } catch (error) {
      const message = errorMessage(error);
      await recordAuditSafely(this.audit, 'agent.runtime.failed', target, {
        ...detail,
        error: message,
      }, 'agent runtime');
      await this.sink.fail(execution.runId, execution.nodeId, message);
      return;
    }

    if (outcome.ok) {
      try {
        await this.sink.done(
          execution.runId,
          execution.nodeId,
          outcome.summary ?? 'agent completed',
        );
      } catch (error) {
        // The done transition was rejected; make one attempt to fail the node
        // so it does not sit in `running` until the next orchestrator restart.
        const message = `完成事件写入失败：${errorMessage(error)}`;
        console.error('[executor] node.done:', error);
        await this.sink
          .fail(execution.runId, execution.nodeId, message)
          .catch((failure) => console.error('[executor] fallback node.fail:', failure));
        return;
      }
      await recordAuditSafely(this.audit, 'agent.runtime.completed', target, {
        ...detail,
        summary: outcome.summary,
      }, 'agent runtime');
      return;
    }

    await recordAuditSafely(this.audit, 'agent.runtime.failed', target, {
      ...detail,
      error: outcome.error,
    }, 'agent runtime');
    await this.sink.fail(execution.runId, execution.nodeId, outcome.error);
  }
}

export interface FakeAgentRuntimeOptions {
  delayMs?: number;
}

/**
 * Local demo and test runtime. It must be selected explicitly; the container
 * runtime is the default so production never silently fakes agent work.
 */
export class FakeAgentRuntime implements AgentRuntime {
  private readonly delayMs: number;

  constructor(options: FakeAgentRuntimeOptions = {}) {
    this.delayMs = Math.max(0, options.delayMs ?? 0);
  }

  async execute(execution: AgentExecution): Promise<AgentRunOutcome> {
    if (this.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }
    mkdirSync(execution.nodeDir, { recursive: true });
    writeFileSync(
      path.join(execution.nodeDir, 'agent-output.md'),
      `# ${execution.nodeName}\n\nFake harness output at ${new Date().toISOString()}\n`,
      'utf8',
    );
    return { ok: true, summary: 'fake harness completed' };
  }

  async shutdown(): Promise<void> {}
}

export const DEFAULT_HARNESS_IMAGE = 'cowoker/harness-pi:1.9.0';

export interface ContainerAgentRuntimeOptions {
  runner: ContainerRunner;
  image: string;
  audit?: AuditSink;
  /** Grace period before the Docker daemon kills a stopping container. */
  stopGraceSeconds?: number;
  /** The API process's data root, e.g. /data. */
  dataDir?: string;
  /** The same directory as seen by the Docker daemon (bind/volume mountpoint). */
  hostDataDir?: string;
}

/**
 * Production AgentRuntime (ADR-0005). M1 runs the harness image to completion
 * and uses the exit code; #3 replaces the inside of the container with an ACP
 * session, keeping the labels, mounts, and lifecycle managed here.
 */
export class ContainerAgentRuntime implements AgentRuntime {
  private readonly runner: ContainerRunner;
  private readonly image: string;
  private readonly audit?: AuditSink;
  private readonly stopGraceSeconds: number;
  private readonly dataDir?: string;
  private readonly hostDataDir?: string;
  private readonly active = new Map<string, { runId: string; nodeId: string }>();

  constructor(options: ContainerAgentRuntimeOptions) {
    this.runner = options.runner;
    this.image = options.image;
    this.audit = options.audit;
    this.stopGraceSeconds = options.stopGraceSeconds ?? 10;
    this.dataDir = options.dataDir;
    this.hostDataDir = options.hostDataDir ?? options.dataDir;
  }

  async execute(execution: AgentExecution): Promise<AgentRunOutcome> {
    let spec;
    try {
      spec = {
        image: this.image,
        name: `cowoker-harness-${execution.nodeId}-${randomUUID().slice(0, 8)}`,
        labels: {
          [COWOKER_LABELS.managed]: 'true',
          [COWOKER_LABELS.run]: execution.runId,
          [COWOKER_LABELS.project]: execution.projectId,
          [COWOKER_LABELS.node]: execution.nodeId,
          [COWOKER_LABELS.kind]: HARNESS_CONTAINER_KIND,
        },
        env: {
          COWOKER_EXECUTION: JSON.stringify({
            runId: execution.runId,
            projectId: execution.projectId,
            nodeId: execution.nodeId,
            nodeName: execution.nodeName,
            round: execution.round,
            attempt: execution.attempt,
            upstream: execution.upstream.map((item) => ({
              nodeId: item.nodeId,
              path: `/upstream/${item.nodeId}`,
            })),
          }),
        },
        mounts: [
          { source: this.hostPath(execution.nodeDir), target: '/work' },
          ...execution.upstream.map((item) => ({
            source: this.hostPath(item.dir),
            target: `/upstream/${item.nodeId}`,
            readOnly: true,
          })),
        ],
        workingDir: '/work',
      };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }

    let id: string;
    try {
      id = (await this.runner.start(spec)).id;
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }

    this.active.set(id, { runId: execution.runId, nodeId: execution.nodeId });
    try {
      const { exitCode } = await this.runner.wait(id);
      if (exitCode !== 0) {
        const logs = await this.runner.logs(id, { tail: 40 }).catch(() => '');
        return { ok: false, error: harnessExitError(exitCode, logs) };
      }
      return { ok: true, summary: 'harness completed' };
    } catch (error) {
      return { ok: false, error: `harness 执行失败：${errorMessage(error)}` };
    } finally {
      this.active.delete(id);
      await this.runner
        .remove(id)
        .catch((error) => console.error('[runtime] 清理容器失败:', errorMessage(error)));
    }
  }

  /**
   * Docker resolves bind sources on the host, not inside the API container.
   * When the API sees its data volume at a different path than the daemon
   * does, translate /data/... to the volume mountpoint.
   */
  private hostPath(containerPath: string): string {
    if (!this.dataDir || !this.hostDataDir || this.dataDir === this.hostDataDir) {
      return containerPath;
    }
    const relative = path.posix.relative(this.dataDir, containerPath);
    if (!relative || relative.startsWith('..') || path.posix.isAbsolute(relative)) {
      throw new Error(`节点私有目录不在 DATA_DIR 内：${containerPath}`);
    }
    return path.posix.join(this.hostDataDir, relative);
  }

  /** Stops every tracked harness container; stop timeouts are audited. */
  async shutdown(): Promise<void> {
    const entries = [...this.active.keys()];
    this.active.clear();

    await Promise.all(
      entries.map(async (id) => {
        try {
          await this.runner.stop(id, { graceSeconds: this.stopGraceSeconds });
        } catch (error) {
          await recordAuditSafely(
            this.audit,
            stopFailureAction(error),
            id,
            {
              graceSeconds: this.stopGraceSeconds,
              error: errorMessage(error),
            },
            'container',
          );
        }
        await this.runner.remove(id).catch(() => {});
      }),
    );
  }
}

function harnessExitError(exitCode: number, logs: string): string {
  const tail = logs
    .trim()
    .split('\n')
    .slice(-20)
    .join('\n');
  return `harness 退出码 ${exitCode}${tail ? `：${tail}` : ''}`;
}

export type AgentRuntimeMode = 'fake' | 'container';

/**
 * The container runtime is the default. Fake is an explicit opt-in for tests
 * and the local demo, never a silent fallback.
 */
export function resolveAgentRuntimeMode(env: NodeJS.ProcessEnv = process.env): AgentRuntimeMode {
  const raw = (env.AGENT_RUNTIME ?? '').trim().toLowerCase();
  if (!raw) return 'container';
  if (raw === 'fake' || raw === 'container') return raw;
  throw new Error(`未知 AGENT_RUNTIME：${raw}（可选值：fake、container）`);
}

export interface CreateAgentRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  runner: ContainerRunner;
  audit?: AuditSink;
}

export function createAgentRuntime({
  env = process.env,
  runner,
  audit,
}: CreateAgentRuntimeOptions): AgentRuntime {
  const mode = resolveAgentRuntimeMode(env);
  if (mode === 'fake') {
    return new FakeAgentRuntime({ delayMs: fakeDelay(env.FAKE_HARNESS_DELAY_MS) });
  }

  const hostDataDir = env.DATA_HOST_DIR?.trim();
  if (!hostDataDir && env.NODE_ENV?.trim() === 'production') {
    throw new Error(
      'container 运行时需要设置 DATA_HOST_DIR：Docker 按宿主机路径解析挂载，' +
        '未设置时 harness 会挂到空目录。用 docker volume inspect 查看数据卷挂载点。',
    );
  }

  return new ContainerAgentRuntime({
    runner,
    image: env.HARNESS_IMAGE?.trim() || DEFAULT_HARNESS_IMAGE,
    audit,
    stopGraceSeconds: positiveInt(env.HARNESS_STOP_GRACE_SECONDS, 10),
    dataDir: DATA_DIR,
    hostDataDir: hostDataDir || DATA_DIR,
  });
}

function fakeDelay(value: string | undefined): number {
  const delay = Number(value ?? 800);
  return Number.isFinite(delay) && delay >= 0 ? delay : 800;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}
