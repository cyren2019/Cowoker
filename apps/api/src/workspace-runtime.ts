import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { recordAuditSafely, type AuditSink } from './audit-sink';
import {
  COWOKER_LABELS,
  stopFailureAction,
  type ContainerInfo,
  type ContainerMount,
  type ContainerRunner,
  type ContainerSpec,
} from './container-runner';
import { errorMessage } from './errors';
import { DATA_DIR } from './paths';

export const WORKSPACE_CONTAINER_KIND = 'workspace';
export const DEFAULT_WORKSPACE_IMAGE = 'codercom/code-server:4.149.1';
export const WORKSPACE_CONTAINER_PORT = 8080;
/** Why a workspace container was stopped; written to audit records. */
export type WorkspaceStopReason =
  | 'submitted'
  | 'returned'
  | 'taken-over'
  | 'reassigned'
  | 'idle'
  | 'node-not-running'
  | 'run-cancelled'
  | 'node-archived'
  | 'closed'
  | 'shutdown';

/** Mount points inside the code-server container. */
export const WORKSPACE_PROJECT_DIR = '/home/coder/project';
export const WORKSPACE_UPSTREAM_ROOT = '/home/coder/upstream';
export const WORKSPACE_SHARED_DIR = '/home/coder/shared';

export interface WorkspaceUpstream {
  nodeId: string;
  dir: string;
}

export interface WorkspaceSpec {
  runId: string;
  projectId: string;
  nodeId: string;
  /** Host path of the node private directory. */
  nodeDir: string;
  /** Host paths of ancestor node directories, mounted read-only. */
  upstream: WorkspaceUpstream[];
  /** Host path of the project shared directory, mounted writable. */
  sharedDir: string;
}

export interface WorkspaceHandle {
  id: string;
  /** Docker container name; nginx resolves it through Docker DNS. */
  container: string;
  reused: boolean;
}

export interface WorkspaceContainerInfo {
  id: string;
  name: string;
  projectId: string;
  nodeId: string;
  lastAccessAt: number;
}

export interface ReapResult {
  stopped: Array<{ projectId: string; nodeId: string; reason: WorkspaceStopReason }>;
  failed: Array<{ id: string; error: string }>;
}

/**
 * Node workspace lifecycle (ADR-0006). One code-server container per human
 * node, started when the assignee opens the workspace and stopped on submit,
 * idle timeout, or when the node is no longer running.
 */
export interface WorkspaceContainers {
  open(spec: WorkspaceSpec): Promise<WorkspaceHandle>;
  /** Marks a workspace as active; returns the container name or null. */
  touch(projectId: string, nodeId: string): Promise<string | null>;
  stop(projectId: string, nodeId: string, reason: WorkspaceStopReason): Promise<boolean>;
  stopAllForProject(projectId: string, reason: WorkspaceStopReason): Promise<number>;
  /** Stops idle containers and containers whose node is no longer running. */
  reap(
    now?: number,
    stillRunning?: (projectId: string, nodeId: string) => boolean,
  ): Promise<ReapResult>;
  /** Re-adopts already running containers after an API restart. */
  recover(): Promise<void>;
  shutdown(): Promise<void>;
  list(): WorkspaceContainerInfo[];
}

export class WorkspaceCapacityError extends Error {}

interface ActiveWorkspace {
  id: string;
  name: string;
  lastAccessAt: number;
}

export interface WorkspaceContainersOptions {
  runner: ContainerRunner;
  audit?: AuditSink;
  image?: string;
  /** Docker network shared with nginx and the API. */
  network?: string;
  limit?: number;
  idleTimeoutMs?: number;
  dataDir?: string;
  /** The same directory as seen by the Docker daemon. */
  hostDataDir?: string;
  clock?: () => number;
  /** Waits until code-server accepts HTTP; called after start and on reuse. */
  ready?: (container: string) => Promise<void>;
  logger?: Pick<Console, 'warn' | 'error'>;
}

/** Serializes capacity checks and starts so the global limit cannot be raced past. */
const GLOBAL_LOCK = '__workspace_global__';

function workspaceKey(projectId: string, nodeId: string): string {
  return `${projectId}\u0000${nodeId}`;
}

export function workspaceContainerName(projectId: string, nodeId: string): string {
  const digest = createHash('sha256').update(`${projectId}/${nodeId}`).digest('hex');
  return `cowoker-ws-${digest.slice(0, 16)}`;
}

function workspaceLabels(projectId: string, nodeId: string): Record<string, string> {
  return {
    [COWOKER_LABELS.managed]: 'true',
    [COWOKER_LABELS.kind]: WORKSPACE_CONTAINER_KIND,
    [COWOKER_LABELS.project]: projectId,
    [COWOKER_LABELS.node]: nodeId,
  };
}

function containerLabels(container: ContainerInfo): {
  projectId: string;
  nodeId: string;
} | null {
  const projectId = container.labels[COWOKER_LABELS.project];
  const nodeId = container.labels[COWOKER_LABELS.node];
  return projectId && nodeId ? { projectId, nodeId } : null;
}

export class DockerWorkspaceContainers implements WorkspaceContainers {
  private readonly runner: ContainerRunner;
  private readonly audit?: AuditSink;
  private readonly image: string;
  private readonly network?: string;
  private readonly limit: number;
  private readonly idleTimeoutMs: number;
  private readonly dataDir: string;
  private readonly hostDataDir: string;
  private readonly clock: () => number;
  private readonly ready?: (container: string) => Promise<void>;
  private readonly logger: Pick<Console, 'warn' | 'error'>;
  private readonly active = new Map<string, ActiveWorkspace>();
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(options: WorkspaceContainersOptions) {
    this.runner = options.runner;
    this.audit = options.audit;
    this.image = options.image ?? DEFAULT_WORKSPACE_IMAGE;
    this.network = options.network;
    this.limit = options.limit ?? 8;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 10 * 60 * 1000;
    this.dataDir = options.dataDir ?? DATA_DIR;
    this.hostDataDir = options.hostDataDir ?? this.dataDir;
    this.clock = options.clock ?? Date.now;
    this.ready = options.ready;
    this.logger = options.logger ?? console;
  }

  private async withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(work);
    this.locks.set(key, current);
    try {
      return await current;
    } finally {
      if (this.locks.get(key) === current) this.locks.delete(key);
    }
  }

  /**
   * The container starts before code-server is listening; waiting here keeps
   * the first iframe request from racing a 502 through nginx.
   */
  private async waitReady(container: string): Promise<void> {
    if (!this.ready) return;
    try {
      await this.ready(container);
    } catch (error) {
      throw new Error(`工作区启动失败：${errorMessage(error)}`);
    }
  }

  private async runningContainers(): Promise<ContainerInfo[]> {
    const containers = await this.runner.list(
      {
        [COWOKER_LABELS.managed]: 'true',
        [COWOKER_LABELS.kind]: WORKSPACE_CONTAINER_KIND,
      },
      { all: false },
    );
    return containers.filter((container) => container.running);
  }

  private remember(
    projectId: string,
    nodeId: string,
    container: { id: string; name: string },
  ): ActiveWorkspace {
    const entry: ActiveWorkspace = {
      id: container.id,
      name: container.name,
      lastAccessAt: this.clock(),
    };
    this.active.set(workspaceKey(projectId, nodeId), entry);
    return entry;
  }

  /**
   * Finds a workspace container by labels, removing a stopped stale one.
   * `refresh` bypasses the cache so open can recover a container that died
   * between reaper ticks; auth requests keep using the cache.
   */
  private async find(
    projectId: string,
    nodeId: string,
    refresh = false,
  ): Promise<ActiveWorkspace | null> {
    const key = workspaceKey(projectId, nodeId);
    const cached = this.active.get(key);
    if (cached && !refresh) return cached;

    const containers = await this.runner.list(workspaceLabels(projectId, nodeId), {
      all: true,
    });
    const running = containers.find((container) => container.running);
    if (running) return this.remember(projectId, nodeId, running);

    this.active.delete(key);
    for (const container of containers) {
      await this.runner.remove(container.id).catch((error) => {
        this.logger.warn(
          `[workspace] 清理已停止容器 ${container.id} 失败：${errorMessage(error)}`,
        );
      });
    }
    return null;
  }

  async open(spec: WorkspaceSpec): Promise<WorkspaceHandle> {
    return this.withLock(workspaceKey(spec.projectId, spec.nodeId), async () => {
      const existing = await this.find(spec.projectId, spec.nodeId, true);
      if (existing) {
        await this.waitReady(existing.name);
        existing.lastAccessAt = this.clock();
        return { id: existing.id, container: existing.name, reused: true };
      }

      mkdirSync(spec.nodeDir, { recursive: true });
      mkdirSync(spec.sharedDir, { recursive: true });
      for (const upstream of spec.upstream) mkdirSync(upstream.dir, { recursive: true });

      const name = workspaceContainerName(spec.projectId, spec.nodeId);
      // Only the capacity check and the click that makes the container count
      // are global; waiting for code-server must not block other nodes.
      const started = await this.withLock(GLOBAL_LOCK, async () => {
        const running = await this.runningContainers();
        if (running.length >= this.limit) {
          throw new WorkspaceCapacityError(
            `工作区容器已达全局上限（${this.limit} 个），请稍后再试`,
          );
        }
        return this.runner.start(this.containerSpec(spec, name));
      });

      try {
        await this.waitReady(name);
      } catch (error) {
        await this.runner.stop(started.id, { graceSeconds: 2 }).catch(() => {});
        await this.runner.remove(started.id).catch(() => {});
        await recordAuditSafely(
          this.audit,
          'workspace.container.startFailed',
          `${spec.projectId}/${spec.nodeId}`,
          {
            containerId: started.id,
            container: name,
            runId: spec.runId,
            error: errorMessage(error),
          },
          'workspace',
        );
        throw error;
      }

      const entry = this.remember(spec.projectId, spec.nodeId, {
        id: started.id,
        name,
      });
      await recordAuditSafely(
        this.audit,
        'workspace.container.start',
        `${spec.projectId}/${spec.nodeId}`,
        { containerId: started.id, container: name, runId: spec.runId },
        'workspace',
      );
      return { id: entry.id, container: entry.name, reused: false };
    });
  }

  async touch(projectId: string, nodeId: string): Promise<string | null> {
    const entry = await this.find(projectId, nodeId);
    if (!entry) return null;
    entry.lastAccessAt = this.clock();
    return entry.name;
  }

  async stop(
    projectId: string,
    nodeId: string,
    reason: WorkspaceStopReason,
  ): Promise<boolean> {
    const containers = await this.runner.list(workspaceLabels(projectId, nodeId), {
      all: true,
    });
    this.active.delete(workspaceKey(projectId, nodeId));
    if (!containers.length) return false;

    for (const container of containers) {
      await this.stopOne(container, reason, projectId);
    }
    return true;
  }

  async stopAllForProject(projectId: string, reason: WorkspaceStopReason): Promise<number> {
    const containers = await this.runner.list(
      {
        [COWOKER_LABELS.managed]: 'true',
        [COWOKER_LABELS.kind]: WORKSPACE_CONTAINER_KIND,
        [COWOKER_LABELS.project]: projectId,
      },
      { all: true },
    );
    for (const container of containers) {
      const labels = containerLabels(container);
      if (labels) this.active.delete(workspaceKey(labels.projectId, labels.nodeId));
    }
    for (const container of containers) {
      await this.stopOne(container, reason, projectId);
    }
    return containers.length;
  }

  private async stopOne(
    container: ContainerInfo,
    reason: WorkspaceStopReason,
    projectId: string,
  ): Promise<void> {
    const labels = containerLabels(container);
    const detail = {
      projectId,
      nodeId: labels?.nodeId ?? null,
      reason,
    };

    try {
      await this.runner.stop(container.id, { graceSeconds: 5 });
    } catch (error) {
      await recordAuditSafely(
        this.audit,
        stopFailureAction(error),
        container.id,
        { ...detail, error: errorMessage(error) },
        'workspace',
      );
    }
    try {
      await this.runner.remove(container.id);
      await recordAuditSafely(
        this.audit,
        'workspace.container.stop',
        container.id,
        detail,
        'workspace',
      );
    } catch (error) {
      await recordAuditSafely(
        this.audit,
        'workspace.container.removeFailed',
        container.id,
        { ...detail, error: errorMessage(error) },
        'workspace',
      );
    }
  }

  async reap(
    now = this.clock(),
    stillRunning?: (projectId: string, nodeId: string) => boolean,
  ): Promise<ReapResult> {
    const result: ReapResult = { stopped: [], failed: [] };
    try {
      const running = await this.runningContainers();
      for (const container of running) {
        const labels = containerLabels(container);
        if (!labels) continue;
        if (!this.active.has(workspaceKey(labels.projectId, labels.nodeId))) {
          this.remember(labels.projectId, labels.nodeId, container);
        }
      }
    } catch (error) {
      this.logger.warn(`[workspace] 无法列出工作区容器：${errorMessage(error)}`);
    }

    for (const [key, entry] of [...this.active.entries()]) {
      const [projectId, nodeId] = key.split('\u0000');
      const activeNode = stillRunning ? stillRunning(projectId, nodeId) : true;
      const idle = now - entry.lastAccessAt >= this.idleTimeoutMs;
      if (activeNode && !idle) continue;

      const reason: WorkspaceStopReason = activeNode ? 'idle' : 'node-not-running';
      try {
        const stopped = await this.stop(projectId, nodeId, reason);
        if (stopped) result.stopped.push({ projectId, nodeId, reason });
      } catch (error) {
        const message = errorMessage(error);
        result.failed.push({ id: entry.id, error: message });
        await recordAuditSafely(
          this.audit,
          'workspace.reap.failed',
          `${projectId}/${nodeId}`,
          { reason, error: message },
          'workspace',
        );
      }
    }
    return result;
  }

  async recover(): Promise<void> {
    const running = await this.runningContainers();
    for (const container of running) {
      const labels = containerLabels(container);
      if (!labels) continue;
      this.remember(labels.projectId, labels.nodeId, container);
    }
  }

  async shutdown(): Promise<void> {
    const containers = await this.runner
      .list(
        {
          [COWOKER_LABELS.managed]: 'true',
          [COWOKER_LABELS.kind]: WORKSPACE_CONTAINER_KIND,
        },
        { all: true },
      )
      .catch((error) => {
        this.logger.warn(`[workspace] 关闭时无法列出容器：${errorMessage(error)}`);
        return [];
      });
    for (const container of containers) {
      const labels = containerLabels(container);
      await this.stopOne(container, 'shutdown', labels?.projectId ?? 'unknown');
    }
    this.active.clear();
  }

  list(): WorkspaceContainerInfo[] {
    return [...this.active.entries()].map(([key, entry]) => {
      const [projectId, nodeId] = key.split('\u0000');
      return {
        id: entry.id,
        name: entry.name,
        projectId,
        nodeId,
        lastAccessAt: entry.lastAccessAt,
      };
    });
  }

  /** An empty directory used to mask `.cowoker/` inside read-only ancestors. */
  private ensureMaskDir(): string {
    const directory = path.join(this.dataDir, 'workspace', 'mask', 'empty-dir');
    mkdirSync(directory, { recursive: true });
    return directory;
  }

  private containerSpec(spec: WorkspaceSpec, name: string): ContainerSpec {
    const mounts: ContainerMount[] = [
      { source: this.hostPath(spec.nodeDir), target: WORKSPACE_PROJECT_DIR },
      { source: this.hostPath(spec.sharedDir), target: WORKSPACE_SHARED_DIR },
    ];

    const rounds = path.join(spec.nodeDir, '.rounds');
    if (existsSync(rounds)) {
      // Round snapshots are read-only in the workspace.
      mounts.push({
        source: this.hostPath(rounds),
        target: `${WORKSPACE_PROJECT_DIR}/.rounds`,
        readOnly: true,
      });
    }

    const emptyDir = this.ensureMaskDir();
    for (const upstream of spec.upstream) {
      mounts.push({
        source: this.hostPath(upstream.dir),
        target: `${WORKSPACE_UPSTREAM_ROOT}/${upstream.nodeId}`,
        readOnly: true,
      });
      if (existsSync(path.join(upstream.dir, '.cowoker'))) {
        // Platform metadata in an ancestor directory is not an input.
        mounts.push({
          source: this.hostPath(emptyDir),
          target: `${WORKSPACE_UPSTREAM_ROOT}/${upstream.nodeId}/.cowoker`,
          readOnly: true,
        });
      }
    }

    return {
      image: this.image,
      name,
      user: '0',
      ...(this.network ? { networkMode: this.network } : {}),
      command: [
        '--bind-addr',
        `0.0.0.0:${WORKSPACE_CONTAINER_PORT}`,
        '--auth',
        'none',
        '--disable-telemetry',
        '--disable-update-check',
        '--disable-workspace-trust',
        '--ignore-last-opened',
        WORKSPACE_PROJECT_DIR,
      ],
      env: { HOME: '/home/coder' },
      labels: {
        ...workspaceLabels(spec.projectId, spec.nodeId),
        [COWOKER_LABELS.run]: spec.runId,
      },
      mounts,
      workingDir: WORKSPACE_PROJECT_DIR,
    };
  }

  /**
   * Docker resolves bind sources on the host, not inside the API container.
   * Translate the data root when the API sees a different path than the daemon.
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
}

export interface CreateWorkspaceContainersOptions {
  env?: NodeJS.ProcessEnv;
  runner: ContainerRunner;
  audit?: AuditSink;
}

export function createWorkspaceContainers({
  env = process.env,
  runner,
  audit,
}: CreateWorkspaceContainersOptions): WorkspaceContainers {
  const network = env.WORKSPACE_DOCKER_NETWORK?.trim() || undefined;
  if (env.NODE_ENV?.trim() === 'production' && !network) {
    throw new Error(
      'production 需要设置 WORKSPACE_DOCKER_NETWORK：nginx 按容器名经 Docker DNS ' +
        '反代工作区，未设置时工作区容器无法被访问。',
    );
  }

  const hostDataDir = env.DATA_HOST_DIR?.trim() || DATA_DIR;
  const startTimeoutMs = positiveInt(env.WORKSPACE_START_TIMEOUT_MS, 15_000);
  return new DockerWorkspaceContainers({
    runner,
    audit,
    image: env.WORKSPACE_IMAGE?.trim() || DEFAULT_WORKSPACE_IMAGE,
    network,
    limit: positiveInt(env.WORKSPACE_LIMIT, 8),
    idleTimeoutMs: positiveInt(env.WORKSPACE_IDLE_TIMEOUT_MS, 10 * 60 * 1000),
    // Without a shared Docker network the API cannot resolve the container;
    // local host-mode development has no nginx proxy either.
    ready: network
      ? (container) => waitForWorkspace(container, WORKSPACE_CONTAINER_PORT, startTimeoutMs)
      : undefined,
    dataDir: DATA_DIR,
    hostDataDir,
  });
}

/** Polls code-server until it answers; any HTTP response means it is listening. */
export function waitForWorkspace(
  container: string,
  port = WORKSPACE_CONTAINER_PORT,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    let settled = false;

    const attempt = (): void => {
      if (settled) return;
      const request = http.get(
        { host: container, port, path: '/', timeout: 1_000 },
        (response) => {
          if (settled) return;
          settled = true;
          response.resume();
          resolve();
        },
      );
      request.on('timeout', () => {
        request.destroy(new Error('连接超时'));
      });
      request.on('error', (error) => {
        if (settled) return;
        if (Date.now() >= deadline) {
          settled = true;
          reject(
            new Error(
              `容器 ${container}:${port} 在 ${timeoutMs}ms 内未就绪：${errorMessage(error)}`,
            ),
          );
          return;
        }
        setTimeout(attempt, 250);
      });
    };

    attempt();
  });
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}