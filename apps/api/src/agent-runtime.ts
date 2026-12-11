import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  describeOutputSpecs,
  missingRequiredArtifacts,
  type OutputSpec,
} from './artifacts';
import { recordAuditSafely, type AuditSink } from './audit-sink';
import {
  DECISION_FILE,
  evaluateDecisionResult,
  readDecisionResult,
  writeDecisionArtifact,
  type BranchDecision,
  type BranchMap,
} from './branch';
import {
  COWOKER_LABELS,
  HARNESS_CONTAINER_KIND,
  stopFailureAction,
  type ContainerMount,
  type ContainerRunner,
  type ContainerSpec,
} from './container-runner';
import { errorMessage } from './errors';
import { DATA_DIR } from './paths';
import {
  buildPiAgentConfig,
  HarnessConfigError,
  parseModelReference,
  type ResolvedProjectCredential,
} from './provider-config';
import {
  buildSessionBrief,
  HARNESS_AGENT_DIR,
  HARNESS_CONTROL_DIR,
  HARNESS_SHARED_DIR,
  HARNESS_UPSTREAM_ROOT,
  HARNESS_WORK_DIR,
  MASKED_CONTEXT_FILES,
  renderSessionBriefPrompt,
  type BriefReturnPackage,
} from './session-brief';

/** A directory an agent may read as an input: an upstream node's private directory. */
export interface UpstreamDirectory {
  nodeId: string;
  dir: string;
}

export interface AgentProfile {
  harness?: string;
  model?: string;
  prompt?: string;
}

/** Agent-evaluated branch: where the judgment lands and how it is checked. */
export interface DecisionExecutionConfig {
  /** File under the node directory the agent must write, e.g. decision-result.json. */
  resultFile: string;
  resultSchema: Record<string, unknown> | boolean;
  branchMap: BranchMap;
}

export interface AgentRoleCard {
  versionId: string;
  cardId?: string;
  name?: string;
  version?: number;
  goal: string;
  process: string;
  inputs: string;
  outputs: string;
  artifactSpecs: OutputSpec[];
  agentProfile: AgentProfile | null;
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
  /** Host path of the project shared directory (mounted read-only). */
  projectSharedDir: string;
  roleCard: AgentRoleCard | null;
  /** Why the bound role card could not be read, when the lookup itself failed. */
  roleCardError?: string | null;
  /** Role-card model in `provider/model` form. */
  model: string | null;
  /** Role-card prompt/task for this node. */
  prompt: string | null;
  /** Node-level output declaration, falling back to the role card's outputs. */
  outputs: string | null;
  /** Machine-checkable output declaration used to gate completion. */
  artifactSpecs: OutputSpec[];
  /** Deadline for an agent-evaluated branch; absent for regular agent nodes. */
  timeoutMs?: number;
  /** Present when this execution judges a branch instead of doing node work. */
  decision?: DecisionExecutionConfig;
  /** Previous-round context when this node was reset by a return (ticket #16). */
  returnPackage?: BriefReturnPackage | null;
}

export interface AgentUsage {
  sessionId?: string | null;
  provider?: string;
  model?: string;
  tokensUsed?: number | null;
  contextSize?: number | null;
  costUsd?: number | null;
  toolCalls?: number | null;
  durationMs?: number | null;
  /** Path relative to the API data directory. */
  transcriptPath?: string | null;
}

export type AgentRunOutcome =
  | { ok: true; summary?: string; usage?: AgentUsage }
  | {
      ok: false;
      error: string;
      cancelled?: boolean;
      /** Preflight/auth failures stay retryable instead of opening a decision. */
      retryable?: boolean;
      usage?: AgentUsage;
    };

export interface AgentCancelSelector {
  runId: string;
  nodeId?: string;
}

/** Run/node cancellation requests, including ones that arrive before a container. */
class CancellationTracker {
  private readonly runs = new Set<string>();
  private readonly nodes = new Set<string>();

  request({ runId, nodeId }: AgentCancelSelector): void {
    if (nodeId) this.nodes.add(`${runId}:${nodeId}`);
    else this.runs.add(runId);
  }

  isCancelled(runId: string, nodeId: string): boolean {
    return this.runs.has(runId) || this.nodes.has(`${runId}:${nodeId}`);
  }

  clearNode(runId: string, nodeId: string): void {
    this.nodes.delete(`${runId}:${nodeId}`);
  }
}

export type UsageRecord = AgentUsage & {
  runId: string;
  nodeId: string;
  round: number;
  attempt: number;
};

/**
 * Agent nodes execute only through this port (ADR-0004, ADR-0005).
 * The real implementation runs a pi harness container; tests and local demos
 * use FakeAgentRuntime via an explicit AGENT_RUNTIME=fake opt-in.
 */
export interface AgentRuntime {
  execute(execution: AgentExecution): Promise<AgentRunOutcome>;
  /** Stops active sessions for a run or a single node; optional for fake runtimes. */
  cancel?(selector: AgentCancelSelector): Promise<void>;
  shutdown(): Promise<void>;
}

/** Run-state transitions and metering the executor reports to the coordinator. */
export interface AgentNodeSink {
  done(
    runId: string,
    nodeId: string,
    note?: string,
    detail?: { selected?: string; pass?: boolean },
  ): Promise<void>;
  fail(
    runId: string,
    nodeId: string,
    error: string,
    options?: { retryable?: boolean },
  ): Promise<void>;
  usage?(record: UsageRecord): Promise<void>;
}

/** Minimal credential boundary so the runtime stays testable without a database. */
export interface CredentialResolver {
  resolve(projectId: string, provider: string): Promise<ResolvedProjectCredential | null>;
}

function cancelledOutcome(
  message = 'harness 会话被取消',
  usage?: AgentUsage,
): AgentRunOutcome {
  return { ok: false, cancelled: true, error: message, ...(usage ? { usage } : {}) };
}

function usageAudit(usage: AgentUsage | undefined): Record<string, unknown> {  if (!usage) return {};
  return Object.fromEntries(
    Object.entries({
      sessionId: usage.sessionId,
      provider: usage.provider,
      model: usage.model,
      tokensUsed: usage.tokensUsed,
      costUsd: usage.costUsd,
      toolCalls: usage.toolCalls,
      transcriptPath: usage.transcriptPath,
    }).filter(([, value]) => value !== undefined && value !== null),
  );
}

export class AgentNodeExecutor {
  constructor(
    private readonly runtime: AgentRuntime,
    private readonly sink: AgentNodeSink,
    private readonly audit: AuditSink,
  ) {}

  async run(execution: AgentExecution): Promise<void> {
    if (execution.decision) {
      await this.runDecision(execution);
      return;
    }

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
      await this.sink.fail(execution.runId, execution.nodeId, message, {
        retryable: false,
      });
      return;
    }

    await this.recordUsage(execution, outcome.usage);

    if (!outcome.ok && outcome.cancelled) {
      // The run/node cancel event already moved the node to `cancelled`;
      // reporting another transition here would be rejected as stale.
      await recordAuditSafely(this.audit, 'agent.runtime.cancelled', target, {
        ...detail,
        ...usageAudit(outcome.usage),
      }, 'agent runtime');
      return;
    }

    if (outcome.ok) {
      let missing: OutputSpec[];
      try {
        missing = missingRequiredArtifacts(execution.nodeDir, execution.artifactSpecs);
      } catch (error) {
        const message = `无法检查输出声明：${errorMessage(error)}`;
        await recordAuditSafely(this.audit, 'agent.artifacts.checkFailed', target, {
          ...detail,
          error: message,
        }, 'agent runtime');
        await this.sink.fail(execution.runId, execution.nodeId, message, {
          retryable: false,
        });
        return;
      }
      if (missing.length) {
        await recordAuditSafely(this.audit, 'agent.artifacts.missing', target, {
          ...detail,
          missing: missing.map((spec) => ({ name: spec.name, glob: spec.glob })),
        }, 'agent runtime');
        await this.sink.fail(
          execution.runId,
          execution.nodeId,
          `缺少必需输出：${describeOutputSpecs(missing)}`,
          { retryable: false },
        );
        return;
      }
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
          .fail(execution.runId, execution.nodeId, message, { retryable: false })
          .catch((failure) => console.error('[executor] fallback node.fail:', failure));
        return;
      }
      await recordAuditSafely(this.audit, 'agent.runtime.completed', target, {
        ...detail,
        ...usageAudit(outcome.usage),
        summary: outcome.summary,
      }, 'agent runtime');
      return;
    }

    await recordAuditSafely(this.audit, 'agent.runtime.failed', target, {
      ...detail,
      ...usageAudit(outcome.usage),
      error: outcome.error,
    }, 'agent runtime');
    await this.sink.fail(execution.runId, execution.nodeId, outcome.error, {
      retryable: outcome.retryable === true,
    });
  }

  /**
   * Agent-evaluated branch (ticket #15): run the judging session, read the
   * structured judgment, validate it and only then emit `selected`. A timeout
   * or any schema/contract failure fails the node; no default branch is taken.
   */
  private async runDecision(execution: AgentExecution): Promise<void> {
    const config = execution.decision!;
    const target = execution.runId;
    const detail = {
      nodeId: execution.nodeId,
      projectId: execution.projectId,
      round: execution.round,
      attempt: execution.attempt,
    };

    try {
      // A retry must never accept the previous attempt's judgment if this
      // session fails to write a new one.
      rmSync(path.join(execution.nodeDir, config.resultFile), { force: true });
    } catch (error) {
      await this.failDecision(execution, detail, 'branch.agent.failed',
        `无法清理旧的判断结果：${errorMessage(error)}`);
      return;
    }

    let outcome: AgentRunOutcome;
    try {
      outcome = await this.executeDecision(execution);
    } catch (error) {
      await this.failDecision(execution, detail, 'branch.agent.failed', errorMessage(error));
      return;
    }

    await this.recordUsage(execution, outcome.usage);

    if (!outcome.ok && outcome.cancelled) {
      await recordAuditSafely(this.audit, 'branch.agent.cancelled', target, {
        ...detail,
        ...usageAudit(outcome.usage),
      }, 'agent runtime');
      return;
    }

    if (!outcome.ok) {
      await this.failDecision(execution, detail, 'branch.agent.failed', outcome.error, {
        retryable: outcome.retryable,
        usage: outcome.usage,
      });
      return;
    }

    let decision: BranchDecision;
    try {
      const judgment = readDecisionResult(execution.nodeDir, config.resultFile);
      decision = evaluateDecisionResult(judgment, config);
      writeDecisionArtifact(execution.nodeDir, decision);
    } catch (error) {
      await this.failDecision(execution, detail, 'branch.agent.invalid',
        errorMessage(error), { usage: outcome.usage });
      return;
    }

    try {
      await this.sink.done(execution.runId, execution.nodeId, decision.reason, {
        selected: decision.selected,
        pass: decision.pass,
      });
    } catch (error) {
      const message = `完成事件写入失败：${errorMessage(error)}`;
      console.error('[executor] branch done:', error);
      // A failed node must not keep a deliverable claiming a selected branch.
      rmSync(path.join(execution.nodeDir, DECISION_FILE), { force: true });
      await this.sink
        .fail(execution.runId, execution.nodeId, message, { retryable: false })
        .catch((failure) => console.error('[executor] fallback node.fail:', failure));
      return;
    }

    await recordAuditSafely(this.audit, 'branch.agent.completed', target, {
      ...detail,
      ...usageAudit(outcome.usage),
      pass: decision.pass,
      reason: decision.reason,
      selected: decision.selected,
    }, 'agent runtime');
  }

  /** Records a decision failure and fails the node; no branch is selected. */
  private async failDecision(
    execution: AgentExecution,
    detail: Record<string, unknown>,
    action: string,
    error: string,
    options: { retryable?: boolean; usage?: AgentUsage } = {},
  ): Promise<void> {
    await recordAuditSafely(this.audit, action, execution.runId, {
      ...detail,
      ...usageAudit(options.usage),
      error,
    }, 'agent runtime');
    await this.sink.fail(execution.runId, execution.nodeId, error, {
      retryable: options.retryable === true,
    });
  }

  /** Enforces the node's decision deadline and stops the session on expiry. */
  private async executeDecision(execution: AgentExecution): Promise<AgentRunOutcome> {
    const timeoutMs = execution.timeoutMs;
    if (timeoutMs === undefined) return this.runtime.execute(execution);

    const timeoutMarker = Symbol('decision-timeout');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof timeoutMarker>((resolve) => {
      timer = setTimeout(() => resolve(timeoutMarker), timeoutMs);
    });
    const running = this.runtime
      .execute(execution)
      .catch((error): AgentRunOutcome => ({ ok: false, error: errorMessage(error) }));

    const first = await Promise.race([running, timeout]);
    if (timer) clearTimeout(timer);

    if (first === timeoutMarker) {
      await this.runtime
        .cancel?.({ runId: execution.runId, nodeId: execution.nodeId })
        .catch((error) => console.error('[executor] decision cancel:', error));
      // The stopped session usually writes its result on SIGTERM; wait briefly
      // so a timed-out judging turn is still metered and its transcript path
      // is recorded. A session that never settles must not block the failure.
      const settled = await settleWithin(running, DECISION_CANCEL_SETTLE_MS);
      return {
        ok: false,
        error: `判断评估超时（${formatSeconds(timeoutMs)} 秒），未选择分支`,
        ...(settled?.usage ? { usage: settled.usage } : {}),
      };
    }
    return first;
  }

  /** A metering failure must not hide the domain outcome. */
  private async recordUsage(
    execution: AgentExecution,
    usage: AgentUsage | undefined,
  ): Promise<void> {
    if (!usage || !this.sink.usage) return;
    try {
      await this.sink.usage({
        runId: execution.runId,
        nodeId: execution.nodeId,
        round: execution.round,
        attempt: execution.attempt,
        ...usage,
      });
    } catch (error) {
      console.error('[executor] usage:', error);
    }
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
  private readonly waiters = new Map<string, () => void>();
  private readonly cancellations = new CancellationTracker();

  constructor(options: FakeAgentRuntimeOptions = {}) {
    this.delayMs = Math.max(0, options.delayMs ?? 0);
  }

  async execute(execution: AgentExecution): Promise<AgentRunOutcome> {
    const key = `${execution.runId}:${execution.nodeId}`;
    if (this.cancellations.isCancelled(execution.runId, execution.nodeId)) {
      return cancelledOutcome('fake harness cancelled');
    }

    if (this.delayMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.waiters.delete(key);
          resolve();
        }, this.delayMs);
        this.waiters.set(key, () => {
          clearTimeout(timer);
          this.waiters.delete(key);
          resolve();
        });
      });
    }

    if (this.cancellations.isCancelled(execution.runId, execution.nodeId)) {
      return cancelledOutcome('fake harness cancelled');
    }

    mkdirSync(execution.nodeDir, { recursive: true });
    writeFileSync(
      path.join(execution.nodeDir, 'agent-output.md'),
      `# ${execution.nodeName}\n\nFake harness output at ${new Date().toISOString()}\n`,
      'utf8',
    );
    // Fake mode cannot run real work, so for literal declared paths (no glob
    // metacharacters) it writes a deterministic placeholder. That keeps
    // acceptance flows such as `case-matrix.yaml` satisfiable without a real
    // harness, while wildcard specs remain unsatisfied as documented.
    for (const spec of execution.artifactSpecs) {
      if (!spec.glob || /[*?[]/.test(spec.glob)) continue;
      const segments = spec.glob.replace(/\\/g, '/').split('/');
      if (path.isAbsolute(spec.glob) || segments.includes('..')) continue;
      const file = path.join(execution.nodeDir, ...segments);
      if (existsSync(file)) continue;
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `# fake artifact: ${spec.glob}\n`, 'utf8');
    }
    return { ok: true, summary: 'fake harness completed' };
  }

  async cancel({ runId, nodeId }: AgentCancelSelector): Promise<void> {
    this.cancellations.request({ runId, nodeId });

    for (const [key, resolve] of this.waiters) {
      if (key.startsWith(`${runId}:`) && (!nodeId || key === `${runId}:${nodeId}`)) {
        resolve();
      }
    }
  }

  async shutdown(): Promise<void> {}
}

export const DEFAULT_HARNESS_IMAGE = 'cowoker/harness-pi:1.9.0';
export const DEFAULT_PI_COMMAND = '/app/bin/pi-cowoker';
export const CANCEL_GRACE_SECONDS = 5;
/** How long a timed-out decision waits for the session to report its usage. */
const DECISION_CANCEL_SETTLE_MS = 1000;

export interface ContainerAgentRuntimeOptions {
  runner: ContainerRunner;
  image: string;
  audit?: AuditSink;
  /** Resolves encrypted project credentials for the role-card provider. */
  credentials?: CredentialResolver;
  /** Grace period before the Docker daemon kills a stopping container. */
  stopGraceSeconds?: number;
  /** The API process's data root, e.g. /data. */
  dataDir?: string;
  /** The same directory as seen by the Docker daemon (bind/volume mountpoint). */
  hostDataDir?: string;
  /** Prompt timeout forwarded to the in-container session runner. */
  promptTimeoutMs?: number;
}

interface HarnessSessionResult {
  ok?: boolean;
  summary?: string;
  error?: string;
  stopReason?: string;
  sessionId?: string;
  model?: string;
  usage?: {
    tokensUsed?: number;
    contextSize?: number;
    costUsd?: number | null;
  };
  toolCalls?: number;
  durationMs?: number;
}

interface PreparedSession {
  sessionId: string;
  sessionRoot: string;
  agentDir: string;
  controlDir: string;
  spec: ContainerSpec;
  provider: string;
  model: string;
}

/**
 * Production AgentRuntime (ADR-0005, ADR-0009/0010/0011). The harness image
 * runs a pi ACP session inside the container and writes result/transcript
 * files through the /control mount; the exit code and result file decide the
 * node outcome.
 */
export class ContainerAgentRuntime implements AgentRuntime {
  private readonly runner: ContainerRunner;
  private readonly image: string;
  private readonly audit?: AuditSink;
  private readonly credentials?: CredentialResolver;
  private readonly stopGraceSeconds: number;
  private readonly dataDir: string;
  private readonly hostDataDir: string;
  private readonly promptTimeoutMs: number;
  private readonly active = new Map<string, { runId: string; nodeId: string }>();
  private readonly cancelRequested = new Set<string>();
  private readonly cancellations = new CancellationTracker();

  constructor(options: ContainerAgentRuntimeOptions) {
    this.runner = options.runner;
    this.image = options.image;
    this.audit = options.audit;
    this.credentials = options.credentials;
    this.stopGraceSeconds = options.stopGraceSeconds ?? 10;
    this.dataDir = options.dataDir ?? DATA_DIR;
    this.hostDataDir = options.hostDataDir ?? this.dataDir;
    this.promptTimeoutMs = options.promptTimeoutMs ?? 30 * 60 * 1000;
  }

  async execute(execution: AgentExecution): Promise<AgentRunOutcome> {
    if (this.cancellations.isCancelled(execution.runId, execution.nodeId)) {
      return cancelledOutcome();
    }

    let prepared: PreparedSession;
    try {
      prepared = await this.prepare(execution);
    } catch (error) {
      return { ok: false, error: errorMessage(error), retryable: true };
    }

    if (this.cancellations.isCancelled(execution.runId, execution.nodeId)) {
      this.removeAgentConfig(prepared);
      return cancelledOutcome();
    }

    let id: string;
    try {
      id = (await this.runner.start(prepared.spec)).id;
    } catch (error) {
      this.removeAgentConfig(prepared);
      return { ok: false, error: errorMessage(error), retryable: true };
    }

    this.active.set(id, { runId: execution.runId, nodeId: execution.nodeId });
    if (this.cancellations.isCancelled(execution.runId, execution.nodeId)) {
      // Cancellation landed while the container was being created.
      this.cancelRequested.add(id);
      await this.runner
        .stop(id, { graceSeconds: CANCEL_GRACE_SECONDS })
        .catch((error) =>
          console.error('[runtime] 取消启动中的容器失败:', errorMessage(error)),
        );
    }
    try {
      const { exitCode } = await this.runner.wait(id);
      const result = this.readResult(prepared.controlDir);
      const usage = this.usageFrom(result, prepared);

      if (
        this.cancelRequested.has(id) ||
        this.cancellations.isCancelled(execution.runId, execution.nodeId)
      ) {
        return cancelledOutcome('harness 会话被取消', usage);
      }

      if (result) {
        if (result.stopReason === 'cancelled') {
          if (
            this.cancelRequested.has(id) ||
            this.cancellations.isCancelled(execution.runId, execution.nodeId)
          ) {
            return cancelledOutcome('harness 会话被取消', usage);
          }
          return {
            ok: false,
            error: 'harness 会话在未被平台取消的情况下返回 cancelled，按失败处理。',
            usage,
          };
        }
        if (result.stopReason === 'refusal') {
          return {
            ok: false,
            error: `harness 会话被模型拒绝${result.error ? `：${result.error}` : ''}`,
            usage,
          };
        }
        if (result.ok === false) {
          return {
            ok: false,
            error: this.resultError(result, exitCode),
            retryable: isAuthFailure(result.error),
            usage,
          };
        }
        if (exitCode !== 0) {
          return {
            ok: false,
            error: await this.exitError(id, exitCode, result.error),
            usage,
          };
        }
        if (result.ok !== true) {
          return {
            ok: false,
            error: 'harness 会话结果缺少 ok 标记，无法确认节点完成。',
            usage,
          };
        }
        return {
          ok: true,
          summary:
            result.summary?.trim() ||
            `pi 会话完成（${result.stopReason ?? 'end_turn'}）`,
          usage,
        };
      }

      if (exitCode !== 0) {
        return {
          ok: false,
          error: await this.exitError(id, exitCode),
          usage,
        };
      }
      return {
        ok: false,
        error: 'harness 未写出会话结果（result.json），无法确认节点完成。',
        usage,
      };
    } catch (error) {
      return { ok: false, error: `harness 执行失败：${errorMessage(error)}` };
    } finally {
      this.active.delete(id);
      this.cancelRequested.delete(id);
      this.cancellations.clearNode(execution.runId, execution.nodeId);
      await this.runner
        .remove(id)
        .catch((error) => console.error('[runtime] 清理容器失败:', errorMessage(error)));
      this.removeAgentConfig(prepared);
    }
  }

  /**
   * Resolves the model and credential before any container starts, then writes
   * the per-session pi config and the session brief into mounted directories.
   */
  private async prepare(execution: AgentExecution): Promise<PreparedSession> {
    if (execution.decision) {
      if (!execution.model?.trim()) {
        throw new HarnessConfigError(
          '判断节点（agent 模式）未配置模型，无法启动评估会话。',
        );
      }
      if (!execution.prompt?.trim()) {
        throw new HarnessConfigError(
          '判断节点（agent 模式）未配置 prompt，无法启动评估会话。',
        );
      }
    } else {
      if (execution.roleCardError) {
        throw new HarnessConfigError(
          `无法读取节点绑定的角色卡：${execution.roleCardError}`,
        );
      }
      if (!execution.roleCard) {
        throw new HarnessConfigError(
          '智能体节点未绑定角色卡，无法确定模型与任务。请在流水线中为节点选择角色卡版本。',
        );
      }
      const requestedHarness = execution.roleCard.agentProfile?.harness;
      if (
        typeof requestedHarness === 'string' &&
        requestedHarness.trim() &&
        requestedHarness.trim().toLowerCase() !== 'pi'
      ) {
        throw new HarnessConfigError(
          `角色卡指定的 harness「${requestedHarness}」不受支持；M1 只支持 pi。`,
        );
      }
    }
    const modelRef = parseModelReference(execution.model);
    if (!this.credentials) {
      throw new HarnessConfigError('模型凭据解析器不可用，无法启动智能体会话。');
    }

    let credential: ResolvedProjectCredential | null;
    try {
      credential = await this.credentials.resolve(execution.projectId, modelRef.provider);
    } catch (error) {
      throw new HarnessConfigError(
        `无法读取项目凭据（provider「${modelRef.provider}」）：${errorMessage(error)}`,
      );
    }
    if (!credential) {
      throw new HarnessConfigError(
        `项目未配置 provider「${modelRef.provider}」的模型凭据。` +
          '请联系项目负责人或系统管理员在项目设置中填写。',
      );
    }

    const config = buildPiAgentConfig({ model: modelRef, credential });
    const provider = modelRef.provider;
    const model = `${provider}/${modelRef.modelId}`;
    const sessionId = randomUUID();
    const sessionRoot = path.join(
      this.dataDir,
      'harness-sessions',
      execution.runId,
      execution.nodeId,
      sessionId,
    );
    const agentDir = path.join(sessionRoot, 'agent');
    const controlDir = path.join(sessionRoot, 'control');

    try {
      mkdirSync(execution.nodeDir, { recursive: true });
      mkdirSync(execution.projectSharedDir, { recursive: true });
      for (const upstream of execution.upstream) {
        mkdirSync(upstream.dir, { recursive: true });
      }

      mkdirSync(agentDir, { recursive: true, mode: 0o700 });
      mkdirSync(controlDir, { recursive: true });
      chmodSync(agentDir, 0o700);

      this.writeSecret(agentDir, 'settings.json', config.settings);
      if (config.models) this.writeSecret(agentDir, 'models.json', config.models);
      if (config.auth !== undefined) this.writeSecret(agentDir, 'auth.json', config.auth);

      const brief = buildSessionBrief({
        runId: execution.runId,
        projectId: execution.projectId,
        nodeId: execution.nodeId,
        nodeName: execution.nodeName,
        round: execution.round,
        attempt: execution.attempt,
        model,
        provider,
        roleCard: execution.roleCard,
        upstream: execution.upstream,
        outputs: execution.outputs,
        artifactSpecs: execution.artifactSpecs,
        returnPackage: execution.returnPackage ?? null,
        decision: execution.decision
          ? {
              resultFile: `${HARNESS_WORK_DIR}/${execution.decision.resultFile}`,
              resultSchema: execution.decision.resultSchema,
              passBranch: execution.decision.branchMap.pass,
              failBranch: execution.decision.branchMap.fail,
            }
          : null,
        task: execution.prompt,
      });
      writeFileSync(
        path.join(controlDir, 'execution.json'),
        JSON.stringify(
          {
            brief,
            prompt: renderSessionBriefPrompt(brief),
            model,
            cwd: '/work',
            timeoutMs: execution.timeoutMs ?? this.promptTimeoutMs,
          },
          null,
          2,
        ),
        { encoding: 'utf8', mode: 0o600 },
      );

      const mask = this.ensureMask();
      return {
        sessionId,
        sessionRoot,
        agentDir,
        controlDir,
        provider,
        model,
        spec: this.containerSpec(execution, { agentDir, controlDir, mask }),
      };
    } catch (error) {
      rmSync(sessionRoot, { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * Mask only project config that actually exists. Mounting an empty file over
   * a missing target makes Docker create a zero-byte file in the node
   * directory, which would otherwise pollute the agent's workspace.
   */
  private projectConfigMasks(
    nodeDir: string,
    mask: { emptyDir: string; emptyFile: string },
  ): ContainerMount[] {
    const masks: ContainerMount[] = [];

    try {
      const piStat = statSync(path.join(nodeDir, '.pi'));
      masks.push({
        source: this.hostPath(piStat.isDirectory() ? mask.emptyDir : mask.emptyFile),
        target: `${HARNESS_WORK_DIR}/.pi`,
        readOnly: true,
      });
    } catch {
      // No project .pi/ in this node directory.
    }

    for (const target of MASKED_CONTEXT_FILES) {
      const file = path.join(nodeDir, path.posix.basename(target));
      try {
        if (!statSync(file).isFile()) continue;
      } catch {
        continue;
      }
      masks.push({
        source: this.hostPath(mask.emptyFile),
        target,
        readOnly: true,
      });
    }

    return masks;
  }

  private containerSpec(
    execution: AgentExecution,
    paths: {
      agentDir: string;
      controlDir: string;
      mask: { emptyDir: string; emptyFile: string };
    },
  ): ContainerSpec {
    const projectConfigMasks = this.projectConfigMasks(execution.nodeDir, paths.mask);

    return {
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
        PI_CODING_AGENT_DIR: HARNESS_AGENT_DIR,
        PI_ACP_PI_COMMAND: DEFAULT_PI_COMMAND,
        PI_SKIP_VERSION_CHECK: '1',
        COWOKER_SESSION_DIR: HARNESS_CONTROL_DIR,
        COWOKER_RUN_ID: execution.runId,
        COWOKER_NODE_ID: execution.nodeId,
        HOME: '/tmp',
      },
      mounts: [
        { source: this.hostPath(execution.nodeDir), target: HARNESS_WORK_DIR },
        ...projectConfigMasks,
        { source: this.hostPath(paths.agentDir), target: HARNESS_AGENT_DIR },
        { source: this.hostPath(paths.controlDir), target: HARNESS_CONTROL_DIR },
        {
          source: this.hostPath(execution.projectSharedDir),
          target: HARNESS_SHARED_DIR,
          readOnly: true,
        },
        ...execution.upstream.map((item) => ({
          source: this.hostPath(item.dir),
          target: `${HARNESS_UPSTREAM_ROOT}/${item.nodeId}`,
          readOnly: true,
        })),
      ],
      workingDir: HARNESS_WORK_DIR,
    };
  }

  private writeSecret(directory: string, name: string, value: unknown): void {
    const content = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    writeFileSync(path.join(directory, name), `${content}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    chmodSync(path.join(directory, name), 0o600);
  }

  private ensureMask(): { emptyDir: string; emptyFile: string } {
    const emptyDir = path.join(this.dataDir, 'harness', 'mask', 'empty-dir');
    const emptyFile = path.join(this.dataDir, 'harness', 'mask', 'empty-file');
    mkdirSync(emptyDir, { recursive: true });
    if (!existsSync(emptyFile)) writeFileSync(emptyFile, '');
    return { emptyDir, emptyFile };
  }

  private readResult(controlDir: string): HarnessSessionResult | null {
    const file = path.join(controlDir, 'result.json');
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      return parsed && typeof parsed === 'object' ? (parsed as HarnessSessionResult) : null;
    } catch {
      return null;
    }
  }

  private usageFrom(
    result: HarnessSessionResult | null,
    prepared: PreparedSession,
  ): AgentUsage {
    const transcript = path.join(prepared.controlDir, 'transcript.jsonl');
    const transcriptPath = existsSync(transcript)
      ? path.relative(this.dataDir, transcript)
      : null;

    return {
      sessionId: result?.sessionId ?? prepared.sessionId,
      provider: prepared.provider,
      model: result?.model ?? prepared.model,
      tokensUsed: finiteNumber(result?.usage?.tokensUsed),
      contextSize: finiteNumber(result?.usage?.contextSize),
      costUsd:
        result?.usage?.costUsd === null
          ? null
          : finiteNumber(result?.usage?.costUsd),
      toolCalls: finiteNumber(result?.toolCalls),
      durationMs: finiteNumber(result?.durationMs),
      transcriptPath,
    };
  }

  private resultError(result: HarnessSessionResult, exitCode: number): string {
    const message = result.error?.trim();
    if (message) return message;
    return `harness 会话失败（退出码 ${exitCode}），result.json 未给出原因。`;
  }

  private async exitError(
    id: string,
    exitCode: number,
    detail?: string,
  ): Promise<string> {
    const logs = await this.runner.logs(id, { tail: 40 }).catch(() => '');
    return harnessExitError(exitCode, logs, detail);
  }

  private removeAgentConfig(prepared: PreparedSession): void {
    try {
      rmSync(prepared.agentDir, { recursive: true, force: true });
    } catch (error) {
      console.error('[runtime] 清理会话配置失败:', errorMessage(error));
    }
  }

  /**
   * Docker resolves bind sources on the host, not inside the API container.
   * When the API sees its data volume at a different path than the daemon
   * does, translate the data root to the volume mountpoint.
   */
  private hostPath(containerPath: string): string {
    if (this.dataDir === this.hostDataDir) return containerPath;
    const dataDir = this.dataDir.replace(/\\/g, '/');
    const hostDataDir = this.hostDataDir.replace(/\\/g, '/');
    const relative = path.posix.relative(dataDir, containerPath.replace(/\\/g, '/'));
    if (!relative || relative.startsWith('..') || path.posix.isAbsolute(relative)) {
      throw new Error(`挂载目录不在 DATA_DIR 内：${containerPath}`);
    }
    return path.posix.join(hostDataDir, relative);
  }

  /**
   * Graceful cancel: Docker sends SIGTERM, the harness sends ACP
   * `session/cancel`, and the daemon kills the container after five seconds.
   */
  async cancel({ runId, nodeId }: AgentCancelSelector): Promise<void> {
    this.cancellations.request({ runId, nodeId });

    const targets = [...this.active.entries()].filter(
      ([, entry]) => entry.runId === runId && (!nodeId || entry.nodeId === nodeId),
    );

    await Promise.all(
      targets.map(async ([id, entry]) => {
        this.cancelRequested.add(id);
        await recordAuditSafely(
          this.audit,
          'agent.cancel.requested',
          `${runId}/${entry.nodeId}`,
          { containerId: id, graceSeconds: CANCEL_GRACE_SECONDS },
          'agent runtime',
        );
        try {
          await this.runner.stop(id, { graceSeconds: CANCEL_GRACE_SECONDS });
        } catch (error) {
          await recordAuditSafely(
            this.audit,
            'agent.cancel.stopFailed',
            `${runId}/${entry.nodeId}`,
            { containerId: id, error: errorMessage(error) },
            'agent runtime',
          );
        }
      }),
    );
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

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function formatSeconds(ms: number): string {
  const seconds = ms / 1000;
  return Number.isInteger(seconds) ? String(seconds) : String(Number(seconds.toFixed(2)));
}

/** Waits up to `ms` for a runtime outcome; null when it is still running. */
function settleWithin(
  outcome: Promise<AgentRunOutcome>,
  ms: number,
): Promise<AgentRunOutcome | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([outcome, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function isAuthFailure(message: string | undefined): boolean {
  return /401|403|unauthor|forbidden|invalid api key|api key|authentication|credential|凭据|认证/i.test(
    message ?? '',
  );
}

function harnessExitError(exitCode: number, logs: string, detail?: string): string {
  const tail = logs
    .trim()
    .split('\n')
    .slice(-20)
    .join('\n');
  const reason = detail?.trim();
  return [
    `harness 退出码 ${exitCode}`,
    reason && !tail.includes(reason) ? reason : '',
    tail,
  ]
    .filter(Boolean)
    .join('：');
}

export type AgentRuntimeMode = 'fake' | 'container';

/**
 * The container runtime is the default. Fake is an explicit opt-in for tests
 * and the local demo, never a silent fallback and never available in
 * production.
 */
export function resolveAgentRuntimeMode(env: NodeJS.ProcessEnv = process.env): AgentRuntimeMode {
  const raw = (env.AGENT_RUNTIME ?? '').trim().toLowerCase();
  if (!raw) return 'container';
  if (raw === 'fake') {
    if ((env.NODE_ENV ?? '').trim().toLowerCase() === 'production') {
      throw new Error(
        'AGENT_RUNTIME=fake 只能用于非生产环境。生产部署请使用 container 运行时并构建 harness 镜像。',
      );
    }
    return 'fake';
  }
  if (raw === 'container') return 'container';
  throw new Error(`未知 AGENT_RUNTIME：${raw}（可选值：fake、container）`);
}

export interface CreateAgentRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  runner: ContainerRunner;
  audit?: AuditSink;
  credentials?: CredentialResolver;
}

export function createAgentRuntime({
  env = process.env,
  runner,
  audit,
  credentials,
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
    credentials,
    stopGraceSeconds: positiveInt(env.HARNESS_STOP_GRACE_SECONDS, 10),
    dataDir: DATA_DIR,
    hostDataDir: hostDataDir || DATA_DIR,
    promptTimeoutMs: positiveInt(env.HARNESS_PROMPT_TIMEOUT_MS, 30 * 60 * 1000),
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
