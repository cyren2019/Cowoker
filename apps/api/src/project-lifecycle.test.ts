import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Account } from './auth';

const root = mkdtempSync(path.join(os.tmpdir(), 'cowoker-project-lifecycle-'));
const DAY = 24 * 60 * 60 * 1000;

const owner: Account = {
  id: 'owner',
  username: 'owner',
  displayName: '项目负责人',
  isAdmin: false,
};
const member: Account = {
  id: 'member',
  username: 'member',
  displayName: '项目成员',
  isAdmin: false,
};
const admin: Account = {
  id: 'admin',
  username: 'admin',
  displayName: '系统管理员',
  isAdmin: true,
};

interface ProjectRow {
  id: string;
  name: string;
  description: string;
  owner_id: string;
  status: string;
  archived_at: string | null;
  draft_graph: { nodes: any[] };
  created_at?: string;
}

interface MemberRow {
  project_id: string;
  account_id: string;
  role: string;
}

interface GrantRow {
  project_id: string;
  account_id: string;
  card_id: string;
  granted_by: string;
}

interface NodeRow {
  project_id: string;
  node_id: string;
  type: string;
  name: string;
  dir: string;
}

interface RunRow {
  id: string;
  project_id: string;
  status: string;
  state: any;
  pipeline: any;
}

interface Db {
  projects: ProjectRow[];
  members: MemberRow[];
  grants: GrantRow[];
  nodes: NodeRow[];
  runs: RunRow[];
  queries: string[];
}

const graph: { nodes: any[] } = {
  nodes: [
    { id: 'A', type: 'agent', deps: [], branches: [] },
    { id: 'H', type: 'human', deps: ['A'], branches: [], assigneeId: 'owner' },
  ],
};

function blankDb(): Db {
  return { projects: [], members: [], grants: [], nodes: [], runs: [], queries: [] };
}

function addProject(
  db: Db,
  input: Partial<ProjectRow> & { id: string },
): ProjectRow {
  const row: ProjectRow = {
    name: '项目',
    description: '',
    owner_id: owner.id,
    status: 'active',
    archived_at: null,
    draft_graph: { nodes: [] },
    created_at: '2026-12-01T00:00:00.000Z',
    ...input,
  };
  db.projects.push(row);
  return row;
}

/**
 * In-memory Postgres stand-in for the project lifecycle tables. It follows the
 * SQL statements the service issues, not the service's internals.
 */
function makePool(db: Db) {
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
      db.queries.push(sql.replace(/\s+/g, ' ').trim());
      const v = values;

      if (sql.includes('select * from projects where id')) {
        const row = db.projects.find((project) => project.id === v[0]);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }

      if (
        sql.includes(
          'select role from project_members where project_id = $1 and account_id = $2',
        )
      ) {
        const row = db.members.find(
          (item) => item.project_id === v[0] && item.account_id === v[1],
        );
        return { rows: row ? [{ role: row.role }] : [], rowCount: row ? 1 : 0 };
      }

      if (sql.includes('from project_members m') && sql.includes('join accounts')) {
        const rows = db.members
          .filter((item) => item.project_id === v[0])
          .map((item) => ({
            account_id: item.account_id,
            role: item.role,
            username: item.account_id,
            display_name: item.account_id,
          }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('select account_id from project_members where project_id = $1 and account_id = any')) {
        const rows = db.members
          .filter(
            (item) =>
              item.project_id === v[0] && (v[1] as string[]).includes(item.account_id),
          )
          .map((item) => ({ account_id: item.account_id }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('insert into projects')) {
        const row: ProjectRow = {
          id: String(v[0]),
          name: String(v[1]),
          description: String(v[2]),
          owner_id: String(v[3]),
          status: 'active',
          archived_at: null,
          draft_graph: sql.includes('draft_graph')
            ? JSON.parse(String(v[4]))
            : { nodes: [] },
          created_at: '2026-12-11T00:00:00.000Z',
        };
        db.projects.push(row);
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('insert into project_members')) {
        db.members.push({
          project_id: String(v[0]),
          account_id: String(v[1]),
          role: String(v[2]),
        });
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('insert into role_grants')) {
        const source = db.grants.filter((grant) => grant.project_id === v[1]);
        for (const grant of source) {
          db.grants.push({
            project_id: String(v[0]),
            account_id: grant.account_id,
            card_id: grant.card_id,
            granted_by: String(v[2]),
          });
        }
        return { rows: [], rowCount: source.length };
      }

      if (sql.includes('insert into project_nodes')) {
        db.nodes.push({
          project_id: String(v[0]),
          node_id: String(v[1]),
          type: String(v[2]),
          name: String(v[3]),
          dir: String(v[4]),
        });
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("update projects set status = 'archived'")) {
        const row = db.projects.find((project) => project.id === v[0]);
        if (row) {
          row.status = 'archived';
          row.archived_at = new Date().toISOString();
        }
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("update projects set status = 'active'")) {
        const row = db.projects.find((project) => project.id === v[0]);
        if (row) {
          row.status = 'active';
          row.archived_at = null;
        }
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('select id from runs where project_id')) {
        const rows = db.runs
          .filter(
            (run) =>
              run.project_id === v[0] &&
              ['running', 'paused', 'awaiting_decision'].includes(run.status),
          )
          .map((run) => ({ id: run.id }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('select state, pipeline from runs where project_id')) {
        const rows = db.runs
          .filter(
            (run) =>
              run.project_id === v[0] &&
              ['running', 'paused', 'awaiting_decision'].includes(run.status),
          )
          .map((run) => ({ state: run.state, pipeline: run.pipeline }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('delete from runs where project_id')) {
        const before = db.runs.length;
        db.runs = db.runs.filter((run) => run.project_id !== v[0]);
        return { rows: [], rowCount: before - db.runs.length };
      }

      if (sql.includes('delete from project_members where project_id = $1 and account_id = $2')) {
        const before = db.members.length;
        db.members = db.members.filter(
          (item) => !(item.project_id === v[0] && item.account_id === v[1]),
        );
        return { rows: [], rowCount: before - db.members.length };
      }

      if (sql.includes('delete from projects where id')) {
        const before = db.projects.length;
        db.projects = db.projects.filter((project) => project.id !== v[0]);
        db.members = db.members.filter((item) => item.project_id !== v[0]);
        db.grants = db.grants.filter((item) => item.project_id !== v[0]);
        db.nodes = db.nodes.filter((item) => item.project_id !== v[0]);
        return { rows: [], rowCount: before - db.projects.length };
      }

      return { rows: [], rowCount: 0 };
    });

  return {
    query,
    connect: vi.fn(async () => ({
      query: async (sql: string, values: unknown[] = []) => {
        if (sql === 'begin' || sql === 'commit' || sql === 'rollback') {
          return { rows: [], rowCount: 0 };
        }
        return query(sql, values);
      },
      release: vi.fn(),
    })),
  };
}

async function setup(db: Db) {
  const { ProjectService } = await import('./projects');
  const audit = { record: vi.fn(async () => {}) };
  const service = new ProjectService(makePool(db) as any, audit as any);
  return { service, audit };
}

describe('project lifecycle', () => {
  beforeAll(() => {
    vi.stubEnv('DATA_DIR', root);
    vi.resetModules();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  describe('copy', () => {
    it('copies the draft graph, role grants and directory skeleton without history', async () => {
      const db = blankDb();
      addProject(db, { id: 'source', name: '源项目', draft_graph: structuredClone(graph) });
      db.members.push({ project_id: 'source', account_id: 'owner', role: 'owner' });
      db.grants.push({
        project_id: 'source',
        account_id: 'owner',
        card_id: 'role-dev',
        granted_by: 'owner',
      });
      db.runs.push({
        id: 'run-old',
        project_id: 'source',
        status: 'completed',
        state: {},
        pipeline: graph,
      });
      const { service, audit } = await setup(db);
      const { projectDirectory, projectSharedDirectory, nodeDirectory } = await import(
        './paths'
      );

      const created = await service.create(owner, {
        name: '副本',
        sourceProjectId: 'source',
      });

      const copied = db.projects.find((project) => project.id === created.id)!;
      expect(copied.name).toBe('副本');
      expect(copied.owner_id).toBe('owner');
      expect(copied.status).toBe('active');
      expect(copied.draft_graph).toEqual(graph);
      expect(db.members.filter((item) => item.project_id === created.id)).toEqual([
        { project_id: created.id, account_id: 'owner', role: 'owner' },
      ]);
      expect(db.nodes.filter((item) => item.project_id === created.id).map((item) => item.node_id)).toEqual([
        'A',
        'H',
      ]);
      expect(db.grants.filter((item) => item.project_id === created.id)).toEqual([
        {
          project_id: created.id,
          account_id: 'owner',
          card_id: 'role-dev',
          granted_by: 'owner',
        },
      ]);

      expect(existsSync(projectDirectory(created.id))).toBe(true);
      expect(existsSync(projectSharedDirectory(created.id))).toBe(true);
      expect(existsSync(nodeDirectory(created.id, 'A'))).toBe(true);
      expect(existsSync(nodeDirectory(created.id, 'H'))).toBe(true);

      // History, credentials and shared files are deliberately not copied.
      expect(db.runs.filter((run) => run.project_id === created.id)).toHaveLength(0);
      expect(
        db.queries.some((sql) =>
          /insert into (project_credentials|usage_records|audit_records|run_events)/.test(
            sql,
          ),
        ),
      ).toBe(false);

      expect(audit.record).toHaveBeenCalledWith(
        owner,
        'project.copy',
        created.id,
        expect.objectContaining({ sourceProjectId: 'source', nodes: 2, grants: 1 }),
      );
    });

    it('requires the caller to be able to read the source project', async () => {
      const db = blankDb();
      addProject(db, { id: 'source', name: '源项目', draft_graph: structuredClone(graph) });
      const { service } = await setup(db);

      await expect(
        service.create(member, { name: '副本', sourceProjectId: 'source' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(db.projects).toHaveLength(1);
    });

    it('rejects an invalid source project id', async () => {
      const db = blankDb();
      const { service } = await setup(db);

      await expect(
        service.create(owner, { name: '副本', sourceProjectId: '../source' }),
      ).rejects.toThrow(/源项目标识非法/);
      expect(db.projects).toHaveLength(0);
    });

    it('reports a missing source project', async () => {
      const db = blankDb();
      const { service } = await setup(db);

      await expect(
        service.create(owner, { name: '副本', sourceProjectId: 'missing' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('archive', () => {
    it('refuses while a project has an active run and names it', async () => {
      const db = blankDb();
      addProject(db, { id: 'p1', status: 'active' });
      db.members.push({ project_id: 'p1', account_id: 'owner', role: 'owner' });
      db.runs.push({
        id: 'run-live',
        project_id: 'p1',
        status: 'running',
        state: { status: 'running' },
        pipeline: graph,
      });
      const { service, audit } = await setup(db);

      await expect(service.archive(owner, 'p1')).rejects.toThrow(/run-live/);
      expect(db.projects.find((project) => project.id === 'p1')!.status).toBe('active');
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('archives an idle project and audits the state change', async () => {
      const db = blankDb();
      addProject(db, { id: 'p1', status: 'active' });
      db.members.push({ project_id: 'p1', account_id: 'owner', role: 'owner' });
      db.runs.push({
        id: 'run-done',
        project_id: 'p1',
        status: 'completed',
        state: { status: 'completed' },
        pipeline: graph,
      });
      const { service, audit } = await setup(db);

      const archived = await service.archive(owner, 'p1');

      const row = db.projects.find((project) => project.id === 'p1')!;
      expect(row.status).toBe('archived');
      expect(row.archived_at).toEqual(expect.any(String));
      expect(archived.status).toBe('archived');
      expect(archived.archivedAt).toBe(row.archived_at);
      expect(audit.record).toHaveBeenCalledWith(
        owner,
        'project.archive',
        'p1',
        expect.objectContaining({ before: 'active', after: 'archived' }),
      );
    });

    it('only the owner or an admin may archive', async () => {
      const db = blankDb();
      addProject(db, { id: 'p1', status: 'active' });
      db.members.push({ project_id: 'p1', account_id: 'owner', role: 'owner' });
      db.members.push({ project_id: 'p1', account_id: 'member', role: 'member' });
      const { service } = await setup(db);

      await expect(service.archive(member, 'p1')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(db.projects.find((project) => project.id === 'p1')!.status).toBe('active');
    });

    it('rejects mutating endpoints on an archived project while reads stay allowed', async () => {
      const db = blankDb();
      addProject(db, { id: 'p1', status: 'archived', archived_at: '2026-12-01T00:00:00.000Z' });
      db.members.push({ project_id: 'p1', account_id: 'owner', role: 'owner' });
      const { service } = await setup(db);

      await expect(
        service.update(owner, 'p1', { name: '改名' }),
      ).rejects.toThrow(/只读/);
      await expect(
        service.savePipeline(owner, 'p1', { graph: structuredClone(graph) }),
      ).rejects.toThrow(/只读/);
      await expect(service.addMember(owner, 'p1', { username: 'member' })).rejects.toThrow(
        /只读/,
      );
      await expect(service.removeMember(owner, 'p1', 'member')).rejects.toThrow(/只读/);

      // Reads remain available.
      await expect(service.detail(owner, 'p1')).resolves.toMatchObject({
        id: 'p1',
        status: 'archived',
      });
      await expect(service.pipeline(owner, 'p1')).resolves.toEqual({ graph: { nodes: [] } });
    });

    it('blocks shared-directory writes on an archived project', async () => {
      const { SharedDirectoryService } = await import('./shared');
      const audit = { record: vi.fn(async () => {}) };
      const projects = {
        access: vi.fn(async () => ({ id: 'p1', status: 'archived' })),
        role: vi.fn(async () => 'owner' as const),
      };
      const shared = new SharedDirectoryService(projects as any, audit as any, {
        dataDir: root,
      });

      await expect(shared.write(owner, 'p1', 'plan.md', 'hello')).rejects.toThrow(/只读/);
      expect(
        existsSync(path.join(root, 'projects', 'p1', 'shared', 'plan.md')),
      ).toBe(false);
    });

    it('blocks credential writes on an archived project but keeps listing readable', async () => {
      const { ProjectCredentialsService } = await import('./credentials');
      const { SecretBox } = await import('./credentials-crypto');
      const repository = {
        list: vi.fn(async () => [] as any[]),
        find: vi.fn(async () => null),
        upsert: vi.fn(async () => new Date().toISOString()),
        remove: vi.fn(async () => true),
      };
      const audit = { record: vi.fn(async () => {}) };
      const projects = { access: vi.fn(async () => ({ id: 'p1', status: 'archived' })) };
      const credentials = new ProjectCredentialsService(
        projects as any,
        repository as any,
        audit as any,
        new SecretBox(Buffer.alloc(32, 7)),
      );

      await expect(
        credentials.save(owner, 'p1', 'deepseek', { secret: 'sk-test' }),
      ).rejects.toThrow(/只读/);
      await expect(credentials.remove(owner, 'p1', 'deepseek')).rejects.toThrow(/只读/);
      expect(repository.upsert).not.toHaveBeenCalled();
      expect(repository.remove).not.toHaveBeenCalled();

      await expect(credentials.list(owner, 'p1')).resolves.toEqual([]);
      expect(repository.list).toHaveBeenCalledWith('p1');
    });

    it('blocks run creation on an archived project', async () => {
      const { RunService } = await import('./runs');
      const audit = { record: vi.fn(async () => {}) };
      const projects = {
        access: vi.fn(async () => ({
          id: 'p1',
          status: 'archived',
          draft_graph: structuredClone(graph),
        })),
      };
      const pool = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })), connect: vi.fn() };
      const runs = new RunService(pool as any, projects as any, audit as any);

      await expect(runs.create(owner, 'p1')).rejects.toThrow(/只读/);
      expect(pool.connect).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });
  });

  describe('restore', () => {
    it('lets only an admin restore an archived project', async () => {
      const db = blankDb();
      addProject(db, { id: 'p1', status: 'archived', archived_at: '2026-12-01T00:00:00.000Z' });
      db.members.push({ project_id: 'p1', account_id: 'owner', role: 'owner' });
      const { service } = await setup(db);

      await expect(service.restore(owner, 'p1')).rejects.toBeInstanceOf(ForbiddenException);

      const restored = await service.restore(admin, 'p1');
      const row = db.projects.find((project) => project.id === 'p1')!;
      expect(row.status).toBe('active');
      expect(row.archived_at).toBeNull();
      expect(restored.status).toBe('active');
    });

    it('audits the restore', async () => {
      const db = blankDb();
      addProject(db, { id: 'p1', status: 'archived', archived_at: '2026-12-01T00:00:00.000Z' });
      const { service, audit } = await setup(db);

      await service.restore(admin, 'p1');

      expect(audit.record).toHaveBeenCalledWith(
        admin,
        'project.restore',
        'p1',
        expect.objectContaining({ before: 'archived', after: 'active' }),
      );
    });

    it('rejects restoring an active project', async () => {
      const db = blankDb();
      addProject(db, { id: 'p1', status: 'active' });
      const { service } = await setup(db);

      await expect(service.restore(admin, 'p1')).rejects.toThrow(/未归档/);
    });
  });

  describe('delete', () => {
    it('lets only an admin delete, and only after archiving', async () => {
      const db = blankDb();
      addProject(db, { id: 'p1', status: 'active' });
      db.members.push({ project_id: 'p1', account_id: 'owner', role: 'owner' });
      const { service } = await setup(db);

      await expect(service.remove(owner, 'p1')).rejects.toBeInstanceOf(ForbiddenException);

      await expect(service.remove(admin, 'p1')).rejects.toThrow(/未归档/);
      expect(db.projects.some((project) => project.id === 'p1')).toBe(true);
    });

    it('enforces the 30-day retention and reports the remaining days', async () => {
      const db = blankDb();
      const archivedAt = new Date(Date.now() - 10 * DAY).toISOString();
      addProject(db, { id: 'p1', status: 'archived', archived_at: archivedAt });
      const { service } = await setup(db);

      await expect(service.remove(admin, 'p1')).rejects.toThrow(/还需 20 天/);
      expect(db.projects.some((project) => project.id === 'p1')).toBe(true);
    });

    it('hard-deletes database rows, the directory tree, and keeps the audit trail', async () => {
      const db = blankDb();
      const archivedAt = new Date(Date.now() - 31 * DAY).toISOString();
      addProject(db, {
        id: 'p1',
        status: 'archived',
        archived_at: archivedAt,
        draft_graph: structuredClone(graph),
      });
      db.members.push({ project_id: 'p1', account_id: 'owner', role: 'owner' });
      db.members.push({ project_id: 'p1', account_id: 'member', role: 'member' });
      db.grants.push({
        project_id: 'p1',
        account_id: 'owner',
        card_id: 'role-dev',
        granted_by: 'owner',
      });
      db.nodes.push({
        project_id: 'p1',
        node_id: 'A',
        type: 'agent',
        name: 'A',
        dir: path.join(root, 'projects', 'p1', 'nodes', 'A'),
      });
      db.runs.push({
        id: 'run-old',
        project_id: 'p1',
        status: 'completed',
        state: { status: 'completed' },
        pipeline: graph,
      });
      const { projectDirectory } = await import('./paths');
      mkdirSync(path.join(projectDirectory('p1'), 'nodes', 'A'), { recursive: true });
      const { service, audit } = await setup(db);

      await expect(service.remove(admin, 'p1')).resolves.toEqual({ ok: true });

      expect(db.projects.some((project) => project.id === 'p1')).toBe(false);
      expect(db.members.some((item) => item.project_id === 'p1')).toBe(false);
      expect(db.grants.some((item) => item.project_id === 'p1')).toBe(false);
      expect(db.nodes.some((item) => item.project_id === 'p1')).toBe(false);
      expect(db.runs.some((run) => run.project_id === 'p1')).toBe(false);
      expect(db.queries.indexOf('delete from runs where project_id = $1')).toBeLessThan(
        db.queries.indexOf('delete from projects where id = $1'),
      );
      expect(existsSync(projectDirectory('p1'))).toBe(false);

      expect(audit.record).toHaveBeenCalledWith(
        admin,
        'project.delete',
        'p1',
        expect.objectContaining({ name: '项目', archivedAt }),
      );
    });

    it('does not report a missing project as deletable', async () => {
      const db = blankDb();
      const { service } = await setup(db);

      await expect(service.remove(admin, 'missing')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('member removal', () => {
    it('blocks removal while the member owns unfinished human nodes and lists them', async () => {
      const db = blankDb();
      addProject(db, {
        id: 'p1',
        status: 'active',
        draft_graph: structuredClone(graph),
      });
      db.members.push({ project_id: 'p1', account_id: 'owner', role: 'owner' });
      db.members.push({ project_id: 'p1', account_id: 'member', role: 'member' });
      db.runs.push({
        id: 'run-live',
        project_id: 'p1',
        status: 'running',
        state: { status: 'running', nodes: { H: { type: 'human', status: 'running' } } },
        pipeline: {
          nodes: [
            { id: 'H', type: 'human', deps: [], branches: [], assigneeId: 'member' },
          ],
        },
      });
      const { service } = await setup(db);

      await expect(service.removeMember(owner, 'p1', 'member')).rejects.toThrow(/H/);
      expect(db.members.some((item) => item.account_id === 'member')).toBe(true);
    });

    it('allows removal once the human nodes are reassigned', async () => {
      const db = blankDb();
      addProject(db, {
        id: 'p1',
        status: 'active',
        draft_graph: structuredClone(graph),
      });
      db.members.push({ project_id: 'p1', account_id: 'owner', role: 'owner' });
      db.members.push({ project_id: 'p1', account_id: 'member', role: 'member' });
      const { service, audit } = await setup(db);

      await expect(service.removeMember(owner, 'p1', 'member')).resolves.toMatchObject({
        id: 'p1',
      });
      expect(db.members.some((item) => item.account_id === 'member')).toBe(false);
      expect(audit.record).toHaveBeenCalledWith(
        owner,
        'project.member.remove',
        'p1',
        expect.objectContaining({ accountId: 'member' }),
      );
    });

    it('lets reassignment in an active run clear the member-removal block', async () => {
      const db = blankDb();
      const draft = {
        nodes: [
          { id: 'H', type: 'human', deps: [], branches: [], assigneeId: 'member' },
        ],
      };
      addProject(db, { id: 'p1', status: 'active', draft_graph: structuredClone(draft) });
      db.members.push({ project_id: 'p1', account_id: 'owner', role: 'owner' });
      db.members.push({ project_id: 'p1', account_id: 'member', role: 'member' });
      db.runs.push({
        id: 'run-live',
        project_id: 'p1',
        status: 'running',
        state: {
          status: 'running',
          nodes: {
            H: { id: 'H', type: 'human', status: 'running', assignee: 'other-member' },
          },
        },
        pipeline: {
          nodes: [
            { id: 'H', type: 'human', deps: [], branches: [], assigneeId: 'member' },
          ],
        },
      });
      const { service } = await setup(db);

      await expect(service.removeMember(owner, 'p1', 'member')).resolves.toBeTruthy();
      expect(db.members.some((item) => item.account_id === 'member')).toBe(false);
    });

    it('still blocks when the draft assignment is unchanged even if this run finished the node', async () => {
      const db = blankDb();
      const draft = {
        nodes: [
          { id: 'H', type: 'human', deps: [], branches: [], assigneeId: 'member' },
        ],
      };
      addProject(db, { id: 'p1', status: 'active', draft_graph: structuredClone(draft) });
      db.members.push({ project_id: 'p1', account_id: 'owner', role: 'owner' });
      db.members.push({ project_id: 'p1', account_id: 'member', role: 'member' });
      db.runs.push({
        id: 'run-live',
        project_id: 'p1',
        status: 'running',
        state: {
          status: 'running',
          nodes: { H: { id: 'H', type: 'human', status: 'done', assignee: 'member' } },
        },
        pipeline: structuredClone(draft),
      });
      const { service } = await setup(db);

      await expect(service.removeMember(owner, 'p1', 'member')).rejects.toThrow(/H/);
    });

    it('does not count terminal human nodes as unfinished', async () => {
      const db = blankDb();
      addProject(db, {
        id: 'p1',
        status: 'active',
        draft_graph: structuredClone(graph),
      });
      db.members.push({ project_id: 'p1', account_id: 'owner', role: 'owner' });
      db.members.push({ project_id: 'p1', account_id: 'member', role: 'member' });
      db.runs.push({
        id: 'run-done',
        project_id: 'p1',
        status: 'completed',
        state: {
          status: 'completed',
          nodes: { H: { type: 'human', status: 'done' } },
        },
        pipeline: {
          nodes: [
            { id: 'H', type: 'human', deps: [], branches: [], assigneeId: 'member' },
          ],
        },
      });
      const { service } = await setup(db);

      await expect(service.removeMember(owner, 'p1', 'member')).resolves.toBeTruthy();
      expect(db.members.some((item) => item.account_id === 'member')).toBe(false);
    });

    it('protects the project owner from removal', async () => {
      const db = blankDb();
      addProject(db, { id: 'p1', status: 'active' });
      db.members.push({ project_id: 'p1', account_id: 'owner', role: 'owner' });
      const { service } = await setup(db);

      await expect(service.removeMember(owner, 'p1', 'owner')).rejects.toThrow(
        /不能移除项目负责人/,
      );
      expect(db.members.some((item) => item.account_id === 'owner')).toBe(true);
    });

    it('reports a member that does not belong to the project', async () => {
      const db = blankDb();
      addProject(db, { id: 'p1', status: 'active' });
      db.members.push({ project_id: 'p1', account_id: 'owner', role: 'owner' });
      const { service } = await setup(db);

      await expect(service.removeMember(owner, 'p1', 'ghost')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });
});