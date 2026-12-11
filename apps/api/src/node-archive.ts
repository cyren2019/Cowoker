import {
  BadRequestException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Inject,
  Injectable,
  NotFoundException,
  Param,
  Query,
  Req,
} from '@nestjs/common';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { AuditService } from './audit';
import { recordAuditSafely } from './audit-sink';
import type { Account } from './auth';
import { PG_POOL } from './db';
import { errorMessage } from './errors';
import { archiveDirectory, nodeDirectory, projectArchiveDirectory } from './paths';
import type { GraphNode } from './projects';

/** Node ids are `[A-Za-z0-9_-]`; reject anything that could escape the path. */
const NODE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ACTIVE_STATUSES = "('running','paused','awaiting_decision')";
const MAX_FILE_BYTES = 1024 * 1024;

/** Reasons a node's runtime is released; `node-archived` is the delete path. */
export interface NodeReleaser {
  /** Stops the node's workspace/session. */
  stopWorkspace(projectId: string, nodeId: string): Promise<void>;
  /** Cancels external tool jobs still attached to the node. */
  cancelNodeJobs(projectId: string, nodeId: string): Promise<string[]>;
}

export interface RemovedNodes {
  /** Safe to release and archive now (no active run references them). */
  immediate: GraphNode[];
  /** Still referenced by an active run; archive after that run terminates. */
  pending: GraphNode[];
}

export interface ArchiveFileEntry {
  path: string;
  size: number;
}

interface PendingArchiveRow {
  project_id: string;
  node_id: string;
  type: string;
  name: string;
  requested_by: string | null;
  reason: string;
}

function assertNodeId(nodeId: string): void {
  if (!NODE_ID.test(nodeId)) throw new BadRequestException('节点标识非法');
}

function assertProjectId(projectId: string): void {
  if (!NODE_ID.test(projectId)) throw new BadRequestException('项目标识非法');
}

/** chmod best-effort: Windows only exposes the writable bit, but it is enough. */
function makeReadOnly(directory: string): void {
  try {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        makeReadOnly(full);
        try {
          chmodSync(full, 0o555);
        } catch {}
      } else if (entry.isFile()) {
        try {
          chmodSync(full, 0o444);
        } catch {}
      }
    }
    chmodSync(directory, 0o555);
  } catch {
    // A read-only bit that cannot be set does not fail the archive; the API
    // layer enforces read-only semantics regardless.
  }
}

/**
 * Node deletion semantics (spec §9.1): release the runtime, move the node's
 * private directory under `archive/{nodeId}` read-only, and keep it until an
 * admin approves a hard delete. A node still referenced by an active run only
 * leaves the draft; release and archive run after that run terminates, so the
 * run snapshot keeps working.
 */
@Injectable()
export class NodeArchiveService {
  private releaser?: Partial<NodeReleaser>;

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly audit: AuditService,
  ) {}

  /** Wired by the run coordinator, which owns the workspace/job runtimes. */
  registerReleaser(releaser: Partial<NodeReleaser>): void {
    this.releaser = releaser;
  }

  /**
   * Splits removed nodes into immediate and delayed archives by consulting
   * active-run snapshots. There is at most one active run per project (§5.1).
   */
  async classifyRemoved(projectId: string, removed: GraphNode[]): Promise<RemovedNodes> {
    if (!removed.length) return { immediate: [], pending: [] };

    const { rows } = await this.pool.query(
      `select pipeline from runs where project_id = $1 and status in ${ACTIVE_STATUSES}`,
      [projectId],
    );
    const referenced = new Set<string>();
    for (const row of rows) {
      for (const item of (row.pipeline?.nodes ?? []) as GraphNode[]) referenced.add(item.id);
    }
    return {
      immediate: removed.filter((node) => !referenced.has(node.id)),
      pending: removed.filter((node) => referenced.has(node.id)),
    };
  }

  /** Archives nodes whose run is no longer active; safe to call after commit. */
  async executeImmediate(
    projectId: string,
    nodes: GraphNode[],
    actor: Account | null,
  ): Promise<void> {
    for (const node of nodes) {
      try {
        const result = await this.execute(projectId, node.id, actor, 'draft-delete');
        await this.audit.record(actor, 'node.archive', `${projectId}/${node.id}`, {
          projectId,
          nodeId: node.id,
          type: result.type,
          name: result.name,
          before: nodeDirectory(projectId, node.id),
          after: result.dir,
        });
      } catch (error) {
        // The pending row committed with the draft save lets the coordinator
        // retry; a filesystem hiccup must not fail the save itself.
        await recordAuditSafely(
          this.audit,
          'node.archive.failed',
          `${projectId}/${node.id}`,
          { error: errorMessage(error) },
          'archive',
        );
      }
    }
  }

  /** Records the delayed intent for nodes still referenced by an active run. */
  async recordPending(
    projectId: string,
    nodes: GraphNode[],
    actor: Account | null,
  ): Promise<void> {
    for (const node of nodes) {
      await this.audit.record(actor, 'node.archive.pending', `${projectId}/${node.id}`, {
        projectId,
        nodeId: node.id,
        type: node.type,
        name: node.name ?? node.id,
        reason: 'active-run',
        before: nodeDirectory(projectId, node.id),
        after: 'pending',
      });
    }
  }

  /**
   * Flushes pending archives for projects without an active run. Called from
   * the run coordinator tick; returns the node ids archived this pass.
   */
  async flushPending(projectId?: string): Promise<string[]> {
    const { rows } = await this.pool.query(
      'select * from pending_node_archives',
    );
    if (!rows.length) return [];

    const { rows: activeRows } = await this.pool.query(
      `select distinct project_id from runs where status in ${ACTIVE_STATUSES}`,
    );
    const active = new Set(activeRows.map((row) => row.project_id));
    const flushed: string[] = [];

    for (const row of rows as PendingArchiveRow[]) {
      if (projectId && row.project_id !== projectId) continue;
      if (active.has(row.project_id)) continue;
      try {
        const result = await this.execute(row.project_id, row.node_id, null, row.reason);
        await this.audit.record(null, 'node.archive.execute', `${row.project_id}/${row.node_id}`, {
          projectId: row.project_id,
          nodeId: row.node_id,
          type: result.type,
          name: result.name,
          before: nodeDirectory(row.project_id, row.node_id),
          after: result.dir,
        });
        flushed.push(row.node_id);
      } catch (error) {
        await recordAuditSafely(
          this.audit,
          'node.archive.failed',
          `${row.project_id}/${row.node_id}`,
          { error: errorMessage(error) },
          'archive',
        );
      }
    }
    return flushed;
  }

  /** Releases the node's runtime, moves its directory and records the archive. */
  private async execute(
    projectId: string,
    nodeId: string,
    actor: Account | null,
    reason: string,
  ): Promise<{ dir: string; type: string; name: string }> {
    assertProjectId(projectId);
    assertNodeId(nodeId);

    const pending = await this.pendingRow(projectId, nodeId);
    const type = pending?.type ?? '';
    const name = pending?.name ?? nodeId;

    await this.release(projectId, nodeId, reason);

    const source = nodeDirectory(projectId, nodeId);
    const root = projectArchiveDirectory(projectId);
    let destination = archiveDirectory(projectId, nodeId);
    mkdirSync(root, { recursive: true });
    if (existsSync(destination)) {
      // Reusing a node id whose archive still exists must not overwrite the
      // old archive; keep both and let the admin hard-delete either.
      destination = `${destination}-${Date.now()}`;
    }
    if (existsSync(source)) {
      renameSync(source, destination);
    } else {
      mkdirSync(destination, { recursive: true });
    }
    makeReadOnly(destination);

    await this.pool.query(
      'delete from project_nodes where project_id = $1 and node_id = $2',
      [projectId, nodeId],
    );
    await this.pool.query(
      `insert into archived_nodes (project_id, node_id, type, name, dir, archived_by)
       values ($1,$2,$3,$4,$5,$6)
       on conflict (project_id, node_id) do update
         set type = excluded.type, name = excluded.name, dir = excluded.dir,
             archived_by = excluded.archived_by, archived_at = now()`,
      [projectId, nodeId, type, name, destination, actor?.id ?? null],
    );
    await this.pool.query(
      'delete from pending_node_archives where project_id = $1 and node_id = $2',
      [projectId, nodeId],
    );
    return { dir: destination, type, name };
  }

  /** Admin-only archive listing; pending intents are not yet archived. */
  async list(account: Account, projectId: string): Promise<any[]> {
    this.requireAdmin(account);
    assertProjectId(projectId);
    await this.assertProject(projectId);
    const { rows } = await this.pool.query(
      'select * from archived_nodes where project_id = $1 order by archived_at desc',
      [projectId],
    );
    return rows.map((row) => ({
      nodeId: row.node_id,
      type: row.type,
      name: row.name,
      status: 'archived',
      archivedBy: row.archived_by,
      archivedAt: row.archived_at,
    }));
  }

  /** Admin-only read-only file listing of an archived node. */
  async listFiles(
    account: Account,
    projectId: string,
    nodeId: string,
  ): Promise<{ files: ArchiveFileEntry[] }> {
    this.requireAdmin(account);
    assertProjectId(projectId);
    assertNodeId(nodeId);
    const root = await this.archivedDirectory(projectId, nodeId);
    const files: ArchiveFileEntry[] = [];

    const walk = (directory: string, depth: number): void => {
      if (depth > 4) return;
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(full, depth + 1);
        else if (entry.isFile()) {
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

  /** Admin-only read of an archived file; the archive itself stays read-only. */
  async readFile(
    account: Account,
    projectId: string,
    nodeId: string,
    relativePath: string,
  ): Promise<{ path: string; content: string }> {
    this.requireAdmin(account);
    assertProjectId(projectId);
    assertNodeId(nodeId);
    const root = await this.archivedDirectory(projectId, nodeId);
    const file = this.safePath(root, relativePath);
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

  /** Admin-approved removal of an archived node and its metadata (§9.2). */
  async hardDelete(
    account: Account,
    projectId: string,
    nodeId: string,
  ): Promise<{ ok: true }> {
    this.requireAdmin(account);
    assertProjectId(projectId);
    assertNodeId(nodeId);
    const { rows } = await this.pool.query(
      'select * from archived_nodes where project_id = $1 and node_id = $2',
      [projectId, nodeId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundException('归档节点不存在');
    const dir = this.containedArchivePath(row.project_id, row.dir);

    rmSync(dir, { recursive: true, force: true });
    await this.pool.query(
      'delete from archived_nodes where project_id = $1 and node_id = $2',
      [projectId, nodeId],
    );
    await this.pool.query(
      'delete from pending_node_archives where project_id = $1 and node_id = $2',
      [projectId, nodeId],
    );
    await this.audit.record(account, 'node.delete', `${projectId}/${nodeId}`, {
      projectId,
      nodeId,
      type: row.type,
      name: row.name,
      before: { dir: row.dir, type: row.type, name: row.name },
      after: 'deleted',
    });
    return { ok: true };
  }

  private requireAdmin(account: Account): void {
    if (!account.isAdmin) throw new ForbiddenException('仅管理员可以查看或删除归档节点');
  }

  private async assertProject(projectId: string): Promise<void> {
    const { rows } = await this.pool.query('select id from projects where id = $1', [projectId]);
    if (!rows[0]) throw new NotFoundException('项目不存在');
  }

  private async archivedDirectory(projectId: string, nodeId: string): Promise<string> {
    const { rows } = await this.pool.query(
      'select * from archived_nodes where project_id = $1 and node_id = $2',
      [projectId, nodeId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundException('归档节点不存在');
    return this.containedArchivePath(row.project_id, row.dir);
  }

  /** The stored dir must stay inside this project's archive root. */
  private containedArchivePath(projectId: string, dir: string): string {
    const root = path.resolve(projectArchiveDirectory(projectId));
    const resolved = path.resolve(String(dir));
    const relative = path.relative(root, resolved);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new NotFoundException('归档目录非法');
    }
    return resolved;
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

  private async pendingRow(
    projectId: string,
    nodeId: string,
  ): Promise<PendingArchiveRow | undefined> {
    const { rows } = await this.pool.query(
      'select * from pending_node_archives where project_id = $1 and node_id = $2',
      [projectId, nodeId],
    );
    return rows[0];
  }

  private async release(projectId: string, nodeId: string, reason: string): Promise<void> {
    if (this.releaser?.stopWorkspace) {
      try {
        await this.releaser.stopWorkspace(projectId, nodeId);
      } catch (error) {
        await recordAuditSafely(
          this.audit,
          'node.archive.stopFailed',
          `${projectId}/${nodeId}`,
          { reason, error: errorMessage(error) },
          'archive',
        );
      }
    }
    if (this.releaser?.cancelNodeJobs) {
      try {
        await this.releaser.cancelNodeJobs(projectId, nodeId);
      } catch (error) {
        await recordAuditSafely(
          this.audit,
          'node.archive.jobCancelFailed',
          `${projectId}/${nodeId}`,
          { reason, error: errorMessage(error) },
          'archive',
        );
      }
    }
  }
}

@Controller('projects/:projectId/archive')
export class NodeArchiveController {
  constructor(private readonly archive: NodeArchiveService) {}

  @Get()
  list(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
  ): Promise<any[]> {
    return this.archive.list(request.account, projectId);
  }

  @Get(':nodeId/files')
  listFiles(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
    @Param('nodeId') nodeId: string,
  ): Promise<{ files: ArchiveFileEntry[] }> {
    return this.archive.listFiles(request.account, projectId, nodeId);
  }

  @Get(':nodeId/file')
  readFile(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
    @Param('nodeId') nodeId: string,
    @Query('path') filePath: string,
  ): Promise<{ path: string; content: string }> {
    return this.archive.readFile(request.account, projectId, nodeId, filePath);
  }

  @Delete(':nodeId')
  hardDelete(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
    @Param('nodeId') nodeId: string,
  ): Promise<{ ok: true }> {
    return this.archive.hardDelete(request.account, projectId, nodeId);
  }
}