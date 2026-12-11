import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const root = mkdtempSync(path.join(os.tmpdir(), 'cowoker-node-archive-'));
vi.stubEnv('DATA_DIR', root);
// The module graph (Nest decorators, projects, runs) is large; importing it
// once under parallel suite load can exceed the default 5s per-test budget.
vi.setConfig({ testTimeout: 20_000 });

beforeEach(() => {
  rmSync(path.join(root, 'projects'), { recursive: true, force: true });
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const admin = { id: 'admin', username: 'admin', displayName: '管理员', isAdmin: true };
const owner = { id: 'owner', username: 'owner', displayName: '负责人', isAdmin: false };
const member = { id: 'member', username: 'member', displayName: '成员', isAdmin: false };

function node(id: string, overrides: Record<string, unknown> = {}) {
  return { id, type: 'agent', deps: [], branches: [], name: id, ...overrides };
}

type Row = Record<string, any>;

/**
 * In-memory Postgres stand-in for the archive flow. It understands the exact
 * statement shapes ProjectService/NodeArchiveService issue, so the tests can
 * observe rows without a database.
 */
class ArchiveDb {
  projects = new Map<string, Row>();
  nodes = new Map<string, Map<string, Row>>();
  pending = new Map<string, Row>();
  archived = new Map<string, Row>();
  runs: Row[] = [];
  audits: Array<{ actor: any; action: string; target: string; detail: any }> = [];

  addProject(id: string, draftGraph: Row): void {
    this.projects.set(id, {
      id,
      name: id,
      description: '',
      owner_id: 'owner',
      status: 'active',
      draft_graph: draftGraph,
    });
    this.nodes.set(id, new Map());
  }

  addNode(projectId: string, graphNode: Row, dir?: string): void {
    const map = this.nodes.get(projectId)!;
    map.set(graphNode.id, {
      project_id: projectId,
      node_id: graphNode.id,
      type: graphNode.type,
      name: graphNode.name ?? graphNode.id,
      dir: dir ?? '',
    });
  }

  private key(projectId: string, nodeId: string): string {
    return `${projectId}/${nodeId}`;
  }

  async query(sql: string, values: any[] = []): Promise<{ rows: any[]; rowCount: number }> {
    return this.exec(sql, values);
  }

  async connect(): Promise<{ query: typeof this.query; release: () => void }> {
    return { query: this.query.bind(this), release: () => {} };
  }

  private exec(sql: string, values: any[]): { rows: any[]; rowCount: number } {
    const text = sql.replace(/\s+/g, ' ').trim();

    if (text === 'begin' || text === 'commit' || text === 'rollback') {
      return { rows: [], rowCount: 0 };
    }

    if (text.startsWith('select * from projects where id')) {
      const project = this.projects.get(values[0]);
      return { rows: project ? [project] : [] };
    }
    if (text.startsWith('select id from projects where id')) {
      return { rows: this.projects.has(values[0]) ? [{ id: values[0] }] : [] };
    }
    if (text.startsWith('select * from project_members') || text.includes('from project_members')) {
      return { rows: [{ role: 'owner' }] };
    }
    if (text.startsWith('update projects set draft_graph')) {
      const project = this.projects.get(values[0]);
      if (project) project.draft_graph = JSON.parse(String(values[1]));
      return { rows: [], rowCount: 1 };
    }

    if (
      text.startsWith('delete from project_nodes where project_id = $1 and node_id = any')
    ) {
      const map = this.nodes.get(values[0]);
      let count = 0;
      if (map) {
        for (const id of values[1] as string[]) {
          if (map.delete(id)) count += 1;
        }
      }
      return { rows: [], rowCount: count };
    }
    if (text.startsWith('delete from project_nodes where project_id = $1 and node_id = $2')) {
      const map = this.nodes.get(values[0]);
      return { rows: [], rowCount: map?.delete(values[1]) ? 1 : 0 };
    }
    if (text.startsWith('insert into project_nodes')) {
      const [projectId, nodeId, type, name, dir] = values;
      this.nodes.get(projectId)?.set(nodeId, {
        project_id: projectId,
        node_id: nodeId,
        type,
        name,
        dir,
      });
      return { rows: [], rowCount: 1 };
    }

    if (text.startsWith('insert into pending_node_archives')) {
      const [projectId, nodeId, type, name, requestedBy, reason] = values;
      const key = this.key(projectId, nodeId);
      if (!this.pending.has(key)) {
        this.pending.set(key, {
          project_id: projectId,
          node_id: nodeId,
          type,
          name,
          requested_by: requestedBy,
          reason,
        });
      }
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith('delete from pending_node_archives where project_id = $1 and node_id = $2')) {
      return { rows: [], rowCount: this.pending.delete(this.key(values[0], values[1])) ? 1 : 0 };
    }
    if (text.startsWith('select * from pending_node_archives where project_id = $1 and node_id = $2')) {
      const row = this.pending.get(this.key(values[0], values[1]));
      return { rows: row ? [row] : [] };
    }
    if (text.startsWith('select * from pending_node_archives')) {
      return { rows: [...this.pending.values()] };
    }

    if (text.startsWith('select id, status, state, pipeline from runs where project_id = $1 order by created_at desc limit 1')) {
      return { rows: this.runs.filter((run) => run.project_id === values[0]).slice(0, 1) };
    }
    if (text.startsWith('select pipeline from runs where project_id = $1 and status in')) {
      return {
        rows: this.runs
          .filter((run) => run.project_id === values[0] && run.status !== 'completed' && run.status !== 'cancelled')
          .map((run) => ({ pipeline: run.pipeline })),
      };
    }
    if (text.startsWith('select distinct project_id from runs where status in')) {
      const active = this.runs
        .filter((run) => ['running', 'paused', 'awaiting_decision'].includes(run.status))
        .map((run) => ({ project_id: run.project_id }));
      return { rows: active };
    }
    if (text.startsWith('select 1 from runs where project_id = $1 and status in')) {
      return {
        rows: this.runs.some(
          (run) =>
            run.project_id === values[0] &&
            ['running', 'paused', 'awaiting_decision'].includes(run.status),
        )
          ? [{ '?column?': 1 }]
          : [],
      };
    }

    if (text.startsWith('select 1 from archived_nodes where project_id = $1 and node_id = $2')) {
      return {
        rows: this.archived.has(this.key(values[0], values[1])) ? [{ '?column?': 1 }] : [],
      };
    }
    if (
      text.startsWith(
        'select * from archived_nodes where project_id = $1 and node_id = $2',
      )
    ) {
      const row = this.archived.get(this.key(values[0], values[1]));
      return { rows: row ? [row] : [] };
    }
    if (text.startsWith('insert into archived_nodes')) {
      const [projectId, nodeId, type, name, dir, archivedBy] = values;
      const key = this.key(projectId, nodeId);
      const previous = this.archived.get(key);
      this.archived.set(key, {
        project_id: projectId,
        node_id: nodeId,
        type,
        name,
        dir,
        archived_by: archivedBy,
        archived_at: previous?.archived_at ?? '2026-12-11T00:00:00.000Z',
      });
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith('delete from archived_nodes where project_id = $1 and node_id = $2')) {
      return { rows: [], rowCount: this.archived.delete(this.key(values[0], values[1])) ? 1 : 0 };
    }
    if (text.startsWith('select * from archived_nodes where project_id = $1')) {
      return {
        rows: [...this.archived.values()].filter((row) => row.project_id === values[0]),
      };
    }

    throw new Error(`ArchiveDb: unsupported SQL: ${text}`);
  }
}

let loaded: Promise<{
  paths: typeof import('./paths');
  NodeArchiveService: typeof import('./node-archive').NodeArchiveService;
  ProjectService: typeof import('./projects').ProjectService;
}> | undefined;

async function loadModules() {
  loaded ??= (async () => {
    vi.stubEnv('DATA_DIR', root);
    vi.resetModules();
    const paths = await import('./paths');
    const { NodeArchiveService } = await import('./node-archive');
    const { ProjectService } = await import('./projects');
    return { paths, NodeArchiveService, ProjectService };
  })();
  return loaded;
}

async function setup() {
  const { paths, NodeArchiveService, ProjectService } = await loadModules();

  const db = new ArchiveDb();
  const audit = {
    record: vi.fn(async (actor: any, action: string, target: string, detail: any) => {
      db.audits.push({ actor, action, target, detail });
    }),
  };
  const archive = new NodeArchiveService(db as any, audit as any);
  const releaser = {
    stopWorkspace: vi.fn(async () => {}),
    cancelNodeJobs: vi.fn(async () => [] as string[]),
  };
  archive.registerReleaser(releaser);
  const projects = new ProjectService(db as any, audit as any, archive);
  return { db, paths, archive, projects, releaser, audit };
}

describe('draft node deletion', () => {
  it('archives a removed node directory, removes its row, and audits the actor', async () => {
    const { db, paths, projects } = await setup();
    db.addProject('p1', { nodes: [node('A'), node('B')] });
    db.addNode('p1', node('A'), paths.nodeDirectory('p1', 'A'));
    db.addNode('p1', node('B'), paths.nodeDirectory('p1', 'B'));
    mkdirSync(paths.nodeDirectory('p1', 'A'), { recursive: true });
    mkdirSync(paths.nodeDirectory('p1', 'B'), { recursive: true });
    writeFileSync(path.join(paths.nodeDirectory('p1', 'B'), 'out.txt'), 'artifact');

    await projects.savePipeline(owner, 'p1', { graph: { nodes: [node('A')] } });

    expect(db.projects.get('p1')!.draft_graph.nodes.map((item: Row) => item.id)).toEqual(['A']);
    expect(db.nodes.get('p1')!.has('B')).toBe(false);
    expect(existsSync(paths.nodeDirectory('p1', 'B'))).toBe(false);
    const archivedDir = paths.archiveDirectory('p1', 'B');
    expect(existsSync(archivedDir)).toBe(true);
    expect(readFileSync(path.join(archivedDir, 'out.txt'), 'utf8')).toBe('artifact');
    expect(statSync(archivedDir).mode & 0o222).toBe(0);
    expect(db.pending.size).toBe(0);
    expect(db.archived.get('p1/B')).toMatchObject({
      project_id: 'p1',
      node_id: 'B',
      type: 'agent',
    });

    const auditRecord = db.audits.find((item) => item.action === 'node.archive');
    expect(auditRecord).toMatchObject({
      target: 'p1/B',
      detail: expect.objectContaining({ projectId: 'p1', nodeId: 'B' }),
    });
    expect(auditRecord!.actor).toBe(owner);
  });

  it('keeps a node referenced by an active run and flushes after the run terminates', async () => {
    const { db, paths, projects, archive } = await setup();
    const snapshot = { nodes: [node('A'), node('B')] };
    db.addProject('p1', { nodes: [node('A'), node('B')] });
    db.addNode('p1', node('A'), paths.nodeDirectory('p1', 'A'));
    db.addNode('p1', node('B'), paths.nodeDirectory('p1', 'B'));
    mkdirSync(paths.nodeDirectory('p1', 'A'), { recursive: true });
    mkdirSync(paths.nodeDirectory('p1', 'B'), { recursive: true });
    writeFileSync(path.join(paths.nodeDirectory('p1', 'B'), 'out.txt'), 'artifact');
    db.runs.push({ id: 'run-1', project_id: 'p1', status: 'running', pipeline: snapshot });

    await projects.savePipeline(owner, 'p1', { graph: { nodes: [node('A')] } });

    // The draft no longer contains B, but its row, directory and the run
    // snapshot stay intact while the run is active.
    expect(db.projects.get('p1')!.draft_graph.nodes.map((item: Row) => item.id)).toEqual(['A']);
    expect(db.pending.has('p1/B')).toBe(true);
    expect(db.nodes.get('p1')!.has('B')).toBe(true);
    expect(existsSync(paths.nodeDirectory('p1', 'B'))).toBe(true);
    expect(existsSync(paths.archiveDirectory('p1', 'B'))).toBe(false);
    expect(db.archived.size).toBe(0);
    expect(db.audits.some((item) => item.action === 'node.archive.pending')).toBe(true);
    expect(snapshot.nodes.map((item) => item.id)).toEqual(['A', 'B']);

    db.runs[0].status = 'completed';
    const flushed = await archive.flushPending();

    expect(flushed).toEqual(['B']);
    expect(db.pending.size).toBe(0);
    expect(db.nodes.get('p1')!.has('B')).toBe(false);
    expect(existsSync(paths.nodeDirectory('p1', 'B'))).toBe(false);
    expect(readFileSync(path.join(paths.archiveDirectory('p1', 'B'), 'out.txt'), 'utf8')).toBe(
      'artifact',
    );
    expect(db.archived.has('p1/B')).toBe(true);
    expect(db.audits.some((item) => item.action === 'node.archive.execute')).toBe(true);
    expect(snapshot.nodes.map((item) => item.id)).toEqual(['A', 'B']);
  });
});

async function archivedFixture() {
  const context = await setup();
  const { db, paths, projects } = context;
  db.addProject('p1', { nodes: [node('A'), node('B')] });
  db.addNode('p1', node('A'), paths.nodeDirectory('p1', 'A'));
  db.addNode('p1', node('B'), paths.nodeDirectory('p1', 'B'));
  mkdirSync(paths.nodeDirectory('p1', 'A'), { recursive: true });
  mkdirSync(paths.nodeDirectory('p1', 'B'), { recursive: true });
  writeFileSync(path.join(paths.nodeDirectory('p1', 'B'), 'out.txt'), 'artifact');
  await projects.savePipeline(owner, 'p1', { graph: { nodes: [node('A')] } });
  return context;
}

describe('archived directories', () => {
  it('lists and reads archived files for admins only', async () => {
    const { archive } = await archivedFixture();

    const list = await archive.list(admin, 'p1');
    expect(list).toEqual([
      expect.objectContaining({ nodeId: 'B', status: 'archived', type: 'agent' }),
    ]);

    const files = await archive.listFiles(admin, 'p1', 'B');
    expect(files.files).toEqual([{ path: 'out.txt', size: 8 }]);

    const read = await archive.readFile(admin, 'p1', 'B', 'out.txt');
    expect(read).toEqual({ path: 'out.txt', content: 'artifact' });

    await expect(archive.list(member, 'p1')).rejects.toThrow(/仅管理员/);
    await expect(archive.listFiles(member, 'p1', 'B')).rejects.toThrow(/仅管理员/);
    await expect(archive.readFile(member, 'p1', 'B', 'out.txt')).rejects.toThrow(/仅管理员/);
  });

  it('does not resolve an archived node through the normal node file API', async () => {
    const { db, paths } = await archivedFixture();
    const { WorkspaceService } = await import('./workspace');
    const workspace = new WorkspaceService(
      db as any,
      { access: async () => db.projects.get('p1') } as any,
      { record: vi.fn(async () => {}) } as any,
    );

    await expect(workspace.list(admin, 'p1', 'B')).rejects.toThrow(/节点不存在/);
    await expect(workspace.read(admin, 'p1', 'B', 'out.txt')).rejects.toThrow(/节点不存在/);
    await expect(workspace.write(admin, 'p1', 'B', 'evil.txt', 'x')).rejects.toThrow(/节点不存在/);
    // The archive service itself is read-only: there is no write surface, and
    // the moved directory's write bits are cleared.
    expect(statSync(paths.archiveDirectory('p1', 'B')).mode & 0o222).toBe(0);
  });
});

describe('hard delete', () => {
  it('refuses non-admins with a readable error and keeps the archive', async () => {
    const { paths, archive } = await archivedFixture();

    await expect(archive.hardDelete(member, 'p1', 'B')).rejects.toThrow(/仅管理员/);
    expect(existsSync(paths.archiveDirectory('p1', 'B'))).toBe(true);
  });

  it('removes the archive directory and metadata, and audits node.delete', async () => {
    const { db, paths, archive } = await archivedFixture();

    await archive.hardDelete(admin, 'p1', 'B');

    expect(existsSync(paths.archiveDirectory('p1', 'B'))).toBe(false);
    expect(db.archived.has('p1/B')).toBe(false);
    expect(db.pending.has('p1/B')).toBe(false);
    const record = db.audits.find((item) => item.action === 'node.delete');
    expect(record).toMatchObject({ actor: admin, target: 'p1/B' });
    expect(record!.detail).toMatchObject({
      projectId: 'p1',
      nodeId: 'B',
      after: 'deleted',
    });
  });

  it('refuses to hard delete a node that is not archived', async () => {
    const { archive } = await archivedFixture();

    await expect(archive.hardDelete(admin, 'p1', 'A')).rejects.toThrow(/归档节点不存在/);
    await expect(archive.hardDelete(admin, 'p1', 'missing')).rejects.toThrow(/归档节点不存在/);
  });
});

describe('archive path safety', () => {
  it('rejects traversal in archive file reads', async () => {
    const { archive } = await archivedFixture();

    await expect(archive.readFile(admin, 'p1', 'B', '../secret.txt')).rejects.toThrow(/越界/);
    await expect(archive.readFile(admin, 'p1', 'B', '')).rejects.toThrow(/不能为空/);
  });

  it('rejects unsafe project or node identifiers', async () => {
    const { archive } = await archivedFixture();

    await expect(archive.listFiles(admin, 'p1', '..')).rejects.toThrow(/非法/);
    await expect(archive.hardDelete(admin, '../x', 'B')).rejects.toThrow(/非法/);
    await expect(archive.list(admin, 'p1/../p2')).rejects.toThrow(/非法/);
  });

  it('refuses a metadata directory outside the project archive root', async () => {
    const { db, archive } = await archivedFixture();
    db.archived.get('p1/B')!.dir = path.join(root, 'elsewhere');

    await expect(archive.listFiles(admin, 'p1', 'B')).rejects.toThrow(/归档目录非法/);
    await expect(archive.hardDelete(admin, 'p1', 'B')).rejects.toThrow(/归档目录非法/);
  });
});