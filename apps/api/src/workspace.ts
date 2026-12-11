import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Module,
  NotFoundException,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import type { Response } from 'express';
import { AuditService } from './audit';
import { recordAuditSafely } from './audit-sink';
import type { Account } from './auth';
import { PG_POOL } from './db';
import { errorMessage } from './errors';
import { nodeDirectory, projectSharedDirectory } from './paths';
import { ProjectService, ProjectsModule, type Graph } from './projects';
import { RuntimeModule } from './runtime.module';
import { WORKSPACE_CONTAINERS } from './runtime.tokens';
import { SharedDirectoryService, SharedModule } from './shared';
import type { RunState } from './engine';
import type {
  WorkspaceContainers,
  WorkspaceUpstream,
} from './workspace-runtime';
import { WorkspaceCapacityError } from './workspace-runtime';

const MAX_FILE_BYTES = 1024 * 1024;
/** Platform metadata directories never accept user writes (§9.1). */
const PLATFORM_DIRECTORIES = new Set(['.rounds', '.cowoker', '.pi']);
/** Project ids are UUIDs and node ids are `[A-Za-z0-9_-]`; both fit this shape. */
const WORKSPACE_ID = /^[A-Za-z0-9_-]{1,64}$/;

interface FileEntry {
  path: string;
  size: number;
}

interface NodeRecord {
  dir: string;
  type: string;
}

interface RunRecord {
  id: string;
  status: string;
  state: RunState;
  pipeline: Graph;
}

type ProjectRole = 'admin' | 'owner' | 'member';

interface NodeContext {
  project: any;
  node: NodeRecord;
  nodeId: string;
  role: ProjectRole;
  assigneeId: string | null;
  run: RunRecord | null;
  graph: Graph;
  nodeState: RunState['nodes'][string] | null;
}

function workspaceUrl(projectId: string, nodeId: string): string {
  return `/workspace/${encodeURIComponent(projectId)}/${encodeURIComponent(nodeId)}/`;
}

@Injectable()
export class WorkspaceService {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly projects: ProjectService,
    private readonly audit: AuditService,
    @Optional()
    @Inject(WORKSPACE_CONTAINERS)
    private readonly containers?: WorkspaceContainers,
    @Optional()
    private readonly shared?: SharedDirectoryService,
  ) {}

  private async context(
    account: Account,
    projectId: string,
    nodeId: string,
  ): Promise<NodeContext> {
    if (!WORKSPACE_ID.test(projectId) || !WORKSPACE_ID.test(nodeId)) {
      throw new BadRequestException('项目或节点标识非法');
    }
    const project = await this.projects.access(account, projectId);

    // An archived node is read-only history (§9.1): the normal node file API
    // must not resolve it, even for an admin. Admins use the archive API.
    const archived = await this.pool.query(
      'select 1 from archived_nodes where project_id = $1 and node_id = $2',
      [projectId, nodeId],
    );
    if (archived.rows[0]) throw new NotFoundException('节点不存在');

    let role: ProjectRole = 'admin';
    if (!account.isAdmin) {
      role = (await this.projects.role(account, projectId)) ?? 'member';
    }

    const { rows: runRows } = await this.pool.query(
      `select id, status, state, pipeline from runs
        where project_id = $1
        order by created_at desc limit 1`,
      [projectId],
    );
    const run = (runRows[0] as RunRecord | undefined) ?? null;
    const graph: Graph = run?.pipeline ?? project.draft_graph ?? { nodes: [] };
    const graphNode = graph.nodes?.find((item) => item.id === nodeId);

    const { rows: nodeRows } = await this.pool.query(
      'select dir, type from project_nodes where project_id = $1 and node_id = $2',
      [projectId, nodeId],
    );
    const activeRun = run?.status === 'running' || run?.status === 'paused'
      || run?.status === 'awaiting_decision';
    // Editing the draft mid-run replaces project_nodes. While a run is active,
    // fall back to that run's snapshot so its nodes keep a resolvable
    // directory (§4.1: mid-run draft edits only affect the next run).
    const baseNode = (nodeRows[0] as NodeRecord | undefined)
      ?? (activeRun && graphNode
        ? { dir: nodeDirectory(projectId, nodeId), type: graphNode.type }
        : undefined);
    if (!baseNode) throw new NotFoundException('节点不存在');

    const nodeState = run?.state?.nodes?.[nodeId] ?? null;
    // §5.7: a takeover replaces the type and assignee for this run only, so the
    // state node wins over both the draft row and the immutable graph snapshot.
    const node: NodeRecord = {
      dir: baseNode.dir,
      type: nodeState?.type ?? graphNode?.type ?? baseNode.type,
    };
    const assigneeId =
      nodeState?.assignee ??
      (typeof graphNode?.assigneeId === 'string' && graphNode.assigneeId
        ? graphNode.assigneeId
        : null);

    return {
      project,
      node,
      nodeId,
      role,
      assigneeId,
      run,
      graph,
      nodeState,
    };
  }

  private canRead(context: NodeContext, account: Account): boolean {
    if (context.role === 'admin' || context.role === 'owner') return true;
    if (context.assigneeId === account.id) return true;
    // Members can read the ancestors of a node they are assigned to (§2.2).
    return isAncestorOfAssigned(context.graph, context.nodeId, account.id);
  }

  private requireRead(context: NodeContext, account: Account): void {
    if (!this.canRead(context, account)) {
      throw new ForbiddenException('无权查看该节点目录');
    }
  }

  private requireRunning(context: NodeContext): void {
    if (context.project.status !== 'active') {
      throw new ForbiddenException('项目已归档，工作区不可打开');
    }
    if (context.node.type !== 'human') {
      throw new BadRequestException('只有人工节点有工作区');
    }
    if (!context.run || (context.run.status !== 'running' && context.run.status !== 'paused')) {
      throw new ConflictException('该节点没有进行中的运行');
    }
    if (context.nodeState?.status !== 'running') {
      throw new ConflictException('节点未处于 running，不能打开工作区');
    }
  }

  private safePath(root: string, relativePath: unknown): string {
    if (typeof relativePath !== 'string' || !relativePath.trim()) {
      throw new BadRequestException('文件路径不能为空');
    }
    const rootResolved = path.resolve(root);
    const destination = path.resolve(rootResolved, relativePath);
    const relative = path.relative(rootResolved, destination);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new BadRequestException('文件路径越界');
    }
    return destination;
  }

  async list(account: Account, projectId: string, nodeId: string): Promise<{ files: FileEntry[] }> {
    const context = await this.context(account, projectId, nodeId);
    this.requireRead(context, account);
    const root = context.node.dir;
    const files: FileEntry[] = [];

    const walk = (directory: string, depth: number): void => {
      if (depth > 4) return;
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (entry.isFile()) {
          files.push({
            path: path.relative(root, full).split(path.sep).join('/'),
            size: statSync(full).size,
          });
        }
      }
    };

    try {
      walk(root, 0);
    } catch (error: any) {
      if (error?.code === 'ENOENT') return { files: [] };
      throw error;
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    return { files };
  }

  async read(
    account: Account,
    projectId: string,
    nodeId: string,
    relativePath: string,
  ): Promise<{ path: string; content: string }> {
    const context = await this.context(account, projectId, nodeId);
    this.requireRead(context, account);
    const file = this.safePath(context.node.dir, relativePath);
    let stat;
    try {
      stat = statSync(file);
    } catch (error: any) {
      if (error?.code === 'ENOENT') throw new NotFoundException('文件不存在');
      throw error;
    }
    if (!stat.isFile()) throw new BadRequestException('不是文件');
    if (stat.size > MAX_FILE_BYTES) throw new BadRequestException('文件过大');
    return { path: relativePath, content: readFileSync(file, 'utf8') };
  }

  async write(
    account: Account,
    projectId: string,
    nodeId: string,
    relativePath: string,
    content: unknown,
  ): Promise<{ ok: true }> {
    if (typeof content !== 'string') throw new BadRequestException('文件内容必须是文本');
    if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) {
      throw new BadRequestException('文件过大');
    }
    // Both `/` and `\` are path separators on the API host; reject platform
    // metadata anywhere in the path, not just at its root.
    const segment = String(relativePath)
      .split(/[\\/]+/)
      .find((part) => PLATFORM_DIRECTORIES.has(part.toLowerCase()));
    if (segment) {
      throw new BadRequestException(`不能写入平台目录：${segment}`);
    }
    const context = await this.context(account, projectId, nodeId);
    if (context.node.type !== 'human') {
      throw new ForbiddenException('智能体节点目录只读，产物由智能体写入');
    }
    // Writes follow the workspace lifecycle: once the node leaves `running`
    // (e.g. after submit) the directory is closed, so the artifact checks at
    // completion cannot be bypassed afterwards.
    this.requireRunning(context);
    if (context.assigneeId !== account.id) {
      throw new ForbiddenException('只有该节点的承担者可以编辑');
    }
    const file = this.safePath(context.node.dir, relativePath);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
    await this.audit.record(account, 'workspace.write', `${projectId}/${nodeId}/${relativePath}`);
    return { ok: true };
  }

  async open(
    account: Account,
    projectId: string,
    nodeId: string,
  ): Promise<{ url: string; container: string }> {
    if (!this.containers) {
      throw new ServiceUnavailableException('工作区容器运行时不可用');
    }
    const context = await this.context(account, projectId, nodeId);
    if (context.assigneeId !== account.id) {
      throw new ForbiddenException('只有该节点的承担者可以打开工作区');
    }
    this.requireRunning(context);

    const handle = await this.ensureWorkspace(projectId, nodeId, context);
    await this.captureBaseline(account, projectId);
    await this.audit.record(account, 'workspace.open', `${projectId}/${nodeId}`, {
      container: handle.container,
      reused: handle.reused,
    });
    return { url: workspaceUrl(projectId, nodeId), container: handle.container };
  }

  /**
   * ADR-0007: the shared directory baseline belongs to the member, so their
   * submit can list files that changed while they were working. A failed scan
   * must not block the workspace.
   */
  private async captureBaseline(account: Account, projectId: string): Promise<void> {
    if (!this.shared) return;
    try {
      await this.shared.recordBaseline(account, projectId);
    } catch (error) {
      await recordAuditSafely(
        this.audit,
        'shared.baseline.skipped',
        projectId,
        { error: errorMessage(error) },
        'shared',
      );
    }
  }

  /**
   * Starts the container when the IDE is opened or reloaded. The manager
   * serializes concurrent calls per node, so a page's asset burst reuses it.
   */
  private async ensureWorkspace(
    projectId: string,
    nodeId: string,
    context: NodeContext,
  ): Promise<{ container: string; reused: boolean }> {
    if (!this.containers) {
      throw new ServiceUnavailableException('工作区容器运行时不可用');
    }
    if (!context.run) throw new ConflictException('该节点没有进行中的运行');

    const nodeDir = nodeDirectory(projectId, nodeId);
    const sharedDir = projectSharedDirectory(projectId);
    const upstream = this.ancestors(projectId, context.run, nodeId);
    mkdirSync(nodeDir, { recursive: true });
    mkdirSync(sharedDir, { recursive: true });

    try {
      return await this.containers.open({
        runId: context.run.id,
        projectId,
        nodeId,
        nodeDir,
        upstream,
        sharedDir,
      });
    } catch (error) {
      if (error instanceof WorkspaceCapacityError) {
        throw new ConflictException(error.message);
      }
      throw new ServiceUnavailableException(
        error instanceof Error ? error.message : '工作区容器启动失败',
      );
    }
  }

  /** Called by nginx auth_request; returns the container DNS name via a header. */
  async authorizeContainer(
    account: Account,
    projectId: string,
    nodeId: string,
  ): Promise<string> {
    if (!this.containers) {
      throw new ServiceUnavailableException('工作区容器运行时不可用');
    }
    const context = await this.context(account, projectId, nodeId);
    if (context.assigneeId !== account.id) {
      throw new ForbiddenException('只有该节点的承担者可以打开工作区');
    }
    this.requireRunning(context);

    const existing = await this.containers.touch(projectId, nodeId);
    if (existing) return existing;

    // A direct navigation or reload after the idle reaper starts it again;
    // ADR-0006 has the first workspace request bring the container up.
    const handle = await this.ensureWorkspace(projectId, nodeId, context);
    if (!handle.reused) {
      await this.captureBaseline(account, projectId);
      await this.audit.record(account, 'workspace.open', `${projectId}/${nodeId}`, {
        container: handle.container,
        reused: false,
        source: 'auth_request',
      });
    }
    return handle.container;
  }

  /** Keeps a workspace alive while its IDE tab is open; the reaper reclaims it otherwise. */
  async ping(account: Account, projectId: string, nodeId: string): Promise<{ ok: true }> {
    await this.authorizeContainer(account, projectId, nodeId);
    return { ok: true };
  }

  async close(account: Account, projectId: string, nodeId: string): Promise<{ ok: true }> {
    if (!this.containers) {
      throw new ServiceUnavailableException('工作区容器运行时不可用');
    }
    const context = await this.context(account, projectId, nodeId);
    if (
      context.assigneeId !== account.id &&
      context.role !== 'owner' &&
      context.role !== 'admin'
    ) {
      throw new ForbiddenException('无权关闭该工作区');
    }
    await this.containers.stop(projectId, nodeId, 'closed');
    await this.audit.record(account, 'workspace.close', `${projectId}/${nodeId}`);
    return { ok: true };
  }

  private ancestors(projectId: string, run: RunRecord, nodeId: string): WorkspaceUpstream[] {
    const state = run.state;
    const seen = new Set<string>();
    const stack = [...(state.nodes?.[nodeId]?.deps ?? [])];
    while (stack.length) {
      const current = stack.pop()!;
      if (seen.has(current)) continue;
      seen.add(current);
      stack.push(...(state.nodes?.[current]?.deps ?? []));
    }
    return [...seen].map((id) => ({
      nodeId: id,
      dir: nodeDirectory(projectId, id),
    }));
  }
}

@Controller('projects/:projectId/nodes/:nodeId')
export class WorkspaceController {
  constructor(private readonly workspace: WorkspaceService) {}

  @Get('files')
  list(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
    @Param('nodeId') nodeId: string,
  ): Promise<{ files: FileEntry[] }> {
    return this.workspace.list(request.account, projectId, nodeId);
  }

  @Get('file')
  read(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
    @Param('nodeId') nodeId: string,
    @Query('path') filePath: string,
  ): Promise<{ path: string; content: string }> {
    return this.workspace.read(request.account, projectId, nodeId, filePath);
  }

  @Put('file')
  write(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
    @Param('nodeId') nodeId: string,
    @Body() body: { path?: string; content?: string },
  ): Promise<{ ok: true }> {
    return this.workspace.write(
      request.account,
      projectId,
      nodeId,
      body?.path ?? '',
      body?.content,
    );
  }

  @Post('workspace/open')
  open(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
    @Param('nodeId') nodeId: string,
  ): Promise<{ url: string; container: string }> {
    return this.workspace.open(request.account, projectId, nodeId);
  }

  @Post('workspace/ping')
  ping(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
    @Param('nodeId') nodeId: string,
  ): Promise<{ ok: true }> {
    return this.workspace.ping(request.account, projectId, nodeId);
  }

  @Delete('workspace')
  close(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
    @Param('nodeId') nodeId: string,
  ): Promise<{ ok: true }> {
    return this.workspace.close(request.account, projectId, nodeId);
  }
}

/** nginx `auth_request` target: validates identity + running node, returns the container. */
@Controller('workspace-auth')
export class WorkspaceAuthController {
  constructor(private readonly workspace: WorkspaceService) {}

  @Get()
  @HttpCode(204)
  async authorize(
    @Req()
    request: {
      account: Account;
      headers: Record<string, string | string[] | undefined>;
    },
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    const projectId = headerValue(request.headers['x-workspace-project']);
    const nodeId = headerValue(request.headers['x-workspace-node']);
    const parsed = parseWorkspaceUri(headerValue(request.headers['x-original-uri']));
    const workspaceProject = projectId || parsed?.projectId;
    const workspaceNode = nodeId || parsed?.nodeId;
    if (!workspaceProject || !workspaceNode) {
      throw new BadRequestException('缺少工作区标识');
    }
    const container = await this.workspace.authorizeContainer(
      request.account,
      workspaceProject,
      workspaceNode,
    );
    response.setHeader('X-Cowoker-Workspace', container);
  }
}

@Injectable()
export class WorkspaceLifecycle implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;

  constructor(
    @Inject(WORKSPACE_CONTAINERS) private readonly containers: WorkspaceContainers,
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly audit: AuditService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.containers.recover();
    } catch (error) {
      const message = errorMessage(error);
      console.warn(`[workspace] 启动恢复跳过：${message}`);
      await recordAuditSafely(
        this.audit,
        'workspace.recover.skipped',
        'startup',
        { error: message },
        'workspace',
      );
    }

    const interval = positiveInt(process.env.WORKSPACE_REAP_INTERVAL_MS, 30_000);
    await this.tick().catch((error) => console.error('[workspace] reap:', error));
    this.timer = setInterval(() => {
      this.tick().catch((error) => console.error('[workspace] reap:', error));
    }, interval);
  }

  onModuleDestroy(): Promise<void> | void {
    if (this.timer) clearInterval(this.timer);
    return this.containers.shutdown().catch((error) => {
      console.error('[workspace] shutdown:', error);
    });
  }

  private async tick(): Promise<void> {
    const { rows } = await this.pool.query(
      "select project_id, state from runs where status in ('running','paused')",
    );
    const active = new Set<string>();
    for (const row of rows) {
      const state = row.state as RunState;
      for (const node of Object.values(state.nodes ?? {})) {
        if (node.type === 'human' && node.status === 'running') {
          active.add(`${row.project_id}/${node.id}`);
        }
      }
    }
    await this.containers.reap(Date.now(), (projectId, nodeId) =>
      active.has(`${projectId}/${nodeId}`),
    );
  }
}

function headerValue(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

/** Members may read ancestors of a node assigned to them (spec §2.2). */
export function isAncestorOfAssigned(
  graph: Graph,
  ancestorId: string,
  accountId: string,
): boolean {
  const index = new Map(graph.nodes.map((node) => [node.id, node]));
  const seen = new Set<string>();
  const stack = graph.nodes
    .filter((node) => node.assigneeId === accountId)
    .map((node) => node.id);

  while (stack.length) {
    const current = stack.pop()!;
    for (const dep of index.get(current)?.deps ?? []) {
      if (dep === ancestorId) return true;
      if (seen.has(dep)) continue;
      seen.add(dep);
      stack.push(dep);
    }
  }
  return false;
}

export function parseWorkspaceUri(uri: string): { projectId: string; nodeId: string } | null {
  const match = /^\/workspace\/([^/]+)\/([^/]+)(?:\/|$)/.exec(uri);
  if (!match) return null;
  try {
    const projectId = decodeURIComponent(match[1]);
    const nodeId = decodeURIComponent(match[2]);
    if (!WORKSPACE_ID.test(projectId) || !WORKSPACE_ID.test(nodeId)) return null;
    return { projectId, nodeId };
  } catch {
    return null;
  }
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

@Module({
  imports: [ProjectsModule, RuntimeModule, SharedModule],
  controllers: [WorkspaceController, WorkspaceAuthController],
  providers: [WorkspaceService, WorkspaceLifecycle],
})
export class WorkspaceModule {}