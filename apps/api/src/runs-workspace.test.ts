import { ConflictException } from '@nestjs/common';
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

function setup(
  initial = runRecord(),
  changes: { hasBaseline: boolean; files: string[]; capturedAt: string | null } = {
    hasBaseline: true,
    files: [],
    capturedAt: '2026-12-10T00:00:00.000Z',
  },
) {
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

  const shared = {
    changes: vi.fn(async () => changes),
    recordBaseline: vi.fn(async () => ({ files: 0, capturedAt: '' })),
  };

  const service = new RunService(
    pool as any,
    projects as any,
    audit as any,
    undefined,
    workspaces as any,
    shared as any,
  );
  return { service, workspaces, audit, client, shared };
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

describe('human submit checks the shared directory baseline', () => {
  const changed = {
    hasBaseline: true,
    files: ['spec.md'],
    capturedAt: '2026-12-10T00:00:00.000Z',
  };

  it('asks for confirmation instead of submitting when the shared directory changed', async () => {
    const { service, workspaces, audit } = setup(runRecord(), changed);

    const error = await service
      .humanAction(account, 'run-1', 'H', 'submit', 'done')
      .catch((caught) => caught);

    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getResponse()).toMatchObject({ files: ['spec.md'] });
    expect(workspaces.stop).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalledWith(
      account,
      'shared.conflict.confirmed',
      expect.anything(),
      expect.anything(),
    );
  });

  it('submits and audits the confirmation once the member acknowledges the changes', async () => {
    const { service, workspaces, audit } = setup(runRecord(), changed);

    const result = await service.humanAction(account, 'run-1', 'H', 'submit', 'done', {
      confirmSharedChanges: true,
    });

    expect(result.state.nodes.H.status).toBe('done');
    expect(audit.record).toHaveBeenCalledWith(
      account,
      'shared.conflict.confirmed',
      'p1/H',
      expect.objectContaining({ files: ['spec.md'] }),
    );
    expect(workspaces.stop).toHaveBeenCalledWith('p1', 'H', 'submitted');
  });

  it('does not ask for confirmation when the shared directory is unchanged', async () => {
    const { service, audit } = setup(runRecord(), {
      hasBaseline: true,
      files: [],
      capturedAt: '2026-12-10T00:00:00.000Z',
    });

    const result = await service.humanAction(account, 'run-1', 'H', 'submit', 'done');

    expect(result.state.nodes.H.status).toBe('done');
    expect(audit.record).not.toHaveBeenCalledWith(
      account,
      'shared.conflict.confirmed',
      expect.anything(),
      expect.anything(),
    );
  });

  it('lets the submit through when the scan cannot run', async () => {
    const { service, shared, audit } = setup(runRecord(), changed);
    shared.changes.mockRejectedValueOnce(new Error('共享目录文件数超过扫描上限（2000）'));

    const result = await service.humanAction(account, 'run-1', 'H', 'submit', 'done');

    expect(result.state.nodes.H.status).toBe('done');
    expect(audit.record).toHaveBeenCalledWith(
      null,
      'shared.scan.skipped',
      'p1/H',
      expect.objectContaining({ error: expect.stringContaining('扫描上限') }),
    );
  });
});

describe('run cancellation stops project workspaces', () => {
  it('stops workspaces after run.cancel', async () => {
    const { service, workspaces } = setup();

    await service.append(account, 'run-1', { type: 'run.cancel' });

    expect(workspaces.stopAllForProject).toHaveBeenCalledWith('p1', 'run-cancelled');
  });
});