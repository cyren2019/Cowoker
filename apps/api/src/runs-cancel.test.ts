import { describe, expect, it, vi } from 'vitest';
import { applyEvent, createRun } from './engine';
import { RunService } from './runs';
import type { AgentRuntime } from './agent-runtime';

const account = {
  id: 'account-1',
  username: 'admin',
  displayName: '系统管理员',
  isAdmin: true,
} as any;

function pipeline() {
  return { nodes: [{ id: 'A', type: 'agent', deps: [] }] };
}

function runningRun() {
  let state = createRun({
    runId: 'run-1',
    projectId: 'p1',
    pipeline: pipeline() as any,
  });
  state = applyEvent(state, { id: 'start-A', type: 'node.start', nodeId: 'A' });
  return {
    id: 'run-1',
    project_id: 'p1',
    pipeline_version_id: 'version-1',
    status: state.status,
    version: 1,
    state,
    pipeline: pipeline(),
    created_by: 'account-1',
    created_at: '2026-12-10T00:00:00.000Z',
  };
}

/**
 * Minimal event-store fake: load returns the current run, applyWithRetry reads
 * and updates the same state through a transaction client.
 */
function serviceWithRun(initial = runningRun()) {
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
  const runtime: AgentRuntime = {
    execute: vi.fn(async () => ({ ok: true as const })),
    shutdown: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
  };
  const service = new RunService(pool as any, projects as any, audit as any, runtime);

  return { service, runtime, audit, projects, getState: () => current.state };
}

describe('RunService.cancelNode', () => {
  it('cancels a running agent node and stops its harness', async () => {
    const { service, runtime, audit, projects, getState } = serviceWithRun();

    const result = await service.cancelNode(account, 'run-1', 'A');

    expect(projects.access).toHaveBeenCalledWith(account, 'p1', true);
    expect(result.state.nodes.A.status).toBe('cancelled');
    expect(result.state.status).toBe('awaiting_decision');
    expect(runtime.cancel).toHaveBeenCalledWith({ runId: 'run-1', nodeId: 'A' });
    expect(audit.record).toHaveBeenCalledWith(
      account,
      'run.node.cancel',
      'run-1',
      expect.objectContaining({ nodeId: 'A', before: 'running', after: 'cancelled' }),
    );
    expect(getState().nodes.A.status).toBe('cancelled');
  });

  it('rejects nodes that are not agent nodes', async () => {
    const { service } = serviceWithRun();

    await expect(service.cancelNode(account, 'run-1', 'missing')).rejects.toThrow(
      /只能取消智能体节点/,
    );
  });

  it('cancels a queued ready node before it starts', async () => {
    const ready = runningRun();
    ready.state = {
      ...ready.state,
      nodes: { ...ready.state.nodes, A: { ...ready.state.nodes.A, status: 'ready' } },
    };
    const { service, runtime } = serviceWithRun(ready);

    const result = await service.cancelNode(account, 'run-1', 'A');

    expect(result.state.nodes.A.status).toBe('cancelled');
    expect(runtime.cancel).toHaveBeenCalledWith({ runId: 'run-1', nodeId: 'A' });
  });

  it('propagates run cancellation to the runtime', async () => {
    const { service, runtime } = serviceWithRun();

    const result = await service.append(account, 'run-1', { type: 'run.cancel' });

    expect(result.state.status).toBe('cancelled');
    expect(runtime.cancel).toHaveBeenCalledWith({ runId: 'run-1' });
  });
});
