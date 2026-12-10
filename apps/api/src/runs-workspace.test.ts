import { describe, expect, it, vi } from 'vitest';
import { applyEvent, createRun } from './engine';
import { RunService } from './runs';
import type { WorkspaceContainers } from './workspace-runtime';

const account = {
  id: 'account-1',
  username: 'worker',
  displayName: '承担者',
  isAdmin: false,
};

const pipeline = {
  nodes: [{ id: 'H', type: 'human', deps: [], assigneeId: 'account-1' }],
};

function runRecord(status: 'running' | 'paused' = 'running') {
  const pipelineGraph = pipeline as any;
  let state = createRun({ runId: 'run-1', projectId: 'p1', pipeline: pipelineGraph });
  state = applyEvent(state, { id: 'start-H', type: 'node.start', nodeId: 'H' });
  if (status === 'paused') {
    state = { ...state, status: 'paused' };
  }
  return {
    id: 'run-1',
    project_id: 'p1',
    pipeline_version_id: 'version-1',
    status: state.status,
    version: 1,
    state,
    pipeline: pipelineGraph,
    created_by: 'owner',
    created_at: '2026-12-10T00:00:00.000Z',
  };
}

function setup(initial = runRecord()) {
  let current = initial;
  const client = {
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql.includes('select state, version')) {
        return { rows: [{ state: current.state, version: current.version }], rowCount: 1 };
      }
      if (sql.includes('insert into run_events')) {
        return { rows: [{ seq: 1 }], rowCount: 1 };
      }
      if (sql.includes('update runs')) {
        const next = JSON.parse(String(values?.[0]));
        current = { ...current, state: next, status: next.status, version: current.version + 1 };
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }),
    release: vi.fn(),
  };
  const pool = {
    connect: vi.fn(async () => client),
    query: vi.fn(async (sql: string) => {
      if (sql.includes('from runs where id')) return { rows: [current] };
      return { rows: [] };
    }),
  };
  const projects = { access: vi.fn(async () => ({})) };
  const audit = { record: vi.fn(async () => {}) };
  const workspaces = {
    open: vi.fn(),
    touch: vi.fn(),
    stop: vi.fn(async () => true),
    stopAllForProject: vi.fn(async () => 1),
    reap: vi.fn(),
    recover: vi.fn(),
    shutdown: vi.fn(),
    list: vi.fn(),
  } satisfies WorkspaceContainers;

  const service = new RunService(
    pool as any,
    projects as any,
    audit as any,
    undefined,
    workspaces as any,
  );
  return { service, workspaces, audit, client };
}

describe('human submit stops the workspace container', () => {
  it('stops the container immediately after a successful submit', async () => {
    const { service, workspaces } = setup();

    const result = await service.humanAction(account, 'run-1', 'H', 'submit', 'done');

    expect(result.state.nodes.H.status).toBe('done');
    expect(workspaces.stop).toHaveBeenCalledWith('p1', 'H', 'submitted');
  });

  it('still stops the container when the node was already submitted', async () => {
    const submitted = runRecord();
    submitted.state = {
      ...submitted.state,
      nodes: { ...submitted.state.nodes, H: { ...submitted.state.nodes.H, status: 'done' } },
    };
    const { service, workspaces } = setup(submitted);

    await service.humanAction(account, 'run-1', 'H', 'submit');

    expect(workspaces.stop).toHaveBeenCalledWith('p1', 'H', 'submitted');
  });

  it('does not stop the container when submit is rejected', async () => {
    const blocked = runRecord();
    blocked.state = {
      ...blocked.state,
      nodes: { ...blocked.state.nodes, H: { ...blocked.state.nodes.H, status: 'blocked' } },
    };
    const { service, workspaces } = setup(blocked);

    await expect(service.humanAction(account, 'run-1', 'H', 'submit')).rejects.toThrow();
    expect(workspaces.stop).not.toHaveBeenCalled();
  });
});

describe('run cancellation stops project workspaces', () => {
  it('stops workspaces after run.cancel', async () => {
    const { service, workspaces } = setup();

    await service.append(account, 'run-1', { type: 'run.cancel' });

    expect(workspaces.stopAllForProject).toHaveBeenCalledWith('p1', 'run-cancelled');
  });
});