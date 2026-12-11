import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Injectable,
  Module,
  NotFoundException,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { Pool, type PoolClient } from 'pg';
import {
  AgentNodeExecutor,
  resolveAgentRuntimeMode,
  type AgentCancelSelector,
  type AgentExecution,
  type AgentRoleCard,
  type AgentRuntime,
  type UsageRecord,
} from './agent-runtime';
import {
  describeOutputSpecs,
  missingRequiredArtifacts,
  nodeArtifactSpecs,
  parseOutputSpecs,
  resolveArtifactSpecs,
  type OutputSpec,
} from './artifacts';
import { AuditService } from './audit';
import { recordAuditSafely } from './audit-sink';
import type { Account } from './auth';
import {
  DECISION_RESULT_FILE,
  evaluateBranchNode,
  parseBranchNodeConfig,
  writeDecisionArtifact,
} from './branch';
import { stopHarnessContainersForNode } from './container-cleanup';
import type { ContainerRunner } from './container-runner';
import {
  agentConcurrencyLimits,
  planAgentStarts,
  queueKind,
  queuePositions,
  type AgentCandidate,
  type QueueCandidate,
} from './concurrency';
import {
  planToolStarts,
  toolConcurrencyLimits,
  type ToolCandidate,
} from './tool-concurrency';
import { PG_POOL } from './db';
import {
  ancestorsOf,
  applyEvent,
  createRun,
  defaultReturnLimit,
  descendantsOf,
  EngineError,
  type NodeState,
  type RunEvent,
  type RunState,
} from './engine';
import { errorMessage } from './errors';
import { DATA_DIR, nodeDirectory, projectSharedDirectory } from './paths';
import { NodeArchiveService } from './node-archive';
import {
  archiveReturnRound,
  loadReturnPackage,
  loadRunRoundRows,
  persistReturnPackage,
  removeReturnPackage,
  type ReturnNodeInput,
  type ReturnPackage,
  type RunRoundRow,
} from './rounds';
import type { BriefReturnPackage } from './session-brief';
import {
  ProjectService,
  ProjectsModule,
  validateGraph,
  type Graph,
  type GraphNode,
} from './projects';
import { parseToolNodeConfig } from './tool-nodes';
import { validateOperationInput } from './plugins';
import { AGENT_RUNTIME, CONTAINER_RUNNER, WORKSPACE_CONTAINERS } from './runtime.tokens';
import { RuntimeModule } from './runtime.module';
import {
  NO_SHARED_CHANGES,
  SharedDirectoryService,
  SharedModule,
  type SharedChanges,
} from './shared';
import type { WorkspaceContainers, WorkspaceStopReason } from './workspace-runtime';
import {
  ToolJobService,
  PgExternalJobStore,
  EXTERNAL_JOBS,
  PLUGIN_SOURCES,
  TOOL_JOBS,
  type ExternalJobStore,
  type PluginSources,
  type ToolRun,
  nodeOf,
} from './tool-jobs';
import { ToolExecutor } from './executors';
import { ProjectCredentialsModule } from './credentials.module';
import { ProjectCredentialsService } from './credentials';
import { PluginsModule } from './plugins.module';

interface RunRecord {
  id: string;
  project_id: string;
  pipeline_version_id: string;
  status: string;
  version: string | number;
  state: RunState;
  pipeline: Graph;
  created_by: string;
  created_at: string;
}

/** Order-insensitive JSON equality: a re-serialized graph is still the same graph. */
function sameGraph(left: Graph, right: Graph): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** A branch node's evaluation mode; a malformed config fails as formula. */
function branchMode(graphNode: GraphNode | undefined): 'formula' | 'agent' {
  try {
    return parseBranchNodeConfig(graphNode).mode;
  } catch {
    return 'formula';
  }
}

interface PipelineVersionPlan {
  /** The row the run binds to, newly inserted or reused. */
  id: string;
  version: number;
  reused: boolean;
}

/**
 * §4.1: an unchanged graph reuses the current immutable version; only a changed
 * graph earns a new one. Reuse matters under concurrency: two runs of the same
 * graph must not mint two versions. The chosen row and any insert share the
 * caller's transaction, so a failed run insert cannot leave an orphan version.
 */
async function resolvePipelineVersion(
  client: PoolClient,
  projectId: string,
  graph: Graph,
  accountId: string,
): Promise<PipelineVersionPlan> {
  const current = await client.query(
    `select id, version, graph from pipeline_versions
      where project_id = $1
      order by version desc
      limit 1`,
    [projectId],
  );
  const currentRow = current.rows[0];
  if (currentRow && sameGraph(currentRow.graph, graph)) {
    return { id: currentRow.id, version: Number(currentRow.version), reused: true };
  }

  const versionRows = await client.query(
    'select coalesce(max(version), 0) + 1 as version from pipeline_versions where project_id = $1',
    [projectId],
  );
  const id = randomUUID();
  const version = Number(versionRows.rows[0].version);
  await client.query(
    `insert into pipeline_versions (id, project_id, version, graph, created_by)
     values ($1,$2,$3,$4,$5)`,
    [id, projectId, version, JSON.stringify(graph), accountId],
  );
  return { id, version, reused: false };
}

const CONTROL_EVENTS = new Set([
  'run.pause',
  'run.resume',
  'run.cancel',
  'node.retry',
  'decision.addRound',
]);

/** Cancellable by the owner: a tool node's job or an agent/branch session. */
const CANCELLABLE_NODE_TYPES = new Set(['agent', 'tool', 'branch']);

/**
 * Optimistic-concurrency event application: idempotent by event id, retried on
 * a lost version race, and rejected transitions surface as BadRequest.
 */
async function applyWithRetry(pool: Pool, runId: string, event: RunEvent): Promise<RunState> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const client = await pool.connect();
    try {
      const { rows } = await client.query('select state, version from runs where id = $1', [runId]);
      const run = rows[0];
      if (!run) throw new NotFoundException('运行不存在');

      const current = run.state as RunState;
      if (current.appliedEvents.includes(event.id)) return current;

      const next = applyEvent(current, event);
      await client.query('begin');

      const inserted = await client.query(
        `insert into run_events (run_id, event_id, payload)
         values ($1,$2,$3)
         on conflict do nothing
         returning seq`,
        [runId, event.id, JSON.stringify(event)],
      );
      if (inserted.rowCount === 0) {
        await client.query('rollback');
        continue;
      }

      const updated = await client.query(
        `update runs
            set state = $1, status = $2, version = version + 1
          where id = $3 and version = $4`,
        [JSON.stringify(next), next.status, runId, Number(run.version)],
      );
      if (updated.rowCount === 0) {
        await client.query('rollback');
        continue;
      }

      await client.query('commit');
      return next;
    } catch (error) {
      try { await client.query('rollback'); } catch {}
      if (error instanceof EngineError) throw new BadRequestException(error.message);
      throw error;
    } finally {
      client.release();
    }
  }
  throw new Error(`too many retries for event ${event.id}`);
}

/**
 * Applies one system event with optimistic concurrency and records it in the
 * audit trail. Shared by the run service and the tool-job service, which both
 * write node transitions outside an account's request.
 */
export async function appendSystemEvent(
  pool: Pool,
  audit: AuditService,
  runId: string,
  event: Partial<RunEvent> & { type: string },
): Promise<RunState> {
  const before = await loadRunState(pool, runId);
  const payload = {
    ...event,
    id: typeof event.id === 'string' && event.id ? event.id : randomUUID(),
  } as RunEvent;
  const state = await applyWithRetry(pool, runId, payload);
  audit
    .record(null, 'run.event', runId, {
      type: payload.type,
      nodeId: payload.nodeId,
      source: 'system',
      before: payload.nodeId ? before?.nodes[payload.nodeId]?.status : before?.status,
      after: payload.nodeId ? state.nodes[payload.nodeId]?.status : state.status,
    })
    .catch((error) => console.error('[audit] system event:', error));
  return state;
}

async function loadRunState(pool: Pool, runId: string): Promise<RunState | null> {
  const { rows } = await pool.query('select state from runs where id = $1', [runId]);
  return rows[0]?.state ?? null;
}

@Injectable()
export class RunService {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly projects: ProjectService,
    private readonly audit: AuditService,
    @Optional() @Inject(AGENT_RUNTIME) private readonly runtime?: AgentRuntime,
    @Optional()
    @Inject(WORKSPACE_CONTAINERS)
    private readonly workspaces?: WorkspaceContainers,
    @Optional()
    private readonly shared?: SharedDirectoryService,
    @Optional() @Inject(PLUGIN_SOURCES) private readonly plugins?: PluginSources,
    @Optional() @Inject(TOOL_JOBS) private readonly toolJobs?: ToolJobService,
  ) {}

  async load(runId: string): Promise<RunRecord> {
    const { rows } = await this.pool.query('select * from runs where id = $1', [runId]);
    if (!rows[0]) throw new NotFoundException('运行不存在');
    return rows[0] as RunRecord;
  }

  private present(run: RunRecord): any {
    const state = run.state;
    return {
      id: run.id,
      projectId: run.project_id,
      pipelineVersionId: run.pipeline_version_id,
      status: state.status,
      version: Number(run.version),
      round: state.round,
      state,
      pipeline: run.pipeline,
      createdBy: run.created_by,
      createdAt: run.created_at,
    };
  }

  private async validateRunInput(projectId: string, graph: Graph): Promise<void> {
    const humanNodes = graph.nodes.filter((node) => node.type === 'human');
    const unassigned = humanNodes.filter(
      (node) => typeof node.assigneeId !== 'string' || !node.assigneeId,
    );
    if (unassigned.length) {
      throw new BadRequestException(
        `人工节点必须先派工：${unassigned.map((node) => node.id).join('、')}`,
      );
    }

    const assignees = [
      ...new Set(humanNodes.map((node) => node.assigneeId as string)),
    ];
    if (assignees.length) {
      const { rows } = await this.pool.query(
        'select account_id from project_members where project_id = $1 and account_id = any($2::text[])',
        [projectId, assignees],
      );
      const allowed = new Set(rows.map((row) => row.account_id));
      const invalid = assignees.filter((id) => !allowed.has(id));
      if (invalid.length) {
        throw new BadRequestException(`承担者不是项目成员：${invalid.join('、')}`);
      }
    }

    const cardVersionIds = [
      ...new Set(
        graph.nodes
          .map((node) => node.roleCardVersionId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    ];
    if (cardVersionIds.length) {
      const { rows } = await this.pool.query(
        'select id from role_card_versions where id = any($1::text[])',
        [cardVersionIds],
      );
      const existing = new Set(rows.map((row) => row.id));
      const missing = cardVersionIds.filter((id) => !existing.has(id));
      if (missing.length) {
        throw new BadRequestException(`角色卡版本不存在：${missing.join('、')}`);
      }
    }

    // §4.6: every tool node must bind an operation that is installed, and the
    // static input must already satisfy the operation's schema.
    const toolProblems: string[] = [];
    for (const node of graph.nodes.filter((item) => item.type === 'tool')) {
      try {
        const config = parseToolNodeConfig(node);
        const binding = this.plugins?.registry?.operation(
          config.pluginId,
          config.operationId,
          config.pluginVersion,
        );
        const problems =
          binding?.operation ? validateOperationInput(binding.operation, config.inputs) : [];
        if (problems.length) {
          toolProblems.push(`节点 ${node.id} 输入不符合插件 schema：${problems.join('；')}`);
        }
      } catch (error) {
        // Any registry failure means the binding is not usable; plugin manifest
        // errors and binding errors are both reported per node.
        toolProblems.push(`节点 ${node.id}：${errorMessage(error)}`);
      }
    }
    if (toolProblems.length) {
      throw new BadRequestException(`工具节点插件不可用：${toolProblems.join('；')}`);
    }
  }

  async create(account: Account, projectId: string): Promise<any> {
    const project = await this.projects.access(account, projectId, true);
    if (project?.status && project.status !== 'active') {
      throw new ForbiddenException('项目已归档，只读');
    }
    const graph = validateGraph(project.draft_graph);
    await this.validateRunInput(projectId, graph);

    const runId = randomUUID();
    const state = createRun({ runId, projectId, pipeline: graph });
    const client = await this.pool.connect();
    let pipelineVersion: PipelineVersionPlan | null = null;
    try {
      await client.query('begin');
      const active = await client.query(
        "select 1 from runs where project_id = $1 and status in ('running','paused','awaiting_decision') limit 1",
        [projectId],
      );
      if (active.rowCount) throw new ConflictException('该项目已有活跃运行');

      // Version and run share this transaction, so a conflict or rollback
      // leaves neither behind.
      pipelineVersion = await resolvePipelineVersion(client, projectId, graph, account.id);
      await client.query(
        `insert into runs
          (id, project_id, pipeline_version_id, status, version, state, pipeline, created_by)
         values ($1,$2,$3,$4,0,$5,$6,$7)`,
        [
          runId,
          projectId,
          pipelineVersion.id,
          state.status,
          JSON.stringify(state),
          JSON.stringify(graph),
          account.id,
        ],
      );
      await client.query('commit');
    } catch (error: any) {
      try {
        await client.query('rollback');
      } catch {}
      if (error instanceof ConflictException) throw error;
      if (error?.code === '23505') {
        throw new ConflictException('该项目已有活跃运行或流水线版本冲突，请重试');
      }
      throw error;
    } finally {
      client.release();
    }

    // The transaction assigns the plan before committing; anything else throws.
    if (!pipelineVersion) throw new Error('pipeline version was not resolved');
    await this.audit.record(account, 'run.create', runId, {
      projectId,
      version: pipelineVersion.version,
      reused: pipelineVersion.reused,
    });
    return this.present(await this.load(runId));
  }

  async get(account: Account, runId: string): Promise<any> {
    const run = await this.load(runId);
    await this.projects.access(account, run.project_id);
    return this.present(run);
  }

  async list(account: Account, projectId: string): Promise<any[]> {
    await this.projects.access(account, projectId);
    const { rows } = await this.pool.query(
      'select id, state, created_at, created_by from runs where project_id = $1 order by created_at desc',
      [projectId],
    );
    return rows.map((row) => ({
      id: row.id,
      status: row.state.status,
      round: row.state.round,
      createdAt: row.created_at,
      createdBy: row.created_by,
    }));
  }

  async events(account: Account, runId: string): Promise<any[]> {
    const run = await this.load(runId);
    await this.projects.access(account, run.project_id);
    const { rows } = await this.pool.query(
      'select seq, payload, created_at from run_events where run_id = $1 order by seq',
      [runId],
    );
    return rows.map((row) => ({
      seq: Number(row.seq),
      createdAt: row.created_at,
      event: row.payload,
    }));
  }

  /** One row per harness session; a failed session still consumed tokens. */
  async recordUsage(record: UsageRecord): Promise<void> {
    await this.pool.query(
      `insert into usage_records
         (run_id, node_id, round, attempt, session_id, provider, model,
          tokens_used, context_size, cost_usd, tool_calls, duration_ms, transcript_path)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        record.runId,
        record.nodeId,
        record.round,
        record.attempt,
        record.sessionId ?? null,
        record.provider ?? null,
        record.model ?? null,
        record.tokensUsed ?? null,
        record.contextSize ?? null,
        record.costUsd ?? null,
        record.toolCalls ?? null,
        record.durationMs ?? null,
        record.transcriptPath ? record.transcriptPath.split(path.sep).join('/') : null,
      ],
    );
  }

  async usage(account: Account, runId: string, nodeId?: string): Promise<any> {
    const run = await this.load(runId);
    await this.projects.access(account, run.project_id);

    const values: string[] = [runId];
    let where = 'run_id = $1';
    if (nodeId) {
      values.push(nodeId);
      where += ' and node_id = $2';
    }
    const { rows } = await this.pool.query(
      `select id, run_id, node_id, round, attempt, session_id, provider, model,
              tokens_used, context_size, cost_usd, tool_calls, duration_ms,
              transcript_path, created_at
         from usage_records
        where ${where}
        order by id`,
      values,
    );

    const records = rows.map((row) => ({
      id: Number(row.id),
      runId: row.run_id,
      nodeId: row.node_id,
      round: Number(row.round),
      attempt: Number(row.attempt),
      sessionId: row.session_id,
      provider: row.provider,
      model: row.model,
      tokensUsed: row.tokens_used === null ? null : Number(row.tokens_used),
      contextSize: row.context_size === null ? null : Number(row.context_size),
      costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
      toolCalls: row.tool_calls === null ? null : Number(row.tool_calls),
      durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
      transcriptPath: row.transcript_path,
      createdAt: row.created_at,
    }));

    return {
      runId,
      nodeId: nodeId ?? null,
      records,
      totals: {
        sessions: records.length,
        tokensUsed: records.reduce((sum, item) => sum + (item.tokensUsed ?? 0), 0),
        costUsd: records.reduce((sum, item) => sum + (item.costUsd ?? 0), 0),
      },
    };
  }

  async transcript(account: Account, runId: string, nodeId: string): Promise<any> {
    const run = await this.load(runId);
    await this.projects.access(account, run.project_id);

    const { rows } = await this.pool.query(
      `select transcript_path from usage_records
        where run_id = $1 and node_id = $2 and transcript_path is not null
        order by id desc limit 1`,
      [runId, nodeId],
    );
    if (!rows[0]) throw new NotFoundException('该节点还没有会话 transcript');

    const relative = String(rows[0].transcript_path);
    const root = path.resolve(DATA_DIR);
    const file = path.resolve(root, relative.split('/').join(path.sep));
    if (file !== root && !file.startsWith(root + path.sep)) {
      throw new NotFoundException('transcript 路径非法');
    }

    let stat;
    try {
      stat = statSync(file);
    } catch {
      throw new NotFoundException('transcript 文件不存在');
    }
    if (!stat.isFile()) throw new NotFoundException('transcript 不是文件');
    if (stat.size > 4 * 1024 * 1024) throw new BadRequestException('transcript 过大');

    return { path: relative, content: readFileSync(file, 'utf8') };
  }

  async append(
    account: Account,
    runId: string,
    event: Partial<RunEvent> & { type?: string },
  ): Promise<{ state: RunState }> {
    const run = await this.load(runId);
    await this.projects.access(account, run.project_id, true);
    if (!event?.type) throw new BadRequestException('event.type required');
    if (!CONTROL_EVENTS.has(event.type)) {
      throw new BadRequestException(`该事件不能通过接口提交：${event.type}`);
    }

    const before = event.nodeId
      ? run.state.nodes[event.nodeId]?.status
      : run.state.status;
    const payload = {
      ...event,
      id: typeof event.id === 'string' && event.id ? event.id : randomUUID(),
    } as RunEvent;

    // §5.6 + decision.addRound: the deferred return's round starts here, so
    // archive its nodes and persist the package before the state increments.
    let preparedPackage: ReturnPackage | null = null;
    if (payload.type === 'decision.addRound' && run.state.pendingReturn) {
      const pending = run.state.pendingReturn;
      try {
        preparedPackage = await this.prepareReturnRound(
          run,
          pending.to,
          pending.from,
          pending.reason,
          run.state.round,
        );
      } catch (error) {
        throw new BadRequestException(`新轮次归档失败：${errorMessage(error)}`);
      }
    }

    let state: RunState;
    try {
      state = await applyWithRetry(this.pool, runId, payload);
    } catch (error) {
      if (preparedPackage) {
        await removeReturnPackage(this.pool, runId, preparedPackage.round).catch(() => {});
      }
      throw error;
    }
    await this.audit.record(account, 'run.event', runId, {
      type: payload.type,
      nodeId: payload.nodeId,
      before,
      after: payload.nodeId ? state.nodes[payload.nodeId]?.status : state.status,
    });
    if (payload.type === 'run.cancel') {
      await this.cancelRuntime({ runId });
      const jobIds = (await this.toolJobs?.cancelRun(runId)) ?? [];
      if (jobIds.length) {
        await recordAuditSafely(this.audit, 'tool.job.cancelled', runId, { jobIds }, 'run cancel');
      }
      await this.stopProjectWorkspaces(run.project_id, 'run-cancelled');
    }
    return { state };
  }

  /**
   * §5.7: the owner (or a system admin) resolves an `awaiting_decision` run by
   * adding one more round, taking over an agent node for a card-holding member,
   * or terminating it. Every path audits actor, target node, before/after and
   * the reason.
   */
  async decide(
    account: Account,
    runId: string,
    body: {
      action?: 'add-round' | 'takeover' | 'terminate';
      nodeId?: string;
      assigneeId?: string;
      reason?: string;
    },
  ): Promise<{ state: RunState }> {
    const run = await this.load(runId);
    await this.projects.access(account, run.project_id, true);

    const action = body?.action;
    if (action !== 'add-round' && action !== 'takeover' && action !== 'terminate') {
      throw new BadRequestException('未知裁决动作');
    }
    if (run.state.status !== 'awaiting_decision') {
      throw new BadRequestException(`运行不在等待裁决状态：${run.state.status}`);
    }
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';

    if (action === 'add-round') {
      const pending = run.state.pendingReturn;
      if (!pending) {
        throw new BadRequestException('当前裁决没有待退回的轮次，不能加轮');
      }
      const nodeId =
        typeof body?.nodeId === 'string' && body.nodeId.trim()
          ? body.nodeId.trim()
          : pending.to;
      if (nodeId !== pending.to) {
        throw new BadRequestException(`加轮目标 ${nodeId} 与待退回节点 ${pending.to} 不一致`);
      }
      // Reuses #16's decision.addRound path: it archives the deferred round
      // before applying, so the budget rises exactly once here.
      const result = await this.append(account, runId, { type: 'decision.addRound' });
      await this.recordDecision(
        account,
        runId,
        action,
        nodeId,
        run,
        result.state,
        reason || pending.reason,
      );
      return result;
    }

    if (action === 'terminate') {
      // `run.cancel` stops every session, job and workspace the run owns and
      // preserves done/skipped nodes.
      const result = await this.append(account, runId, { type: 'run.cancel' });
      await this.recordDecision(account, runId, action, null, run, result.state, reason);
      return result;
    }

    return this.takeover(account, run, body, reason);
  }

  private async takeover(
    account: Account,
    run: RunRecord,
    body: { nodeId?: string; assigneeId?: string; reason?: string },
    reason: string,
  ): Promise<{ state: RunState }> {
    const nodeId = typeof body?.nodeId === 'string' ? body.nodeId.trim() : '';
    if (!nodeId) throw new BadRequestException('接管必须指定节点');
    const assigneeId =
      typeof body?.assigneeId === 'string' ? body.assigneeId.trim() : '';
    if (!assigneeId) throw new BadRequestException('接管必须指定承担者');

    const stateNode = run.state.nodes[nodeId];
    if (!stateNode) throw new BadRequestException(`节点不存在：${nodeId}`);
    if (stateNode.type !== 'agent') {
      throw new BadRequestException(`只能接管智能体节点：${nodeId}`);
    }
    if (stateNode.status === 'done' || stateNode.status === 'skipped') {
      throw new BadRequestException(`节点已完成，不能接管：${nodeId}`);
    }

    const graphNode = (run.pipeline.nodes as GraphNode[]).find((node) => node.id === nodeId);
    const member = await this.pool.query(
      'select role from project_members where project_id = $1 and account_id = $2',
      [run.project_id, assigneeId],
    );
    if (!member.rows[0]) {
      throw new BadRequestException(`接管承担者必须是项目成员：${assigneeId}`);
    }
    const versionId = graphNode?.roleCardVersionId;
    if (typeof versionId === 'string' && versionId) {
      const grant = await this.pool.query(
        `select 1 from role_grants g
           join role_card_versions v on v.card_id = g.card_id
          where g.project_id = $1 and g.account_id = $2 and v.id = $3`,
        [run.project_id, assigneeId, versionId],
      );
      if (!grant.rows[0]) {
        throw new BadRequestException(
          `接管承担者需持有该节点的角色卡：${assigneeId} 缺少 ${versionId}`,
        );
      }
    }

    // Stop the original agent session (and any tool job or workspace) before
    // the node becomes human, so nothing keeps writing the directory.
    await this.cancelRuntime({ runId: run.id, nodeId });
    const jobIds = (await this.toolJobs?.cancel(run.id, nodeId)) ?? [];
    if (jobIds.length) {
      await recordAuditSafely(
        this.audit,
        'tool.job.cancelled',
        run.id,
        { nodeId, jobIds },
        'takeover',
      );
    }
    await this.stopWorkspace(run.project_id, nodeId, 'taken-over');
    await this.audit.record(account, 'run.takeover.stopped', run.id, {
      nodeId,
      status: stateNode.status,
      type: stateNode.type,
    });

    let state: RunState;
    try {
      state = await applyWithRetry(this.pool, run.id, {
        id: randomUUID(),
        type: 'decision.takeover',
        nodeId,
        assignee: assigneeId,
        by: account.id,
      });
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw new BadRequestException('接管失败：运行状态已变化，请刷新后重试');
      }
      throw error;
    }

    await this.recordDecision(account, run.id, 'takeover', nodeId, run, state, reason, assigneeId);
    return { state };
  }

  private decisionNodeSnapshot(node: NodeState): { type: string; status: string } {
    return { type: node.type, status: node.status };
  }

  /**
   * §5.7 follow-up: after the run ends, the owner may turn a taken-over node
   * into a real human node in the draft. Only the run's effective type and
   * assignee are written; the rest of the graph node is preserved.
   */
  async persistTakeover(
    account: Account,
    runId: string,
    nodeId: string,
  ): Promise<{ graph: Graph }> {
    const run = await this.load(runId);
    const project = await this.projects.access(account, run.project_id, true);
    if (run.state.status !== 'completed' && run.state.status !== 'cancelled') {
      throw new BadRequestException('运行尚未结束，不能固化接管');
    }
    if (project.status !== 'active') {
      throw new ForbiddenException('项目已归档，只读');
    }
    const nodeState = run.state.nodes[nodeId];
    if (!nodeState || nodeState.type !== 'human' || !nodeState.takeover || !nodeState.assignee) {
      throw new BadRequestException(`该节点没有可固化的接管：${nodeId}`);
    }
    const member = await this.pool.query(
      'select role from project_members where project_id = $1 and account_id = $2',
      [run.project_id, nodeState.assignee],
    );
    if (!member.rows[0]) {
      throw new BadRequestException(`接管承担者已不是项目成员：${nodeState.assignee}`);
    }

    const graph = (project.draft_graph ?? { nodes: [] }) as Graph;
    const nodes = [...(graph.nodes ?? [])];
    const index = nodes.findIndex((node) => node.id === nodeId);
    if (index < 0) throw new BadRequestException(`草稿中不存在节点：${nodeId}`);
    nodes[index] = { ...nodes[index], type: 'human', assigneeId: nodeState.assignee };
    const nextGraph: Graph = { ...graph, nodes };

    await this.pool.query('update projects set draft_graph = $2 where id = $1', [
      run.project_id,
      JSON.stringify(nextGraph),
    ]);
    await this.audit.record(account, 'run.takeover.persist', runId, {
      nodeId,
      assigneeId: nodeState.assignee,
      fromType: nodeState.takeover.fromType,
      at: nodeState.takeover.at,
    });
    return { graph: nextGraph };
  }

  /**
   * §9.2: the owner may reassign a ready/running human node of an active run
   * without ending the run. The previous assignee loses their workspace.
   */
  async assignNode(
    account: Account,
    runId: string,
    nodeId: string,
    body: { assigneeId?: string; reason?: string },
  ): Promise<{ state: RunState }> {
    const run = await this.load(runId);
    await this.projects.access(account, run.project_id, true);
    if (run.state.status !== 'running' && run.state.status !== 'paused') {
      throw new BadRequestException(`运行不在进行中：${run.state.status}`);
    }
    const assigneeId =
      typeof body?.assigneeId === 'string' ? body.assigneeId.trim() : '';
    if (!assigneeId) throw new BadRequestException('转派必须指定承担者');

    const nodeState = run.state.nodes[nodeId];
    if (!nodeState) throw new NotFoundException('节点不存在');
    if (nodeState.type !== 'human') {
      throw new BadRequestException(`只能转派人工节点：${nodeId}`);
    }
    if (nodeState.status !== 'ready' && nodeState.status !== 'running') {
      throw new BadRequestException(`只有待执行或进行中的人工节点可以转派：${nodeId}`);
    }
    const member = await this.pool.query(
      'select role from project_members where project_id = $1 and account_id = $2',
      [run.project_id, assigneeId],
    );
    if (!member.rows[0]) {
      throw new BadRequestException(`转派承担者必须是项目成员：${assigneeId}`);
    }

    const graphNode = (run.pipeline.nodes as GraphNode[]).find(
      (node) => node.id === nodeId,
    );
    const previous = nodeState.assignee ?? graphNode?.assigneeId ?? null;
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';

    let state: RunState;
    try {
      state = await applyWithRetry(this.pool, runId, {
        id: randomUUID(),
        type: 'node.assign',
        nodeId,
        assignee: assigneeId,
      });
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw new BadRequestException('转派失败：运行状态已变化，请刷新后重试');
      }
      throw error;
    }
    if (previous && previous !== assigneeId) {
      await this.stopWorkspace(run.project_id, nodeId, 'reassigned');
    }
    await this.audit.record(account, 'run.node.assign', runId, {
      nodeId,
      before: previous,
      after: assigneeId,
      reason,
    });
    return { state };
  }

  private async recordDecision(
    account: Account,
    runId: string,
    action: 'add-round' | 'takeover' | 'terminate',
    nodeId: string | null,
    before: RunRecord,
    after: RunState,
    reason: string,
    assigneeId?: string,
  ): Promise<void> {
    const nodeBefore = nodeId ? before.state.nodes[nodeId] : undefined;
    const nodeAfter = nodeId ? after.nodes[nodeId] : undefined;
    await this.audit.record(account, 'run.decision', runId, {
      action,
      nodeId,
      ...(assigneeId ? { assigneeId } : {}),
      reason,
      before: {
        run: before.state.status,
        node: nodeBefore ? this.decisionNodeSnapshot(nodeBefore) : null,
      },
      after: {
        run: after.status,
        node: nodeAfter ? this.decisionNodeSnapshot(nodeAfter) : null,
      },
    });
  }

  /** Stops one running agent node without cancelling the whole run. */
  async cancelNode(
    account: Account,
    runId: string,
    nodeId: string,
  ): Promise<{ state: RunState }> {
    const run = await this.load(runId);
    await this.projects.access(account, run.project_id, true);

    const graphNode = (run.pipeline.nodes as GraphNode[]).find((node) => node.id === nodeId);
    if (!graphNode || !CANCELLABLE_NODE_TYPES.has(graphNode.type)) {
      throw new BadRequestException('只能取消智能体、工具或判断节点');
    }
    if (graphNode.type === 'branch' && branchMode(graphNode) !== 'agent') {
      throw new BadRequestException('公式判断节点是同步求值，不支持单独取消');
    }

    const before = run.state.nodes[nodeId]?.status;
    if (before === 'cancelled') return { state: run.state };
    const cancellable =
      graphNode.type === 'tool'
        ? ['running', 'ready', 'waiting_external']
        : ['running', 'ready'];
    if (!cancellable.includes(before)) {
      throw new BadRequestException(
        graphNode.type === 'tool'
          ? '只有待执行、运行中或等待外部作业的工具节点可以取消'
          : graphNode.type === 'branch'
            ? '只有待执行或运行中的判断节点可以取消'
            : '只有待执行或运行中的智能体节点可以取消',
      );
    }

    const state = await applyWithRetry(this.pool, runId, {
      id: randomUUID(),
      type: 'node.cancel',
      nodeId,
    });
    await this.audit.record(account, 'run.node.cancel', runId, {
      nodeId,
      before,
      after: 'cancelled',
    });
    if (graphNode.type === 'tool') {
      const jobIds = (await this.toolJobs?.cancel(runId, nodeId)) ?? [];
      if (jobIds.length) {
        await recordAuditSafely(this.audit, 'tool.job.cancelled', runId, { nodeId, jobIds }, 'node cancel');
      }
    } else {
      await this.cancelRuntime({ runId, nodeId });
    }
    return { state };
  }

  private async cancelRuntime(selector: AgentCancelSelector): Promise<void> {
    if (!this.runtime?.cancel) return;
    try {
      await this.runtime.cancel(selector);
    } catch (error) {
      await recordAuditSafely(
        this.audit,
        'agent.cancel.failed',
        selector.runId,
        { nodeId: selector.nodeId ?? null, error: errorMessage(error) },
        'run cancel',
      );
    }
  }

  /** A failed stop must not undo a successful submit. */
  private async stopWorkspace(
    projectId: string,
    nodeId: string,
    reason: WorkspaceStopReason,
  ): Promise<void> {
    if (!this.workspaces) return;
    try {
      await this.workspaces.stop(projectId, nodeId, reason);
    } catch (error) {
      await recordAuditSafely(
        this.audit,
        'workspace.stopFailed',
        `${projectId}/${nodeId}`,
        { reason, error: errorMessage(error) },
        'workspace',
      );
    }
  }

  private async stopProjectWorkspaces(
    projectId: string,
    reason: WorkspaceStopReason,
  ): Promise<void> {
    if (!this.workspaces) return;
    try {
      await this.workspaces.stopAllForProject(projectId, reason);
    } catch (error) {
      await recordAuditSafely(
        this.audit,
        'workspace.stopFailed',
        projectId,
        { reason, error: errorMessage(error) },
        'workspace',
      );
    }
  }

  async appendSystem(runId: string, event: Partial<RunEvent> & { type: string }): Promise<RunState> {
    // One implementation for system-applied events: the free helper already
    // writes the audit trail and applies the event with optimistic retries.
    return appendSystemEvent(this.pool, this.audit, runId, event);
  }


  async humanAction(
    account: Account,
    runId: string,
    nodeId: string,
    action: 'start' | 'submit',
    note = '',
    options: {
      confirmSharedChanges?: boolean;
      /** A return request submitted in place of a normal completion. */
      return?: { to?: unknown; reason?: unknown } | null;
    } = {},
  ): Promise<{ state: RunState }> {
    const run = await this.load(runId);
    await this.projects.access(account, run.project_id);

    const graphNode = (run.pipeline.nodes as GraphNode[]).find((node) => node.id === nodeId);
    if (!graphNode) throw new BadRequestException('不是人工节点');
    // §5.7: a takeover changes only the run's node state; the effective type
    // and assignee come from that state and fall back to the graph snapshot.
    const nodeState = run.state.nodes[nodeId];
    const nodeType = nodeState?.type ?? graphNode.type;
    const assigneeId = nodeState?.assignee ?? graphNode.assigneeId;
    if (nodeType !== 'human') {
      throw new BadRequestException('不是人工节点');
    }
    if (assigneeId !== account.id) {
      throw new ForbiddenException('只有该节点的承担者可以开始或提交');
    }

    const before = run.state.nodes[nodeId]?.status;
    let state = run.state;
    let returnRequest: { to: string; reason: string } | null = null;
    let preparedPackage: ReturnPackage | null = null;
    if (action === 'start') {
      if (state.nodes[nodeId]?.status === 'running') return { state };
      if (state.nodes[nodeId]?.status !== 'ready') {
        throw new BadRequestException('节点当前不可开始');
      }
      try {
        state = await applyWithRetry(this.pool, runId, {
          id: randomUUID(),
          type: 'node.start',
          nodeId,
        });
      } catch (error) {
        const latest = await this.load(runId);
        if (latest.state.nodes[nodeId]?.status === 'running') return { state: latest.state };
        throw error;
      }
    } else {
      if (state.nodes[nodeId]?.status === 'done') {
        await this.stopWorkspace(run.project_id, nodeId, 'submitted');
        return { state };
      }
      const status = state.nodes[nodeId]?.status;
      if (status !== 'ready' && status !== 'running') {
        throw new BadRequestException('节点当前不可提交');
      }

      returnRequest =
        options.return !== undefined && options.return !== null
          ? this.validateReturnRequest(state, nodeId, options.return)
          : null;

      let artifactSpecs: OutputSpec[] = [];
      let sharedChanges: SharedChanges = NO_SHARED_CHANGES;
      // A return is a decision, not a deliverable completion: the review node
      // does not have to satisfy its own output declaration to send work back.
      if (!returnRequest) {
        artifactSpecs = await this.artifactSpecsFor(graphNode);
        let missingSpecs: OutputSpec[];
        try {
          missingSpecs = missingRequiredArtifacts(
            nodeDirectory(run.project_id, nodeId),
            artifactSpecs,
          );
        } catch (error) {
          throw new BadRequestException(`无法检查输出声明：${errorMessage(error)}`);
        }
        if (missingSpecs.length) {
          await this.audit.record(account, 'run.node.submitRejected', runId, {
            nodeId,
            reason: 'missing-artifacts',
            missing: missingSpecs.map((spec) => ({ name: spec.name, glob: spec.glob })),
          });
          throw new BadRequestException({
            message: `缺少必需输出：${describeOutputSpecs(missingSpecs)}`,
            missing: missingSpecs.map((spec) => ({ name: spec.name, glob: spec.glob })),
          });
        }
        // §4.3: with no required output, the text conclusion is the completion evidence.
        if (!artifactSpecs.some((spec) => spec.required) && !note.trim()) {
          await this.audit.record(account, 'run.node.submitRejected', runId, {
            nodeId,
            reason: 'missing-note',
          });
          throw new BadRequestException('该节点没有必需输出，请填写文字结论后再提交');
        }

        // ADR-0007: list shared-directory files changed since this member opened
        // a workspace and let them confirm; concurrent edits are not an error.
        sharedChanges = await this.sharedChangesFor(account, run.project_id, nodeId);
        if (sharedChanges.files.length && options.confirmSharedChanges !== true) {
          throw new ConflictException({
            message: '共享目录自你打开后已变化，请确认后继续提交。',
            files: sharedChanges.files,
            baselineCapturedAt: sharedChanges.capturedAt,
          });
        }
      }

      if (status === 'ready') {
        state = await applyWithRetry(this.pool, runId, {
          id: randomUUID(),
          type: 'node.start',
          nodeId,
        });
      }
      if (state.nodes[nodeId]?.status !== 'running') {
        throw new BadRequestException('节点当前不可提交');
      }

      // §5.6: stop every live descendant session/job first, then do the file
      // work before the engine increments the round.
      if (returnRequest) {
        await this.stopReturnDescendants(run, returnRequest.to, nodeId, account);
        const budget = run.state.returnBudget[returnRequest.to] ?? {
          count: 0,
          limit: defaultReturnLimit(),
        };
        // An over-limit return does not start a round; its archive is deferred
        // until the owner chooses 加一轮.
        if (budget.count < budget.limit) {
          try {
            preparedPackage = await this.prepareReturnRound(
              run,
              returnRequest.to,
              nodeId,
              returnRequest.reason,
              run.state.round,
            );
          } catch (error) {
            throw new BadRequestException(`新轮次归档失败：${errorMessage(error)}`);
          }
        }
      }

      try {
        state = await applyWithRetry(this.pool, runId, {
          id: randomUUID(),
          type: 'node.done',
          nodeId,
          note,
          ...(returnRequest
            ? { return: { to: returnRequest.to, reason: returnRequest.reason } }
            : {}),
        });
      } catch (error) {
        const latest = await this.load(runId);
        if (latest.state.nodes[nodeId]?.status === 'done') {
          await this.recordSharedConfirmation(account, run.project_id, nodeId, sharedChanges.files);
          await this.stopWorkspace(run.project_id, nodeId, 'submitted');
          return { state: latest.state };
        }
        // The files were archived for a round that never started.
        if (preparedPackage && latest.state.round === run.state.round) {
          await removeReturnPackage(this.pool, runId, preparedPackage.round).catch(() => {});
        }
        throw error;
      }
      await this.recordSharedConfirmation(account, run.project_id, nodeId, sharedChanges.files);
    }

    await this.audit.record(account, `run.node.${action}`, runId, {
      nodeId,
      note,
      before,
      after: state.nodes[nodeId]?.status,
      ...(returnRequest ? { return: returnRequest } : {}),
    });
    if (action === 'submit') {
      await this.stopWorkspace(run.project_id, nodeId, 'submitted');
    }
    return { state };
  }

  /** §5.6: only an ancestor may receive a return; the reason is required. */
  private validateReturnRequest(
    state: RunState,
    nodeId: string,
    request: { to?: unknown; reason?: unknown },
  ): { to: string; reason: string } {
    const to = typeof request.to === 'string' ? request.to.trim() : '';
    if (!to) throw new BadRequestException('退回目标不能为空');
    if (!state.nodes[to]) throw new BadRequestException(`退回目标不存在：${to}`);
    if (!ancestorsOf(state, nodeId).has(to)) {
      throw new BadRequestException(`退回目标 ${to} 不是节点 ${nodeId} 的祖先`);
    }
    const reason = typeof request.reason === 'string' ? request.reason.trim() : '';
    if (!reason) throw new BadRequestException('退回说明不能为空');
    return { to, reason };
  }

  /**
   * Stops live descendant sessions/jobs before a return. The submitting node
   * itself is excluded: it is finished by the same `node.done` event that
   * carries the return. A `node.cancel` event makes the engine's "no running
   * descendant" invariant true and leaves an audit trail.
   */
  private async stopReturnDescendants(
    run: RunRecord,
    toId: string,
    fromId: string,
    account: Account,
  ): Promise<void> {
    for (const nodeId of descendantsOf(run.state, toId)) {
      if (nodeId === fromId) continue;
      const node = run.state.nodes[nodeId];
      if (!node || (node.status !== 'running' && node.status !== 'waiting_external')) continue;

      const graphNode = (run.pipeline.nodes as GraphNode[]).find((item) => item.id === nodeId);
      const type = graphNode?.type ?? node.type;
      const detail: Record<string, unknown> = {
        to: toId,
        nodeId,
        type,
        status: node.status,
      };

      if (type === 'tool') {
        const jobIds = (await this.toolJobs?.cancel(run.id, nodeId)) ?? [];
        detail.jobIds = jobIds;
        if (jobIds.length) {
          await recordAuditSafely(
            this.audit,
            'tool.job.cancelled',
            run.id,
            { nodeId, jobIds },
            'return',
          );
        }
      } else {
        await this.cancelRuntime({ runId: run.id, nodeId });
      }
      await this.stopWorkspace(run.project_id, nodeId, 'returned');

      try {
        await this.appendSystem(run.id, { type: 'node.cancel', nodeId });
      } catch (error) {
        // The node may have finished between the read and the stop; the return
        // application still enforces the engine invariant.
        await recordAuditSafely(
          this.audit,
          'run.return.stopFailed',
          `${run.id}/${nodeId}`,
          { error: errorMessage(error) },
          'return',
        );
      }
      await this.audit.record(account, 'run.return.stopped', run.id, detail);
    }
  }

  /**
   * Snapshot + cleanup every node reset by the return, then persist the
   * package. Runs before `applyReturn` increments the round (§5.6).
   */
  private async prepareReturnRound(
    run: RunRecord,
    toId: string,
    fromId: string,
    reason: string,
    finishedRound: number,
  ): Promise<ReturnPackage> {
    const nodes: ReturnNodeInput[] = [];
    for (const nodeId of descendantsOf(run.state, toId)) {
      const graphNode = (run.pipeline.nodes as GraphNode[]).find((item) => item.id === nodeId);
      nodes.push({
        nodeId,
        dir: nodeDirectory(run.project_id, nodeId),
        specs: graphNode ? await this.artifactSpecsFor(graphNode) : [],
      });
    }
    const pkg = archiveReturnRound({
      runId: run.id,
      nodes,
      finishedRound,
      from: fromId,
      to: toId,
      reason,
    });
    await persistReturnPackage(this.pool, run.id, pkg);
    return pkg;
  }

  private presentRound(row: RunRoundRow): any {
    const pkg = typeof row.package === 'string' ? JSON.parse(row.package) : row.package;
    return {
      round: Number(row.round),
      finishedRound: Number(row.finished_round),
      from: row.from_node,
      to: row.to_node,
      reason: row.reason,
      nodes: pkg?.nodes ?? {},
      targetArtifacts: pkg?.targetArtifacts ?? [],
      memory: pkg?.memory ?? [],
      createdAt: row.created_at,
    };
  }

  /** Round history for a whole run, including per-node manifests and packages. */
  async rounds(account: Account, runId: string): Promise<any[]> {
    const run = await this.load(runId);
    await this.projects.access(account, run.project_id);
    return (await loadRunRoundRows(this.pool, runId)).map((row) => this.presentRound(row));
  }

  /** Round history for one node; only rounds that reset the node appear. */
  async nodeRounds(account: Account, runId: string, nodeId: string): Promise<any[]> {
    const run = await this.load(runId);
    await this.projects.access(account, run.project_id);
    if (!run.state.nodes[nodeId]) throw new NotFoundException('节点不存在');

    const history: any[] = [];
    for (const row of await loadRunRoundRows(this.pool, runId)) {
      const pkg = typeof row.package === 'string' ? JSON.parse(row.package) : row.package;
      const manifest = pkg?.nodes?.[nodeId];
      if (!manifest) continue;
      history.push({
        round: Number(row.round),
        finishedRound: Number(row.finished_round),
        from: row.from_node,
        to: row.to_node,
        reason: row.reason,
        isTarget: row.to_node === nodeId,
        artifacts: manifest.artifacts ?? [],
        returnPackage: {
          round: Number(row.round),
          finishedRound: Number(row.finished_round),
          from: row.from_node,
          to: row.to_node,
          reason: row.reason,
          targetArtifacts: pkg.targetArtifacts ?? [],
          memory: pkg.memory ?? [],
        },
        createdAt: row.created_at,
      });
    }
    return history;
  }

  /** The package injected into the node's current round, if it was reset. */
  async returnPackage(account: Account, runId: string, nodeId: string): Promise<any> {
    const run = await this.load(runId);
    await this.projects.access(account, run.project_id);
    const node = run.state.nodes[nodeId];
    if (!node) throw new NotFoundException('节点不存在');

    const pkg = await loadReturnPackage(this.pool, runId, node.round);
    if (!pkg?.nodes?.[nodeId]) throw new NotFoundException('该节点本轮没有退回包');
    return {
      round: pkg.round,
      finishedRound: pkg.finishedRound,
      from: pkg.from,
      to: pkg.to,
      reason: pkg.reason,
      artifacts: pkg.nodes[nodeId].artifacts ?? [],
      targetArtifacts: pkg.targetArtifacts ?? [],
      memory: pkg.memory ?? [],
    };
  }

  /** Node override wins; otherwise the bound role card version's declaration. */
  private async artifactSpecsFor(graphNode: GraphNode): Promise<OutputSpec[]> {
    const override = nodeArtifactSpecs(graphNode);
    if (override !== undefined) return override;
    const versionId = graphNode.roleCardVersionId;
    if (typeof versionId !== 'string' || !versionId) return [];
    const { rows } = await this.pool.query(
      'select artifact_specs from role_card_versions where id = $1',
      [versionId],
    );
    return parseOutputSpecs(rows[0]?.artifact_specs ?? []);
  }

  /** A scan failure is advisory: never block the submit on it. */
  private async sharedChangesFor(
    account: Account,
    projectId: string,
    nodeId: string,
  ): Promise<SharedChanges> {
    if (!this.shared) return NO_SHARED_CHANGES;
    try {
      return await this.shared.changes(account, projectId);
    } catch (error) {
      await recordAuditSafely(
        this.audit,
        'shared.scan.skipped',
        `${projectId}/${nodeId}`,
        { error: errorMessage(error) },
        'shared',
      );
      return NO_SHARED_CHANGES;
    }
  }

  private async recordSharedConfirmation(
    account: Account,
    projectId: string,
    nodeId: string,
    files: string[],
  ): Promise<void> {
    if (!files.length) return;
    await this.audit.record(account, 'shared.conflict.confirmed', `${projectId}/${nodeId}`, {
      files,
    });
  }
}


@Injectable()
export class RunCoordinator implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private readonly inFlight = new Set<string>();
  private readonly toolInFlight = new Set<string>();
  private readonly branchInFlight = new Set<string>();
  private readonly activeByProject = new Map<string, number>();
  private readonly readyOrder = new Map<string, number>();
  private readonly limits = agentConcurrencyLimits();
  private readonly toolLimits = toolConcurrencyLimits();
  private nextOrder = 0;
  private readonly executor: AgentNodeExecutor;

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly runs: RunService,
    @Inject(AGENT_RUNTIME) runtime: AgentRuntime,
    @Inject(CONTAINER_RUNNER) private readonly containerRunner: ContainerRunner,
    private readonly audit: AuditService,
    @Optional()
    @Inject(TOOL_JOBS)
    private readonly toolJobs?: ToolJobService,
    @Optional()
    @Inject(WORKSPACE_CONTAINERS)
    private readonly workspaces?: WorkspaceContainers,
    @Optional()
    private readonly archive?: NodeArchiveService,
  ) {
    this.executor = new AgentNodeExecutor(
      runtime,
      {
        done: async (runId, nodeId, note, detail) => {
          await this.runs.appendSystem(runId, {
            type: 'node.done',
            nodeId,
            note,
            ...(detail?.selected === undefined ? {} : { selected: detail.selected }),
            ...(detail?.pass === undefined ? {} : { pass: detail.pass }),
          });
        },
        fail: async (runId, nodeId, error, options) => {
          await this.runs.appendSystem(runId, {
            type: 'node.fail',
            nodeId,
            error,
            ...(options?.retryable ? { retryable: true } : {}),
          });
        },
        usage: async (record) => {
          await this.runs.recordUsage(record);
        },
      },
      audit,
    );

    // The archive service lives in ProjectsModule to avoid importing
    // RunsModule there; it gets its runtime releaser from this coordinator.
    this.archive?.registerReleaser({
      stopWorkspace: async (projectId, nodeId) => {
        await this.workspaces?.stop(projectId, nodeId, 'node-archived');
      },
      cancelNodeJobs: async (projectId, nodeId) => {
        if (!this.toolJobs) return [];
        const { rows } = await this.pool.query(
          `select distinct run_id from external_jobs
            where node_id = $1 and status = 'submitted'
              and run_id in (select id from runs where project_id = $2)`,
          [nodeId, projectId],
        );
        const cancelled: string[] = [];
        for (const row of rows) {
          cancelled.push(...((await this.toolJobs.cancel(String(row.run_id), nodeId)) ?? []));
        }
        return cancelled;
      },
    });
  }

  /** Shared recovery step: fail the interrupted attempt, then requeue it. */
  private async requeueInterrupted(
    runId: string,
    nodeId: string,
    label: string,
    error: string,
  ): Promise<void> {
    await this.runs.appendSystem(runId, { type: 'node.fail', nodeId, error });
    await this.runs.appendSystem(runId, { type: 'node.retry', nodeId });
    console.log(`[coordinator] requeued interrupted ${label} node ${nodeId} of run ${runId}`);
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.recover();
    await this.flushArchives();
    this.timer = setInterval(() => {
      this.tick().catch((error) => console.error('[coordinator] tick:', error));
    }, 1200);
  }

  /** Pending archives wait for the project's active run to terminate (§9.1). */
  private async flushArchives(): Promise<void> {
    try {
      await this.archive?.flushPending();
    } catch (error) {
      console.error('[coordinator] archive flush:', error);
    }
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.toolJobs?.shutdown().catch((error) => console.error('[coordinator] tool jobs:', error));
  }

  private async recover(): Promise<void> {
    const mode = resolveAgentRuntimeMode();
    const { rows } = await this.pool.query(
      "select id, state, pipeline from runs where status in ('running','paused')",
    );
    for (const row of rows) {
      const state = row.state as RunState;
      for (const node of Object.values(state.nodes)) {
        const graphNode = (row.pipeline.nodes as GraphNode[]).find(
          (item) => item.id === node.id,
        );
        const agentBranch = node.type === 'branch' && branchMode(graphNode) === 'agent';
        if (node.status !== 'running' || (node.type !== 'agent' && !agentBranch)) continue;

        if (mode === 'container') {
          // ADR-0008: confirm the old harness container is gone before the
          // node is retried, otherwise two containers write the same directory.
          try {
            const stopped = await stopHarnessContainersForNode({
              runner: this.containerRunner,
              audit: this.audit,
              runId: row.id,
              nodeId: node.id,
            });
            if (stopped.failed.length) {
              console.error(
                `[coordinator] 旧容器未删除，暂不重排节点 ${node.id}：` +
                  stopped.failed.map((item) => item.error).join('；'),
              );
              continue;
            }
          } catch (error) {
            const message = errorMessage(error);
            console.error(`[coordinator] 无法停止旧容器，暂不重排节点 ${node.id}：${message}`);
            await recordAuditSafely(
              this.audit,
              'container.cleanup.skipped',
              `${row.id}/${node.id}`,
              { error: message },
              'coordinator',
            );
            continue;
          }
        }

        try {
          await this.requeueInterrupted(
            row.id,
            node.id,
            'agent',
            '编排器重启时节点仍在运行',
          );
        } catch (error) {
          console.error('[coordinator] recover:', error);
        }
      }

      // A tool node interrupted mid-submit may already have an accepted job;
      // cancel it before retrying so no runner keeps working unseen.
      for (const node of Object.values(state.nodes)) {
        if (node.type !== 'tool' || node.status !== 'running') continue;
        try {
          const jobIds = (await this.toolJobs?.cancel(row.id, node.id)) ?? [];
          if (jobIds.length) {
            await recordAuditSafely(
              this.audit,
              'tool.job.cancelled',
              `${row.id}/${node.id}`,
              { jobIds, reason: 'orchestrator-restart' },
              'coordinator',
            );
          }
          await this.requeueInterrupted(
            row.id,
            node.id,
            'tool',
            '编排器重启时工具节点仍在运行',
          );
        } catch (error) {
          console.error('[coordinator] recover tool node:', error);
        }
      }

      // A formula branch evaluation is fast and side-effect-free apart from its
      // decision artifact; requeue it so a restart cannot strand `running`.
      // Agent-mode branches are harness sessions handled in the loop above.
      for (const node of Object.values(state.nodes)) {
        if (node.type !== 'branch' || node.status !== 'running') continue;
        const graphNode = (row.pipeline.nodes as GraphNode[]).find(
          (item) => item.id === node.id,
        );
        if (branchMode(graphNode) === 'agent') continue;
        try {
          await this.requeueInterrupted(
            row.id,
            node.id,
            'branch',
            '编排器重启时判断节点仍在求值',
          );
        } catch (error) {
          console.error('[coordinator] recover branch node:', error);
        }
      }
    }

    // Accepted jobs recorded before the restart keep polling.
    await this.toolJobs?.resume().catch((error) => {
      console.error('[coordinator] resume tool jobs:', error);
    });
  }

  /**
   * Read-only queue view for the run page. Positions come from the same global
   * FIFO order the scheduler uses, so a node waiting behind another project's
   * session reports its true place. Nodes the next tick has not ordered yet are
   * included with `pending: true`.
   */
  async queueSnapshot(
    projectId: string,
    runId: string,
  ): Promise<{
    agent: { global: number; project: number; activeGlobal: number; activeProject: number };
    tool: { global: number; active: number };
    nodes: Record<
      string,
      { kind: 'agent' | 'tool'; position: number; pending: boolean }
    >;
  }> {
    const { rows } = await this.pool.query(
      "select id, project_id, state, pipeline from runs where status = 'running' order by created_at, id",
    );

    const candidates: QueueCandidate[] = [];
    const current = new Map<string, 'agent' | 'tool'>();
    let waitingExternal = 0;
    const waitingKeys = new Set<string>();

    for (const row of rows) {
      const state = (
        typeof row.state === 'string' ? JSON.parse(row.state) : row.state
      ) as RunState;
      const pipeline = (
        typeof row.pipeline === 'string' ? JSON.parse(row.pipeline) : row.pipeline
      ) as Graph;
      for (const node of Object.values(state.nodes ?? {})) {
        const key = `${row.id}:${node.id}`;
        if (node.status === 'waiting_external') {
          waitingExternal += 1;
          waitingKeys.add(key);
        }
        if (node.status !== 'ready') continue;
        const graphNode = pipeline?.nodes?.find((item) => item.id === node.id);
        const kind = queueKind(node.type, branchMode(graphNode));
        if (!kind) continue;
        candidates.push({ key, kind, order: this.readyOrder.get(key) });
        if (row.id === runId) current.set(node.id, kind);
      }
    }

    const positions = queuePositions(candidates);
    const nodes: Record<
      string,
      { kind: 'agent' | 'tool'; position: number; pending: boolean }
    > = {};
    for (const [nodeId, kind] of current) {
      const position = positions.get(`${runId}:${nodeId}`);
      if (position) nodes[nodeId] = position;
      else nodes[nodeId] = { kind, position: 0, pending: true };
    }

    const activeGlobal = [...this.activeByProject.values()].reduce(
      (sum, count) => sum + count,
      0,
    );
    // Mirrors the scheduler's tool-slot count: accepted jobs plus submits that
    // are still in flight but not yet recorded as waiting.
    const toolActive =
      waitingExternal +
      [...this.toolInFlight].filter((key) => !waitingKeys.has(key)).length;

    return {
      agent: {
        global: this.limits.global,
        project: this.limits.project,
        activeGlobal,
        activeProject: this.activeByProject.get(projectId) ?? 0,
      },
      tool: { global: this.toolLimits.global, active: toolActive },
      nodes,
    };
  }

  private async tick(): Promise<void> {
    const { rows } = await this.pool.query(
      "select id from runs where status = 'running' order by created_at, id",
    );
    const candidates: AgentCandidate[] = [];
    const toolCandidates: ToolCandidate[] = [];
    const branchWork: Array<{ run: RunRecord; nodeId: string }> = [];
    let waitingExternal = 0;
    const waitingKeys = new Set<string>();
    const work = new Map<
      string,
      {
        run: RunRecord;
        nodeId: string;
        nodeName: string;
        kind: 'agent' | 'tool' | 'decision';
      }
    >();

    for (const row of rows) {
      const run = await this.runs.load(row.id);
      for (const node of Object.values(run.state.nodes)) {
        if (node.type === 'tool' && node.status === 'waiting_external') {
          waitingExternal += 1;
          waitingKeys.add(`${run.id}:${node.id}`);
        }
        if (node.status !== 'ready') continue;
        const graphNode = (run.pipeline.nodes as GraphNode[]).find(
          (item) => item.id === node.id,
        );
        if (node.type === 'branch') {
          // Formula evaluation is synchronous and cheap; it does not queue on
          // the agent or external-job limits. Agent evaluation is a harness
          // session and queues like an agent node (ticket #15). A malformed
          // stored graph still reaches evaluateBranch, which fails the node.
          const mode = branchMode(graphNode);
          const key = `${run.id}:${node.id}`;
          if (mode === 'agent') {
            if (work.has(key) || this.inFlight.has(key)) continue;
            let order = this.readyOrder.get(key);
            if (order === undefined) {
              order = ++this.nextOrder;
              this.readyOrder.set(key, order);
            }
            candidates.push({ key, projectId: run.project_id, order });
            work.set(key, {
              run,
              nodeId: node.id,
              nodeName: graphNode?.name ?? node.id,
              kind: 'decision',
            });
          } else if (!this.branchInFlight.has(key)) {
            branchWork.push({ run, nodeId: node.id });
          }
          continue;
        }
        if (node.type !== 'agent' && node.type !== 'tool') continue;
        const isTool = node.type === 'tool';
        const key = `${run.id}:${node.id}`;
        if (work.has(key)) continue;
        if (isTool ? this.toolInFlight.has(key) : this.inFlight.has(key)) continue;

        let order = this.readyOrder.get(key);
        if (order === undefined) {
          order = ++this.nextOrder;
          this.readyOrder.set(key, order);
        }
        if (isTool) {
          if (!this.toolJobs) continue;
          toolCandidates.push({ key, order });
        } else {
          candidates.push({ key, projectId: run.project_id, order });
        }
        work.set(key, {
          run,
          nodeId: node.id,
          nodeName: graphNode?.name ?? node.id,
          kind: isTool ? 'tool' : 'agent',
        });
      }
    }

    for (const key of this.readyOrder.keys()) {
      if (!work.has(key)) this.readyOrder.delete(key);
    }

    for (const key of planAgentStarts(candidates, this.activeByProject, this.limits)) {
      const item = work.get(key);
      if (!item || this.inFlight.has(key)) continue;

      this.inFlight.add(key);
      const projectId = item.run.project_id;
      this.activeByProject.set(projectId, (this.activeByProject.get(projectId) ?? 0) + 1);
      Promise.resolve()
        .then(() =>
          item.kind === 'decision'
            ? this.decisionExecutionFor(item.run, item.nodeId, item.nodeName)
            : this.executionFor(item.run, item.nodeId, item.nodeName),
        )
        .then((execution) => this.execute(execution))
        .catch((error) => console.error('[coordinator] execute:', error))
        .finally(() => {
          this.inFlight.delete(key);
          const remaining = (this.activeByProject.get(projectId) ?? 1) - 1;
          if (remaining > 0) this.activeByProject.set(projectId, remaining);
          else this.activeByProject.delete(projectId);
        });
    }

    // Tool nodes queue on the global external-job limit only (§5.3); over-limit
    // nodes stay `ready`. A submit in flight reserves a slot so a burst cannot
    // overshoot, but a node already counted as waiting is not counted twice.
    const activeJobs =
      waitingExternal + [...this.toolInFlight].filter((key) => !waitingKeys.has(key)).length;
    for (const key of planToolStarts(toolCandidates, activeJobs, this.toolLimits)) {
      const item = work.get(key);
      if (!item || this.toolInFlight.has(key) || !this.toolJobs) continue;

      this.toolInFlight.add(key);
      this.toolJobs
        .start(toolRunView(item.run), item.nodeId)
        .catch((error) => console.error('[coordinator] tool submit:', error))
        .finally(() => this.toolInFlight.delete(key));
    }

    for (const item of branchWork) {
      const key = `${item.run.id}:${item.nodeId}`;
      if (this.branchInFlight.has(key)) continue;

      this.branchInFlight.add(key);
      try {
        await this.evaluateBranch(item.run, item.nodeId);
      } catch (error) {
        console.error('[coordinator] branch:', error);
      } finally {
        this.branchInFlight.delete(key);
      }
    }

    await this.flushArchives();
  }

  /**
   * Evaluates a ready branch node, writes its decision deliverable and records
   * the `selected` target. An evaluation failure fails the node with the
   * formula's readable error; no default branch is ever taken.
   */
  private async evaluateBranch(run: RunRecord, nodeId: string): Promise<void> {
    const graphNode = (run.pipeline.nodes as GraphNode[]).find((item) => item.id === nodeId);
    if (!graphNode) return;

    try {
      await this.runs.appendSystem(run.id, { type: 'node.start', nodeId });
    } catch (error) {
      // Another transition already owns the node; the next tick re-reads it.
      console.error('[coordinator] branch start:', error);
      return;
    }

    try {
      const decision = evaluateBranchNode({
        node: graphNode,
        graph: { nodes: run.pipeline.nodes as GraphNode[] },
        state: run.state,
      });
      writeDecisionArtifact(nodeDirectory(run.project_id, nodeId), decision);
      await this.runs.appendSystem(run.id, {
        type: 'node.done',
        nodeId,
        selected: decision.selected,
        note: decision.reason,
        pass: decision.pass,
      });
    } catch (error) {
      const message = errorMessage(error);
      try {
        await this.runs.appendSystem(run.id, { type: 'node.fail', nodeId, error: message });
      } catch (failure) {
        console.error('[coordinator] branch fail:', failure);
      }
    }
  }

  /** Fields every harness session shares, agent node or judging branch. */
  private executionBase(
    run: RunRecord,
    nodeId: string,
    nodeName: string,
  ): Pick<
    AgentExecution,
    | 'runId'
    | 'projectId'
    | 'nodeId'
    | 'nodeName'
    | 'round'
    | 'attempt'
    | 'nodeDir'
    | 'upstream'
    | 'projectSharedDir'
  > {
    const node = run.state.nodes[nodeId];
    return {
      runId: run.id,
      projectId: run.project_id,
      nodeId,
      nodeName,
      round: node.round,
      attempt: node.attempt + 1,
      nodeDir: nodeDirectory(run.project_id, nodeId),
      upstream: this.upstreamDirectories(run, nodeId),
      projectSharedDir: projectSharedDirectory(run.project_id),
    };
  }

  private async executionFor(
    run: RunRecord,
    nodeId: string,
    nodeName: string,
  ): Promise<AgentExecution> {
    const graphNode = (run.pipeline.nodes as GraphNode[]).find((item) => item.id === nodeId);
    let roleCard: AgentRoleCard | null = null;
    let roleCardError: string | null = null;
    try {
      roleCard = await this.roleCardFor(graphNode);
    } catch (error) {
      roleCardError = errorMessage(error);
      console.error('[coordinator] role card lookup:', error);
    }
    const agentProfile = roleCard?.agentProfile ?? null;

    return {
      ...this.executionBase(run, nodeId, nodeName),
      roleCard,
      roleCardError,
      model:
        typeof agentProfile?.model === 'string' && agentProfile.model.trim()
          ? agentProfile.model.trim()
          : null,
      prompt:
        typeof agentProfile?.prompt === 'string' && agentProfile.prompt.trim()
          ? agentProfile.prompt.trim()
          : null,
      outputs: declaredOutputs(graphNode, roleCard),
      artifactSpecs: resolveArtifactSpecs(nodeArtifactSpecs(graphNode), roleCard?.artifactSpecs),
      returnPackage: await this.returnPackageFor(run, nodeId),
    };
  }

  /**
   * The package for the node's current round, present only when this run's
   * return reset the node; independent branches stay on their old round.
   */
  private async returnPackageFor(
    run: RunRecord,
    nodeId: string,
  ): Promise<BriefReturnPackage | null> {
    const round = run.state.nodes[nodeId]?.round ?? 1;
    let pkg: ReturnPackage | null;
    try {
      pkg = await loadReturnPackage(this.pool, run.id, round);
    } catch (error) {
      console.error('[coordinator] return package lookup:', error);
      return null;
    }
    if (!pkg?.nodes?.[nodeId]) return null;
    return {
      round: pkg.round,
      finishedRound: pkg.finishedRound,
      from: pkg.from,
      to: pkg.to,
      reason: pkg.reason,
      artifacts: pkg.targetArtifacts ?? [],
      memory: pkg.memory ?? [],
    };
  }

  /**
   * Agent-mode branch execution (ticket #15): same runtime, mounts, project
   * credential and usage path as an agent node, with the decision contract in
   * the brief and the node timeout enforced by the executor.
   */
  private async decisionExecutionFor(
    run: RunRecord,
    nodeId: string,
    nodeName: string,
  ): Promise<AgentExecution> {
    const graphNode = (run.pipeline.nodes as GraphNode[]).find((item) => item.id === nodeId);
    const config = parseBranchNodeConfig(graphNode);
    if (config.mode !== 'agent') {
      throw new Error(`判断节点 ${nodeId} 不是 agent 模式`);
    }

    return {
      ...this.executionBase(run, nodeId, nodeName),
      roleCard: null,
      roleCardError: null,
      model: config.model,
      prompt: config.prompt,
      outputs: null,
      artifactSpecs: [],
      returnPackage: await this.returnPackageFor(run, nodeId),
      timeoutMs: config.timeoutSeconds * 1000,
      decision: {
        resultFile: DECISION_RESULT_FILE,
        resultSchema: config.resultSchema,
        branchMap: config.branchMap,
      },
    };
  }

  /** The node's bound role-card version, or null when unbound. */
  private async roleCardFor(graphNode: GraphNode | undefined): Promise<AgentRoleCard | null> {
    const versionId = graphNode?.roleCardVersionId;
    if (typeof versionId !== 'string' || !versionId) return null;

    const { rows } = await this.pool.query(
      `select v.id as version_id, v.card_id, v.version, v.goal, v.process,
              v.inputs, v.outputs, v.artifact_specs, v.agent_profile, c.name
         from role_card_versions v
         join role_cards c on c.id = v.card_id
        where v.id = $1`,
      [versionId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      versionId: row.version_id,
      cardId: row.card_id,
      name: row.name,
      version: Number(row.version),
      goal: row.goal ?? '',
      process: row.process ?? '',
      inputs: row.inputs ?? '',
      outputs: row.outputs ?? '',
      artifactSpecs: parseOutputSpecs(row.artifact_specs),
      agentProfile:
        row.agent_profile && typeof row.agent_profile === 'object'
          ? row.agent_profile
          : null,
    };
  }

  /** Ancestor node directories are mounted read-only for the harness. */
  private upstreamDirectories(
    run: RunRecord,
    nodeId: string,
  ): Array<{ nodeId: string; dir: string }> {
    const seen = new Set<string>();
    const stack = [...(run.state.nodes[nodeId]?.deps ?? [])];
    while (stack.length) {
      const current = stack.pop()!;
      if (seen.has(current)) continue;
      seen.add(current);
      stack.push(...(run.state.nodes[current]?.deps ?? []));
    }
    return [...seen].map((id) => ({
      nodeId: id,
      dir: nodeDirectory(run.project_id, id),
    }));
  }

  private async execute(execution: AgentExecution): Promise<void> {
    try {
      await this.runs.appendSystem(execution.runId, { type: 'node.start', nodeId: execution.nodeId });
    } catch (error) {
      // Another worker or a concurrent transition may already own this node.
      console.error('[coordinator] start:', error);
      return;
    }

    try {
      mkdirSync(execution.nodeDir, { recursive: true });
      for (const upstream of execution.upstream) mkdirSync(upstream.dir, { recursive: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'node directory unavailable';
      try {
        await this.runs.appendSystem(execution.runId, {
          type: 'node.fail',
          nodeId: execution.nodeId,
          error: `节点目录不可用：${message}`,
        });
      } catch (failure) {
        console.error('[coordinator] fail:', failure);
      }
      return;
    }

    await this.executor.run(execution);
  }
}

function toolRunView(run: RunRecord): ToolRun {
  return {
    id: run.id,
    projectId: run.project_id,
    pipeline: run.pipeline as unknown as ToolRun['pipeline'],
    state: run.state,
  };
}

/**
 * Owns the tool-job service. It needs the run event sink and credential
 * resolver but not `RunService` itself, so `RunService` can depend on it via
 * the `TOOL_JOBS` provider without a constructor cycle.
 */
@Injectable()
export class RunJobs {
  readonly jobs: ToolJobService;

  constructor(
    @Inject(PG_POOL) pool: Pool,
    @Inject(PLUGIN_SOURCES) sources: PluginSources,
    credentials: ProjectCredentialsService,
    audit: AuditService,
    @Inject(EXTERNAL_JOBS) store: ExternalJobStore,
    executor: ToolExecutor,
  ) {
    const loadRun = async (runId: string): Promise<ToolRun | null> => {
      const { rows } = await pool.query('select * from runs where id = $1', [runId]);
      return rows[0] ? toolRunView(rows[0] as RunRecord) : null;
    };
    this.jobs = new ToolJobService({
      executor,
      sources,
      store,
      loadRun,
      sink: { appendSystem: (runId, event) => appendSystemEvent(pool, audit, runId, event) },
      workspace: (run, nodeId) => nodeDirectory(run.projectId, nodeId),
      audit: (action, target, detail) => audit.record(null, action, target, detail),
      // A declared secret name defaults to the credential provider of the same
      // name; node `secrets` maps a name to a different provider.
      secrets: async (run, nodeId, names) => {
        if (!run) return {};
        let config;
        try {
          config = parseToolNodeConfig(nodeOf(run, nodeId));
        } catch {
          return {};
        }
        const resolved: Record<string, string> = {};
        for (const name of names) {
          try {
            const credential = await credentials.resolve(run.projectId, config.secrets[name] ?? name);
            if (credential) resolved[name] = credential.secret;
          } catch {
            // A missing or unreadable credential fails the node as retryable.
          }
        }
        return resolved;
      },
    });
  }
}

@Controller()
export class RunsController {
  constructor(
    private readonly runs: RunService,
    private readonly coordinator: RunCoordinator,
  ) {}

  @Get('runs/:id/queue')
  async queue(
    @Req() request: { account: Account },
    @Param('id') id: string,
  ): Promise<{
    agent: { global: number; project: number; activeGlobal: number; activeProject: number };
    tool: { global: number; active: number };
    nodes: Record<
      string,
      { kind: 'agent' | 'tool'; position: number; pending: boolean }
    >;
  }> {
    // `get` also enforces project access before any queue data leaks.
    const run = await this.runs.get(request.account, id);
    return this.coordinator.queueSnapshot(run.projectId, id);
  }

  @Get('projects/:projectId/runs')
  list(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
  ): Promise<any[]> {
    return this.runs.list(request.account, projectId);
  }

  @Post('projects/:projectId/runs')
  create(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
  ): Promise<any> {
    return this.runs.create(request.account, projectId);
  }

  @Get('runs/:id')
  get(@Req() request: { account: Account }, @Param('id') id: string): Promise<any> {
    return this.runs.get(request.account, id);
  }

  @Get('runs/:id/events')
  events(@Req() request: { account: Account }, @Param('id') id: string): Promise<any[]> {
    return this.runs.events(request.account, id);
  }

  @Get('runs/:id/usage')
  usage(@Req() request: { account: Account }, @Param('id') id: string): Promise<any> {
    return this.runs.usage(request.account, id);
  }

  @Get('runs/:id/nodes/:nodeId/usage')
  nodeUsage(
    @Req() request: { account: Account },
    @Param('id') id: string,
    @Param('nodeId') nodeId: string,
  ): Promise<any> {
    return this.runs.usage(request.account, id, nodeId);
  }

  @Get('runs/:id/nodes/:nodeId/transcript')
  transcript(
    @Req() request: { account: Account },
    @Param('id') id: string,
    @Param('nodeId') nodeId: string,
  ): Promise<any> {
    return this.runs.transcript(request.account, id, nodeId);
  }

  @Get('runs/:id/rounds')
  rounds(@Req() request: { account: Account }, @Param('id') id: string): Promise<any[]> {
    return this.runs.rounds(request.account, id);
  }

  @Get('runs/:id/nodes/:nodeId/rounds')
  nodeRounds(
    @Req() request: { account: Account },
    @Param('id') id: string,
    @Param('nodeId') nodeId: string,
  ): Promise<any[]> {
    return this.runs.nodeRounds(request.account, id, nodeId);
  }

  @Get('runs/:id/nodes/:nodeId/return-package')
  returnPackage(
    @Req() request: { account: Account },
    @Param('id') id: string,
    @Param('nodeId') nodeId: string,
  ): Promise<any> {
    return this.runs.returnPackage(request.account, id, nodeId);
  }

  @Post('runs/:id/events')
  append(
    @Req() request: { account: Account },
    @Param('id') id: string,
    @Body() body: Partial<RunEvent> & { type?: string },
  ): Promise<{ state: RunState }> {
    return this.runs.append(request.account, id, body);
  }

  @Post('runs/:id/decisions')
  decide(
    @Req() request: { account: Account },
    @Param('id') id: string,
    @Body()
    body: {
      action?: 'add-round' | 'takeover' | 'terminate';
      nodeId?: string;
      assigneeId?: string;
      reason?: string;
    },
  ): Promise<{ state: RunState }> {
    return this.runs.decide(request.account, id, body);
  }

  @Post('runs/:id/nodes/:nodeId/persist-takeover')
  persistTakeover(
    @Req() request: { account: Account },
    @Param('id') id: string,
    @Param('nodeId') nodeId: string,
  ): Promise<{ graph: Graph }> {
    return this.runs.persistTakeover(request.account, id, nodeId);
  }

  @Post('runs/:id/nodes/:nodeId/assign')
  assignNode(
    @Req() request: { account: Account },
    @Param('id') id: string,
    @Param('nodeId') nodeId: string,
    @Body() body: { assigneeId?: string; reason?: string },
  ): Promise<{ state: RunState }> {
    return this.runs.assignNode(request.account, id, nodeId, body);
  }

  @Post('runs/:id/nodes/:nodeId/cancel')
  cancelNode(
    @Req() request: { account: Account },
    @Param('id') id: string,
    @Param('nodeId') nodeId: string,
  ): Promise<{ state: RunState }> {
    return this.runs.cancelNode(request.account, id, nodeId);
  }

  @Post('runs/:id/nodes/:nodeId/start')
  start(
    @Req() request: { account: Account },
    @Param('id') id: string,
    @Param('nodeId') nodeId: string,
  ): Promise<{ state: RunState }> {
    return this.runs.humanAction(request.account, id, nodeId, 'start');
  }

  @Post('runs/:id/nodes/:nodeId/submit')
  submit(
    @Req() request: { account: Account },
    @Param('id') id: string,
    @Param('nodeId') nodeId: string,
    @Body() body: {
      note?: string;
      confirmSharedChanges?: boolean;
      return?: { to?: string; reason?: string };
    },
  ): Promise<{ state: RunState }> {
    return this.runs.humanAction(request.account, id, nodeId, 'submit', body?.note ?? '', {
      confirmSharedChanges: body?.confirmSharedChanges === true,
      return: body?.return,
    });
  }
}

@Module({
  imports: [
    ProjectsModule,
    RuntimeModule,
    SharedModule,
    PluginsModule,
    ProjectCredentialsModule,
  ],
  controllers: [RunsController],
  providers: [
    RunService,
    RunJobs,
    RunCoordinator,
    ToolExecutor,
    PgExternalJobStore,
    {
      provide: EXTERNAL_JOBS,
      useFactory: (store: PgExternalJobStore): ExternalJobStore => store,
      inject: [PgExternalJobStore],
    },
    {
      provide: TOOL_JOBS,
      useFactory: (jobs: RunJobs): ToolJobService => jobs.jobs,
      inject: [RunJobs],
    },
  ],
  exports: [RunService],
})
export class RunsModule {}

/** Node-level output declaration overrides the role card's natural-language outputs. */
function declaredOutputs(
  graphNode: GraphNode | undefined,
  roleCard: AgentRoleCard | null,
): string | null {
  const nodeOutputs = graphNode?.outputs;
  if (typeof nodeOutputs === 'string' && nodeOutputs.trim()) return nodeOutputs.trim();
  if (Array.isArray(nodeOutputs)) {
    const names = nodeOutputs
      .map((item) =>
        item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string'
          ? (item as { name: string }).name.trim()
          : '',
      )
      .filter(Boolean);
    if (names.length) return names.join('、');
    const joined = nodeOutputs.filter((item): item is string => typeof item === 'string');
    if (joined.length) return joined.join('、');
  }
  return roleCard?.outputs?.trim() || null;
}
