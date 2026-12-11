import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Inject,
  Injectable,
  Module,
  NotFoundException,
  Optional,
  Param,
  Patch,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { Pool } from 'pg';
import {
  ArtifactSpecError,
  validateOutputSpecs,
  type OutputSpec,
} from './artifacts';
import { AuditService } from './audit';
import type { Account } from './auth';
import { BranchConfigError, parseBranchNodeConfig, type BranchMap } from './branch';
import { PG_POOL } from './db';
import { makeWritable } from './fs-permissions';
import { NodeArchiveController, NodeArchiveService } from './node-archive';
import { nodeDirectory, projectDirectory, projectSharedDirectory } from './paths';
import { validateToolNodeBinding } from './tool-nodes';

export interface GraphNode {
  id: string;
  type: string;
  deps?: string[];
  branches?: string[];
  name?: string;
  position?: { x: number; y: number };
  roleCardVersionId?: string | null;
  assigneeId?: string | null;
  deadline?: string | null;
  /** Node-level instance override of the role card's output declaration. */
  artifactSpecs?: OutputSpec[];
  /** Per-node return budget; defaults to RETURN_BUDGET_LIMIT or 3 (#16). */
  returnLimit?: number;
  /** Branch node: `formula` is the default evaluation mode (ticket #15 adds agent). */
  mode?: 'formula' | 'agent';
  formula?: string;
  /** Agent mode: instructions for the judging session. */
  prompt?: string;
  /** Agent mode: JSON Schema the returned judgment must satisfy. */
  resultSchema?: unknown;
  /** Agent mode: judging session deadline in seconds. */
  timeoutSeconds?: number;
  /** Agent mode: judging model in `provider/model` form. */
  model?: string;
  /** Branch verdict (`pass`/`fail`) → target node id. */
  branchMap?: BranchMap;
  /** Constants readable as `env.{key}` from a branch formula. */
  env?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface Graph {
  nodes: GraphNode[];
}

const NODE_TYPES = new Set(['agent', 'human', 'tool', 'branch']);

/** Project ids are UUIDs; validation keeps a caller-supplied id inert. */
const PROJECT_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Archived projects are retained for 30 days before hard deletion (§9.2). */
export const PROJECT_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export function validateGraph(input: unknown): Graph {
  const graph = input as Graph;
  if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) {
    throw new BadRequestException('流水线至少需要一个节点');
  }

  const ids = new Set<string>();
  for (const node of graph.nodes) {
    if (!node || typeof node.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(node.id)) {
      throw new BadRequestException('节点 id 非法');
    }
    if (ids.has(node.id)) throw new BadRequestException(`节点 id 重复：${node.id}`);
    if (!NODE_TYPES.has(node.type)) throw new BadRequestException(`未知节点类型：${node.type}`);
    if (
      node.returnLimit !== undefined &&
      (typeof node.returnLimit !== 'number' ||
        !Number.isInteger(node.returnLimit) ||
        node.returnLimit < 1)
    ) {
      throw new BadRequestException(`节点 ${node.id} 的 returnLimit 必须是正整数`);
    }
    ids.add(node.id);
  }

  for (const node of graph.nodes) {
    try {
      if (node.artifactSpecs !== undefined) {
        node.artifactSpecs = validateOutputSpecs(node.artifactSpecs);
      }
      // The spec names the node-level declaration `outputs`; a string or
      // string[] there remains the natural-language description.
      if (
        Array.isArray(node.outputs) &&
        node.outputs.some((item) => item && typeof item === 'object')
      ) {
        node.outputs = validateOutputSpecs(node.outputs);
      }
    } catch (error) {
      if (error instanceof ArtifactSpecError) {
        throw new BadRequestException(`节点 ${node.id} 输出声明非法：${error.message}`);
      }
      throw error;
    }
  }

  // Normalize branch configs first: dependency checks below consult the
  // derived targets. The mapping is the source of truth for out-edges (§4.5).
  for (const node of graph.nodes) {
    if (node.type !== 'branch') continue;
    let branchMap: BranchMap;
    try {
      branchMap = parseBranchNodeConfig(node).branchMap;
    } catch (error) {
      if (error instanceof BranchConfigError) {
        throw new BadRequestException(`判断节点 ${node.id} 配置非法：${error.message}`);
      }
      throw error;
    }
    node.branchMap = branchMap;
    node.branches = [branchMap.pass, branchMap.fail];
  }

  for (const node of graph.nodes) {
    const deps = node.deps ?? [];
    for (const dep of deps) {
      if (!ids.has(dep)) throw new BadRequestException(`节点 ${node.id} 依赖不存在：${dep}`);
      if (dep === node.id) throw new BadRequestException(`节点 ${node.id} 不能依赖自己`);
      const depNode = graph.nodes.find((item) => item.id === dep)!;
      if (depNode.type === 'branch' && !(depNode.branches ?? []).includes(node.id)) {
        throw new BadRequestException(
          `节点 ${node.id} 依赖判断节点 ${dep}，但没有映射为它的分支目标`,
        );
      }
    }
    if (node.type === 'tool') {
      const problems = validateToolNodeBinding(node);
      if (problems.length) {
        throw new BadRequestException(`节点 ${node.id} 工具配置非法：${problems.join('；')}`);
      }
    }

    if (node.type === 'branch') {
      for (const target of node.branches ?? []) {
        const targetNode = graph.nodes.find((item) => item.id === target);
        if (!targetNode) throw new BadRequestException(`分支目标不存在：${target}`);
        if (!(targetNode.deps ?? []).includes(node.id) || (targetNode.deps ?? []).length !== 1) {
          throw new BadRequestException(`分支目标 ${target} 必须只依赖 ${node.id}`);
        }
      }
    } else if (node.branches?.length) {
      throw new BadRequestException(`非判断节点 ${node.id} 不能有分支`);
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new BadRequestException('流水线存在环');
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of graph.nodes.find((item) => item.id === id)?.deps ?? []) visit(dep);
    visiting.delete(id);
    visited.add(id);
  };
  for (const node of graph.nodes) visit(node.id);

  return {
    nodes: graph.nodes.map((node) => ({
      ...node,
      deps: node.deps ?? [],
      branches: node.branches ?? [],
    })),
  };
}

@Injectable()
export class ProjectService {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly audit: AuditService,
    @Optional() private readonly archives?: NodeArchiveService,
  ) {}

  async access(account: Account, projectId: string, write = false): Promise<any> {
    const { rows } = await this.pool.query('select * from projects where id = $1', [projectId]);
    const project = rows[0];
    if (!project) throw new NotFoundException('项目不存在');
    if (account.isAdmin) return project;

    const member = await this.pool.query(
      'select role from project_members where project_id = $1 and account_id = $2',
      [projectId, account.id],
    );
    if (!member.rows[0]) throw new ForbiddenException('无权访问该项目');
    if (write && member.rows[0].role !== 'owner') {
      throw new ForbiddenException('需要项目负责人权限');
    }
    return project;
  }

  private async loadProject(projectId: string): Promise<any> {
    const { rows } = await this.pool.query('select * from projects where id = $1', [projectId]);
    if (!rows[0]) throw new NotFoundException('项目不存在');
    return rows[0];
  }

  /** Archived projects are read-only; every mutating path checks this. */
  private requireActive(project: any): void {
    if (project?.status !== 'active') {
      throw new ForbiddenException('项目已归档，只读');
    }
  }

  /**
   * Project role (项目角色) of a member; null for non-members. Admins are only
   * special when they are not members: an admin who also belongs to the
   * project keeps their project role (§2.2).
   */
  async role(account: Account, projectId: string): Promise<'owner' | 'member' | null> {
    const { rows } = await this.pool.query(
      'select role from project_members where project_id = $1 and account_id = $2',
      [projectId, account.id],
    );
    return rows[0]?.role === 'owner' ? 'owner' : rows[0] ? 'member' : null;
  }

  async list(account: Account): Promise<any[]> {
    const { rows } = await this.pool.query(
      `select p.id, p.name, p.description, p.owner_id, p.status, p.created_at,
              a.display_name as owner_name,
              (select count(*)::int from project_members m2 where m2.project_id = p.id) as member_count
         from projects p
         join accounts a on a.id = p.owner_id
        where ($1::boolean) or exists (
          select 1 from project_members m
           where m.project_id = p.id and m.account_id = $2
        )
        order by p.created_at desc`,
      [account.isAdmin, account.id],
    );
    return rows;
  }

  async create(
    account: Account,
    body: { name?: string; description?: string; sourceProjectId?: string },
  ): Promise<any> {
    const name = (body?.name ?? '').trim();
    if (!name) throw new BadRequestException('项目名称不能为空');

    const sourceProjectId = (body?.sourceProjectId ?? '').trim();
    if (sourceProjectId && !PROJECT_ID.test(sourceProjectId)) {
      throw new BadRequestException('源项目标识非法');
    }

    // Copying is a read of the source plus a write of a brand-new project, so
    // any member who can read the source may copy it (§4.7).
    let source: any = null;
    let graph: Graph | null = null;
    if (sourceProjectId) {
      source = await this.access(account, sourceProjectId);
      const draft = source.draft_graph;
      graph = draft && Array.isArray(draft.nodes) ? draft : { nodes: [] };
    }

    const id = randomUUID();
    if (graph) {
      await this.pool.query(
        'insert into projects (id, name, description, owner_id, draft_graph) values ($1,$2,$3,$4,$5)',
        [id, name, body?.description ?? '', account.id, JSON.stringify(graph)],
      );
    } else {
      await this.pool.query(
        'insert into projects (id, name, description, owner_id) values ($1,$2,$3,$4)',
        [id, name, body?.description ?? '', account.id],
      );
    }
    await this.pool.query(
      'insert into project_members (project_id, account_id, role) values ($1,$2,$3)',
      [id, account.id, 'owner'],
    );

    let grants = 0;
    if (source) {
      // §4.7: copy role grants but not runs, usage, audit, notifications,
      // memories, credentials, or file contents. The grantor becomes the
      // member performing the copy.
      const copied = await this.pool.query(
        `insert into role_grants (project_id, account_id, card_id, granted_by)
         select $1, account_id, card_id, $3 from role_grants where project_id = $2
         on conflict do nothing`,
        [id, sourceProjectId, account.id],
      );
      grants = copied.rowCount ?? 0;
      for (const node of graph?.nodes ?? []) {
        await this.pool.query(
          'insert into project_nodes (project_id, node_id, type, name, dir) values ($1,$2,$3,$4,$5)',
          [id, node.id, node.type, node.name ?? node.id, nodeDirectory(id, node.id)],
        );
      }
    }

    // Directory skeleton only: the project root, the empty shared directory,
    // and one private directory per copied node. Source shared *contents* are
    // intentionally not copied (§4.7 "目录骨架").
    mkdirSync(projectDirectory(id), { recursive: true });
    mkdirSync(projectSharedDirectory(id), { recursive: true });
    for (const node of graph?.nodes ?? []) {
      mkdirSync(nodeDirectory(id, node.id), { recursive: true });
    }
    if (source) {
      await this.audit.record(account, 'project.copy', id, {
        sourceProjectId,
        nodes: graph?.nodes.length ?? 0,
        grants,
      });
    }
    await this.audit.record(account, 'project.create', id, {
      name,
      ...(sourceProjectId ? { copiedFrom: sourceProjectId } : {}),
    });
    return this.detail(account, id);
  }

  async detail(account: Account, projectId: string): Promise<any> {
    const project = await this.access(account, projectId);
    const members = await this.pool.query(
      `select m.account_id, m.role, a.username, a.display_name
         from project_members m
         join accounts a on a.id = m.account_id
        where m.project_id = $1
        order by m.role desc, a.display_name`,
      [projectId],
    );
    const grants = await this.pool.query(
      'select account_id, card_id from role_grants where project_id = $1',
      [projectId],
    );
    const cardsByMember = new Map<string, string[]>();
    for (const grant of grants.rows) {
      const cards = cardsByMember.get(grant.account_id) ?? [];
      cards.push(grant.card_id);
      cardsByMember.set(grant.account_id, cards);
    }
    return {
      id: project.id,
      name: project.name,
      description: project.description,
      ownerId: project.owner_id,
      status: project.status,
      archivedAt: project.archived_at ?? null,
      createdAt: project.created_at,
      members: members.rows.map((row) => ({
        accountId: row.account_id,
        role: row.role,
        username: row.username,
        displayName: row.display_name,
        // Card ids let the takeover picker mark members who may be assigned a
        // role-card-bound node (§5.7); an owner/admin still needs the server's
        // grant check for the exact card version.
        roleCardIds: cardsByMember.get(row.account_id) ?? [],
      })),
    };
  }

  async update(
    account: Account,
    projectId: string,
    body: { name?: string; description?: string },
  ): Promise<any> {
    const project = await this.access(account, projectId, true);
    this.requireActive(project);
    await this.pool.query(
      'update projects set name = coalesce($2::text, name), description = coalesce($3::text, description) where id = $1',
      [
        projectId,
        body?.name?.trim() || null,
        typeof body?.description === 'string' ? body.description : null,
      ],
    );
    await this.audit.record(account, 'project.update', projectId, body);
    return this.detail(account, projectId);
  }

  async pipeline(account: Account, projectId: string): Promise<{ graph: Graph }> {
    const project = await this.access(account, projectId);
    return { graph: project.draft_graph ?? { nodes: [] } };
  }

  async savePipeline(
    account: Account,
    projectId: string,
    body: { graph?: unknown },
  ): Promise<{ graph: Graph }> {
    const project = await this.access(account, projectId, true);
    this.requireActive(project);
    const previous = (project.draft_graph ?? { nodes: [] }) as Graph;
    const graph = validateGraph(body?.graph);

    // Nodes dropped from the draft release their runtime and move to the
    // archive (§9.1). A node whose snapshot an active run still uses is only
    // removed from the draft; its row and directory stay until that run ends.
    const nextIds = new Set(graph.nodes.map((node) => node.id));
    const removed = (previous.nodes ?? []).filter((node) => !nextIds.has(node.id));
    const classification = this.archives
      ? await this.archives.classifyRemoved(projectId, removed)
      : { immediate: removed, pending: [] as GraphNode[] };
    const immediateIds = classification.immediate.map((node) => node.id);

    // The draft graph and its node rows replace each other atomically, so a
    // concurrent workspace read never sees a half-replaced node set. Rows of
    // nodes still referenced by an active run are deliberately kept.
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query('update projects set draft_graph = $2 where id = $1', [
        projectId,
        JSON.stringify(graph),
      ]);
      if (immediateIds.length) {
        await client.query(
          'delete from project_nodes where project_id = $1 and node_id = any($2::text[])',
          [projectId, immediateIds],
        );
      }
      for (const node of graph.nodes) {
        const dir = nodeDirectory(projectId, node.id);
        mkdirSync(dir, { recursive: true });
        await client.query(
          `insert into project_nodes (project_id, node_id, type, name, dir)
           values ($1,$2,$3,$4,$5)
           on conflict (project_id, node_id) do update
             set type = excluded.type, name = excluded.name, dir = excluded.dir`,
          [projectId, node.id, node.type, node.name ?? node.id, dir],
        );
      }
      if (this.archives) {
        const pendingIds = new Set(classification.pending.map((node) => node.id));
        for (const node of removed) {
          await client.query(
            `insert into pending_node_archives
               (project_id, node_id, type, name, requested_by, reason)
             values ($1,$2,$3,$4,$5,$6)
             on conflict (project_id, node_id) do nothing`,
            [
              projectId,
              node.id,
              node.type,
              node.name ?? node.id,
              account.id,
              pendingIds.has(node.id) ? 'active-run' : 'draft-delete',
            ],
          );
        }
      }
      await client.query('commit');
    } catch (error) {
      try {
        await client.query('rollback');
      } catch {}
      throw error;
    } finally {
      client.release();
    }

    if (this.archives) {
      // The row was already committed as pending; executing now means a crash
      // before this point leaves the archive recoverable on the next flush.
      await this.archives.executeImmediate(projectId, classification.immediate, account);
      await this.archives.recordPending(projectId, classification.pending, account);
    }

    await this.audit.record(account, 'pipeline.save', projectId, { nodes: graph.nodes.length });
    return { graph };
  }

  async addMember(
    account: Account,
    projectId: string,
    body: { username?: string },
  ): Promise<any> {
    const project = await this.access(account, projectId, true);
    this.requireActive(project);
    const username = (body?.username ?? '').trim();
    if (!username) throw new BadRequestException('用户名不能为空');

    const { rows } = await this.pool.query(
      'select id from accounts where username = $1 and status = $2',
      [username, 'active'],
    );
    const target = rows[0];
    if (!target) throw new NotFoundException('账号不存在');

    await this.pool.query(
      'insert into project_members (project_id, account_id, role) values ($1,$2,$3) on conflict do nothing',
      [projectId, target.id, 'member'],
    );
    await this.audit.record(account, 'project.member.add', projectId, { username });
    return this.detail(account, projectId);
  }

  /** §9.2: the owner archives; any active run must be finished or cancelled first. */
  async archive(account: Account, projectId: string): Promise<any> {
    const project = await this.access(account, projectId, true);
    if (project.status !== 'active') {
      throw new BadRequestException('项目已归档');
    }

    const active = await this.pool.query(
      "select id from runs where project_id = $1 and status in ('running','paused','awaiting_decision') order by created_at limit 1",
      [projectId],
    );
    if (active.rows[0]) {
      throw new ConflictException(
        `项目存在活跃运行（${active.rows[0].id}），请先结束或取消后再归档`,
      );
    }

    await this.pool.query(
      "update projects set status = 'archived', archived_at = now() where id = $1",
      [projectId],
    );
    await this.audit.record(account, 'project.archive', projectId, {
      before: 'active',
      after: 'archived',
    });
    return this.detail(account, projectId);
  }

  /** §9.2: only a system administrator restores an archived project. */
  async restore(account: Account, projectId: string): Promise<any> {
    if (!account.isAdmin) {
      throw new ForbiddenException('只有系统管理员可以恢复项目');
    }
    const project = await this.loadProject(projectId);
    if (project.status !== 'archived') {
      throw new BadRequestException('项目未归档，无需恢复');
    }
    await this.pool.query(
      "update projects set status = 'active', archived_at = null where id = $1",
      [projectId],
    );
    await this.audit.record(account, 'project.restore', projectId, {
      before: 'archived',
      after: 'active',
    });
    return this.detail(account, projectId);
  }

  /**
   * §9.2: hard delete is admin-only, requires an archived project, and waits
   * out the 30-day retention. Runs are removed before pipeline versions
   * because `runs.pipeline_version_id` has no cascading delete.
   */
  async remove(account: Account, projectId: string): Promise<{ ok: true }> {
    if (!account.isAdmin) {
      throw new ForbiddenException('只有系统管理员可以删除项目');
    }
    const project = await this.loadProject(projectId);
    if (project.status !== 'archived') {
      throw new BadRequestException('项目未归档，不能删除');
    }
    const archivedAt = project.archived_at ? new Date(project.archived_at).getTime() : NaN;
    if (Number.isNaN(archivedAt)) {
      throw new BadRequestException('项目缺少有效的归档时间，不能删除');
    }
    const remaining = PROJECT_RETENTION_DAYS * DAY_MS - (Date.now() - archivedAt);
    if (remaining > 0) {
      throw new BadRequestException(
        `项目归档未满 ${PROJECT_RETENTION_DAYS} 天，还需 ${Math.ceil(remaining / DAY_MS)} 天才能删除`,
      );
    }

    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query('delete from runs where project_id = $1', [projectId]);
      await client.query('delete from pipeline_versions where project_id = $1', [projectId]);
      await client.query('delete from projects where id = $1', [projectId]);
      await client.query('commit');
    } catch (error) {
      try {
        await client.query('rollback');
      } catch {}
      throw error;
    } finally {
      client.release();
    }

    // Node archives inside the project may be read-only; restore write
    // permission before the recursive delete.
    makeWritable(projectDirectory(projectId));
    rmSync(projectDirectory(projectId), { recursive: true, force: true });
    await this.audit.record(account, 'project.delete', projectId, {
      name: project.name,
      archivedAt: project.archived_at,
    });
    return { ok: true };
  }

  /**
   * §9.2: the owner may remove a member, but the member's unfinished human
   * nodes (draft assignments and active-run snapshots) must be reassigned
   * first. The owner themselves cannot be removed.
   */
  async removeMember(
    account: Account,
    projectId: string,
    targetId: string,
  ): Promise<any> {
    const project = await this.access(account, projectId, true);
    this.requireActive(project);

    const { rows } = await this.pool.query(
      'select role from project_members where project_id = $1 and account_id = $2',
      [projectId, targetId],
    );
    const target = rows[0];
    if (!target) throw new NotFoundException('成员不存在');
    if (target.role === 'owner' || targetId === project.owner_id) {
      throw new ForbiddenException('不能移除项目负责人');
    }

    const blocked = await this.unfinishedHumanNodes(project, targetId);
    if (blocked.length) {
      throw new ConflictException(
        `成员名下有未完成的人工节点，请先转派：${blocked.join('、')}`,
      );
    }

    await this.pool.query(
      'delete from project_members where project_id = $1 and account_id = $2',
      [projectId, targetId],
    );
    await this.audit.record(account, 'project.member.remove', projectId, {
      accountId: targetId,
      role: target.role,
    });
    return this.detail(account, projectId);
  }

  private async unfinishedHumanNodes(project: any, accountId: string): Promise<string[]> {
    const unfinished = new Set<string>();
    // A takeover or reassignment in an active run supersedes the draft
    // assignment for that node; other draft assignments still count.
    const superseded = new Set<string>();
    const { rows } = await this.pool.query(
      "select state, pipeline from runs where project_id = $1 and status in ('running','paused','awaiting_decision')",
      [project.id],
    );
    for (const run of rows) {
      for (const node of run.pipeline?.nodes ?? []) {
        const nodeState = run.state?.nodes?.[node.id];
        const type = nodeState?.type ?? node.type;
        if (type !== 'human') continue;
        const assignee = nodeState?.assignee ?? node.assigneeId;
        if (assignee !== accountId) {
          superseded.add(node.id);
          continue;
        }
        const status = nodeState?.status;
        if (status === 'done' || status === 'skipped' || status === 'cancelled') continue;
        unfinished.add(node.id);
      }
    }
    for (const node of project.draft_graph?.nodes ?? []) {
      if (superseded.has(node.id)) continue;
      if (node.type === 'human' && node.assigneeId === accountId) unfinished.add(node.id);
    }
    return [...unfinished].sort((a, b) => a.localeCompare(b));
  }
}

@Controller('projects')
export class ProjectsController {
  constructor(private readonly projects: ProjectService) {}

  @Get()
  list(@Req() request: { account: Account }): Promise<any[]> {
    return this.projects.list(request.account);
  }

  @Post()
  create(
    @Req() request: { account: Account },
    @Body() body: { name?: string; description?: string; sourceProjectId?: string },
  ): Promise<any> {
    return this.projects.create(request.account, body);
  }

  @Get(':id')
  detail(
    @Req() request: { account: Account },
    @Param('id') id: string,
  ): Promise<any> {
    return this.projects.detail(request.account, id);
  }

  @Patch(':id')
  update(
    @Req() request: { account: Account },
    @Param('id') id: string,
    @Body() body: { name?: string; description?: string },
  ): Promise<any> {
    return this.projects.update(request.account, id, body);
  }

  @Get(':id/pipeline')
  pipeline(
    @Req() request: { account: Account },
    @Param('id') id: string,
  ): Promise<{ graph: Graph }> {
    return this.projects.pipeline(request.account, id);
  }

  @Put(':id/pipeline')
  savePipeline(
    @Req() request: { account: Account },
    @Param('id') id: string,
    @Body() body: { graph?: unknown },
  ): Promise<{ graph: Graph }> {
    return this.projects.savePipeline(request.account, id, body);
  }

  @Get(':id/members')
  async members(
    @Req() request: { account: Account },
    @Param('id') id: string,
  ): Promise<any[]> {
    const project = await this.projects.detail(request.account, id);
    return project.members;
  }

  @Post(':id/members')
  addMember(
    @Req() request: { account: Account },
    @Param('id') id: string,
    @Body() body: { username?: string },
  ): Promise<any> {
    return this.projects.addMember(request.account, id, body);
  }

  @Delete(':id/members/:accountId')
  removeMember(
    @Req() request: { account: Account },
    @Param('id') id: string,
    @Param('accountId') accountId: string,
  ): Promise<any> {
    return this.projects.removeMember(request.account, id, accountId);
  }

  @Post(':id/archive')
  archive(
    @Req() request: { account: Account },
    @Param('id') id: string,
  ): Promise<any> {
    return this.projects.archive(request.account, id);
  }

  @Post(':id/restore')
  restore(
    @Req() request: { account: Account },
    @Param('id') id: string,
  ): Promise<any> {
    return this.projects.restore(request.account, id);
  }

  @Delete(':id')
  remove(
    @Req() request: { account: Account },
    @Param('id') id: string,
  ): Promise<{ ok: true }> {
    return this.projects.remove(request.account, id);
  }
}

@Module({
  controllers: [ProjectsController, NodeArchiveController],
  providers: [ProjectService, NodeArchiveService],
  exports: [ProjectService, NodeArchiveService],
})
export class ProjectsModule {}
