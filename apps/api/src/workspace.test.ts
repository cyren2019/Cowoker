import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Account } from './auth';
import { DATA_DIR, nodeDirectory, projectSharedDirectory } from './paths';
import type { Graph } from './projects';
import type { WorkspaceContainers } from './workspace-runtime';
import { WorkspaceService, parseWorkspaceUri } from './workspace';

// Isolate the workspace paths from other test files: `runs-workspace.test.ts`
// uses the default DATA_DIR and removes `projects/p1`, which otherwise races
// with this file's `mkdirSync` on Windows.
vi.mock('./paths', async () => {
  const fs = await import('node:fs');
  const osModule = await import('node:os');
  const pathModule = await import('node:path');
  const root = fs.mkdtempSync(pathModule.join(osModule.tmpdir(), 'cowoker-ws-service-paths-'));
  return {
    DATA_DIR: root,
    PLUGINS_DIR: pathModule.join(root, 'plugins'),
    projectDirectory: (projectId: string) => pathModule.join(root, projectId),
    nodeDirectory: (projectId: string, nodeId: string) =>
      pathModule.join(root, projectId, nodeId),
    projectSharedDirectory: (projectId: string) =>
      pathModule.join(root, projectId, 'shared'),
    projectMetadataDirectory: (projectId: string) =>
      pathModule.join(root, projectId, '.cowoker'),
  };
});

const account = (id: string, isAdmin = false): Account => ({
  id,
  username: id,
  displayName: id,
  isAdmin,
});

const assignee = account('assignee');
const owner = account('owner');
const member = account('member');
const admin = account('admin', true);

const graph: Graph = {
  nodes: [
    { id: 'a', type: 'agent', deps: [] },
    { id: 'h', type: 'human', deps: ['a'], assigneeId: 'assignee' },
    { id: 'b', type: 'agent', deps: ['h'] },
  ],
};

function runRecord(status = 'running', nodeStatus = 'running') {
  const nodes: Record<string, any> = {
    a: { id: 'a', type: 'agent', deps: [], branches: [], status: 'done', attempt: 1, round: 1, selected: null },
    h: { id: 'h', type: 'human', deps: ['a'], branches: [], status: nodeStatus, attempt: 1, round: 1, selected: null },
    b: { id: 'b', type: 'agent', deps: ['h'], branches: [], status: 'blocked', attempt: 0, round: 1, selected: null },
  };
  return {
    id: 'run-1',
    status,
    state: {
      runId: 'run-1',
      projectId: 'p1',
      status,
      round: 1,
      nodes,
      returnBudget: {},
      returns: [],
      pendingReturn: null,
      appliedEvents: [],
    },
    pipeline: graph,
  };
}

class FakePool {
  role = 'member';
  nodeType = 'human';
  run: any = runRecord();
  dir = '';
  nodeMissing = false;

  async query(sql: string): Promise<{ rows: any[] }> {
    if (sql.includes('from project_nodes')) {
      if (this.nodeMissing) return { rows: [] };
      return {
        rows: [
          { dir: this.dir, type: this.nodeType, name: this.nodeType === 'human' ? '人工节点' : '智能体节点' },
        ],
      };
    }
    if (sql.includes('from project_members')) {
      return { rows: [{ role: this.role }] };
    }
    if (sql.includes('from runs')) {
      return { rows: this.run ? [this.run] : [] };
    }
    return { rows: [] };
  }
}

function containers(): WorkspaceContainers & {
  open: ReturnType<typeof vi.fn>;
  touch: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  stopAllForProject: ReturnType<typeof vi.fn>;
} {
  return {
    open: vi.fn(async () => ({ id: 'c-1', container: 'cowoker-ws-1', reused: false })),
    touch: vi.fn(async () => 'cowoker-ws-1'),
    stop: vi.fn(async () => true),
    stopAllForProject: vi.fn(async () => 1),
    reap: vi.fn(async () => ({ stopped: [], failed: [] })),
    recover: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
    list: vi.fn(() => []),
  } as any;
}

function shared(): {
  recordBaseline: ReturnType<typeof vi.fn>;
  changes: ReturnType<typeof vi.fn>;
} {
  return {
    recordBaseline: vi.fn(async () => ({ files: 0, capturedAt: '2026-12-10T00:00:00.000Z' })),
    changes: vi.fn(async () => ({ baseline: false, files: [], capturedAt: null })),
  };
}

const roots: string[] = [];

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
  rmSync(DATA_DIR, { recursive: true, force: true });
});

function setup(
  options: {
    role?: string;
    nodeType?: string;
    run?: any;
    projectStatus?: string;
    graph?: Graph;
  } = {},
) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cowoker-ws-service-'));
  roots.push(root);
  const pool = new FakePool();
  pool.dir = path.join(root, 'nodes', 'h');
  pool.role = options.role ?? 'member';
  pool.nodeType = options.nodeType ?? 'human';
  pool.run = 'run' in options ? options.run : runRecord();
  // The run's node state mirrors the snapshot graph; keep the fixture
  // consistent when a test changes the node type.
  if (!('run' in options) && options.nodeType && pool.run) {
    pool.run.state.nodes.h.type = options.nodeType;
  }
  const project = {
    id: 'p1',
    status: options.projectStatus ?? 'active',
    draft_graph: options.graph ?? graph,
  };
  const projects = {
    access: vi.fn(async () => project),
    role: vi.fn(async () => pool.role),
  };
  const audit = { record: vi.fn(async () => {}) };
  const manager = containers();
  const sharedService = shared();
  const service = new WorkspaceService(
    pool as any,
    projects as any,
    audit as any,
    manager,
    sharedService as any,
  );
  return { root, pool, project, projects, audit, manager, sharedService, service };
}

describe('parseWorkspaceUri', () => {
  it('extracts the project and node from an nginx auth_request URI', () => {
    expect(parseWorkspaceUri('/workspace/p1/h/')).toEqual({ projectId: 'p1', nodeId: 'h' });
    expect(parseWorkspaceUri('/workspace/p1/h/static/app.js')).toEqual({
      projectId: 'p1',
      nodeId: 'h',
    });
    expect(parseWorkspaceUri('/workspace/p1/h')).toEqual({ projectId: 'p1', nodeId: 'h' });
    expect(parseWorkspaceUri('/api/projects')).toBeNull();
  });
});

describe('WorkspaceService.open', () => {
  it('starts a workspace for the assignee when the node is running', async () => {
    const { service, manager, audit } = setup();

    const result = await service.open(assignee, 'p1', 'h');

    expect(result).toEqual({ url: '/workspace/p1/h/', container: 'cowoker-ws-1' });
    expect(manager.open).toHaveBeenCalledWith({
      runId: 'run-1',
      projectId: 'p1',
      nodeId: 'h',
      nodeDir: nodeDirectory('p1', 'h'),
      upstream: [{ nodeId: 'a', dir: nodeDirectory('p1', 'a') }],
      sharedDir: projectSharedDirectory('p1'),
    });
    expect(audit.record).toHaveBeenCalledWith(
      assignee,
      'workspace.open',
      'p1/h',
      expect.objectContaining({ container: 'cowoker-ws-1', reused: false }),
    );
  });

  it('rejects members who are not assigned to the node', async () => {
    const { service, manager } = setup();

    await expect(service.open(member, 'p1', 'h')).rejects.toThrow(/承担者/);
    expect(manager.open).not.toHaveBeenCalled();
  });

  it('rejects owners and admins; they use the read-only file API', async () => {
    const { service, manager } = setup();

    await expect(service.open(owner, 'p1', 'h')).rejects.toThrow(/承担者/);
    await expect(service.open(admin, 'p1', 'h')).rejects.toThrow(/承担者/);
    expect(manager.open).not.toHaveBeenCalled();
  });

  it('requires the node to be running', async () => {
    const { service, manager } = setup({ run: runRecord('running', 'ready') });

    await expect(service.open(assignee, 'p1', 'h')).rejects.toThrow(/running/);
    expect(manager.open).not.toHaveBeenCalled();
  });

  it('keeps the workspace open when the run is paused but the node is running', async () => {
    const { service } = setup({ run: runRecord('paused', 'running') });

    await expect(service.open(assignee, 'p1', 'h')).resolves.toMatchObject({
      url: '/workspace/p1/h/',
    });
  });

  it('rejects opening an archived project', async () => {
    const { service } = setup({ projectStatus: 'archived' });

    await expect(service.open(assignee, 'p1', 'h')).rejects.toThrow(/已归档/);
  });

  it('rejects agent nodes', async () => {
    const { service } = setup({ nodeType: 'agent' });

    await expect(service.open(assignee, 'p1', 'h')).rejects.toThrow(/人工节点/);
  });
});

describe('WorkspaceService shared baseline', () => {
  it('records the shared directory baseline when the assignee opens the workspace', async () => {
    const { service, sharedService } = setup();

    await service.open(assignee, 'p1', 'h');

    expect(sharedService.recordBaseline).toHaveBeenCalledWith(assignee, 'p1');
  });

  it('records the baseline when the first auth request starts the container again', async () => {
    const { service, manager, sharedService } = setup();
    manager.touch.mockResolvedValueOnce(null);

    await service.authorizeContainer(assignee, 'p1', 'h');

    expect(sharedService.recordBaseline).toHaveBeenCalledWith(assignee, 'p1');
  });

  it('does not reset the baseline on later auth requests for a running container', async () => {
    const { service, sharedService } = setup();

    await service.authorizeContainer(assignee, 'p1', 'h');

    expect(sharedService.recordBaseline).not.toHaveBeenCalled();
  });

  it('keeps the workspace open when baseline capture fails', async () => {
    const { service, sharedService, audit } = setup();
    sharedService.recordBaseline.mockRejectedValueOnce(new Error('共享目录扫描失败'));

    await expect(service.open(assignee, 'p1', 'h')).resolves.toMatchObject({
      url: '/workspace/p1/h/',
    });
    expect(audit.record).toHaveBeenCalledWith(
      null,
      'shared.baseline.skipped',
      'p1',
      expect.objectContaining({ error: '共享目录扫描失败' }),
    );
  });
});

describe('WorkspaceService.authorizeContainer', () => {
  it('touches the workspace and returns its container name for the assignee', async () => {
    const { service, manager } = setup();

    await expect(service.authorizeContainer(assignee, 'p1', 'h')).resolves.toBe(
      'cowoker-ws-1',
    );
    expect(manager.touch).toHaveBeenCalledWith('p1', 'h');
  });

  it('returns 403 for an unassigned member', async () => {
    const { service, manager } = setup();

    await expect(service.authorizeContainer(member, 'p1', 'h')).rejects.toThrow(/承担者/);
    expect(manager.touch).not.toHaveBeenCalled();
  });

  it('starts the container on the first auth request after a reload', async () => {
    const { service, manager, audit } = setup();
    manager.touch.mockResolvedValueOnce(null);

    await expect(service.authorizeContainer(assignee, 'p1', 'h')).resolves.toBe(
      'cowoker-ws-1',
    );

    expect(manager.open).toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      assignee,
      'workspace.open',
      'p1/h',
      expect.objectContaining({ source: 'auth_request' }),
    );
  });
});

describe('WorkspaceService.ping', () => {
  it('keeps the workspace active while the IDE tab is open', async () => {
    const { service, manager } = setup();

    await expect(service.ping(assignee, 'p1', 'h')).resolves.toEqual({ ok: true });
    expect(manager.touch).toHaveBeenCalledWith('p1', 'h');
  });
});

describe('WorkspaceService file permissions', () => {
  it('lets the owner and admin read but not write', async () => {
    const { service, pool } = setup({ role: 'owner' });
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(pool.dir, { recursive: true });
    writeFileSync(path.join(pool.dir, 'notes.md'), 'hello');

    await expect(service.read(owner, 'p1', 'h', 'notes.md')).resolves.toEqual({
      path: 'notes.md',
      content: 'hello',
    });
    await expect(service.write(owner, 'p1', 'h', 'notes.md', 'changed')).rejects.toThrow(
      /承担者/,
    );
    expect(readFileSync(path.join(pool.dir, 'notes.md'), 'utf8')).toBe('hello');
  });

  it('lets the admin read but not write', async () => {
    const { service, pool } = setup();
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(pool.dir, { recursive: true });
    writeFileSync(path.join(pool.dir, 'notes.md'), 'hello');

    await expect(service.list(admin, 'p1', 'h')).resolves.toMatchObject({
      files: [{ path: 'notes.md' }],
    });
    await expect(service.write(admin, 'p1', 'h', 'notes.md', 'changed')).rejects.toThrow(
      /承担者/,
    );
  });

  it('lets a member read ancestors of a node assigned to them', async () => {
    const ancestorGraph: Graph = {
      nodes: [
        { id: 'up', type: 'agent', deps: [] },
        { id: 'h', type: 'human', deps: ['up'], assigneeId: 'other' },
        { id: 'down', type: 'human', deps: ['h'], assigneeId: 'member' },
      ],
    };
    const { service, pool } = setup({ graph: ancestorGraph, run: null });
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(pool.dir, { recursive: true });
    writeFileSync(path.join(pool.dir, 'notes.md'), 'upstream');

    await expect(service.read(member, 'p1', 'up', 'notes.md')).resolves.toEqual({
      path: 'notes.md',
      content: 'upstream',
    });
    await expect(service.read(member, 'p1', 'h', 'notes.md')).resolves.toMatchObject({
      content: 'upstream',
    });
    await expect(service.read(member, 'p1', 'unrelated', 'notes.md')).rejects.toThrow(
      /无权查看/,
    );
  });

  it('rejects an unassigned member entirely', async () => {
    const { service } = setup();

    await expect(service.list(member, 'p1', 'h')).rejects.toThrow(/无权查看/);
    await expect(service.read(member, 'p1', 'h', 'notes.md')).rejects.toThrow(/无权查看/);
    await expect(service.write(member, 'p1', 'h', 'notes.md', 'x')).rejects.toThrow(
      /承担者/,
    );
  });

  it('lets the assignee edit a human node', async () => {
    const { service, pool } = setup();

    await expect(service.write(assignee, 'p1', 'h', 'notes/plan.md', 'done')).resolves.toEqual({
      ok: true,
    });
    expect(readFileSync(path.join(pool.dir, 'notes', 'plan.md'), 'utf8')).toBe('done');
  });

  it('rejects writes into platform directories', async () => {
    const { service, pool } = setup();

    for (const relativePath of [
      '.rounds/1/x',
      '.cowoker/memory/x',
      '.pi/x',
      '.rounds\\1\\x',
      'notes/.cowoker/memory/x',
    ]) {
      await expect(
        service.write(assignee, 'p1', 'h', relativePath, 'x'),
      ).rejects.toThrow(/平台目录/);
      expect(existsSync(path.join(pool.dir, relativePath.replace(/\\/g, path.sep)))).toBe(
        false,
      );
    }
  });

  it('rejects writes after the node is submitted', async () => {
    const { service } = setup({ run: runRecord('running', 'done') });

    await expect(service.write(assignee, 'p1', 'h', 'notes/plan.md', 'late')).rejects.toThrow(
      /节点未处于 running/,
    );
  });

  it('resolves an active run node after the draft drops it', async () => {
    const { service, pool } = setup();
    pool.nodeMissing = true;

    await expect(service.list(assignee, 'p1', 'h')).resolves.toEqual({ files: [] });
  });

  it('keeps agent node directories read-only', async () => {
    const { service } = setup({ nodeType: 'agent' });

    await expect(service.write(assignee, 'p1', 'h', 'out.md', 'x')).rejects.toThrow(
      /智能体节点目录只读/,
    );
  });
});

describe('WorkspaceService.close', () => {
  it('lets the assignee or an owner stop the container', async () => {
    const { service, manager } = setup({ role: 'owner' });

    await expect(service.close(assignee, 'p1', 'h')).resolves.toEqual({ ok: true });
    await expect(service.close(owner, 'p1', 'h')).resolves.toEqual({ ok: true });
    expect(manager.stop).toHaveBeenCalledWith('p1', 'h', 'closed');
  });
});

describe('WorkspaceService takeover state', () => {
  const takeoverGraph: Graph = {
    nodes: [
      { id: 'a', type: 'agent', deps: [] },
      { id: 'h', type: 'agent', deps: ['a'], assigneeId: 'assignee' },
      { id: 'b', type: 'human', deps: ['h'], assigneeId: 'assignee' },
    ],
  };

  function takeoverRun() {
    const run = runRecord('running', 'running');
    run.state.nodes.h = { ...run.state.nodes.h, type: 'human', assignee: 'member' };
    return run;
  }

  it('uses the effective state node type and assignee over the graph snapshot', async () => {
    const { service, manager } = setup({
      run: takeoverRun(),
      graph: takeoverGraph,
      nodeType: 'agent',
    });

    await expect(service.open(member, 'p1', 'h')).resolves.toMatchObject({
      url: '/workspace/p1/h/',
    });
    expect(manager.open).toHaveBeenCalled();
    await expect(service.write(member, 'p1', 'h', 'notes/plan.md', 'done')).resolves.toEqual({
      ok: true,
    });
    await expect(service.list(member, 'p1', 'h')).resolves.toMatchObject({
      files: [{ path: 'notes/plan.md' }],
    });
  });

  it('rejects the original agent assignee after takeover', async () => {
    const { service, manager } = setup({
      run: takeoverRun(),
      graph: takeoverGraph,
      nodeType: 'agent',
    });

    await expect(service.open(assignee, 'p1', 'h')).rejects.toThrow(/承担者/);
    expect(manager.open).not.toHaveBeenCalled();
  });
});