import { describe, expect, it, vi } from 'vitest';
import type { AgentRuntime } from './agent-runtime';
import type { ContainerRunner } from './container-runner';
import { createRun } from './engine';
import { RunCoordinator } from './runs';

function readyState(runId: string, projectId: string, nodes: any[]): any {
  return createRun({ runId, projectId, pipeline: { nodes } as any });
}

function coordinatorWith(rows: any[]) {
  const pool = {
    query: vi.fn(async () => ({ rows })),
  };
  const runs = {
    appendSystem: vi.fn(async () => readyState('r1', 'p1', [])),
    recordUsage: vi.fn(async () => {}),
  };
  const runtime: AgentRuntime = {
    execute: vi.fn(async () => ({ ok: true as const })),
    shutdown: vi.fn(async () => {}),
  };
  const runner = {} as ContainerRunner;
  const audit = { record: vi.fn(async () => {}) };
  return new RunCoordinator(pool as any, runs as any, runtime, runner, audit as any);
}

describe('RunCoordinator.queueSnapshot', () => {
  it('reports effective pools, limits and positions for the requested run', async () => {
    const pipeline = {
      nodes: [
        { id: 'A', type: 'agent', deps: [] },
        { id: 'T', type: 'tool', deps: [] },
        { id: 'B', type: 'branch', deps: [], mode: 'agent', prompt: '判断', model: 'deepseek/deepseek-flash', resultSchema: { type: 'object' }, branches: ['P', 'Q'], branchMap: { pass: 'P', fail: 'Q' } },
        { id: 'P', type: 'agent', deps: ['B'] },
        { id: 'Q', type: 'agent', deps: ['B'] },
        { id: 'F', type: 'branch', deps: [], mode: 'formula', branches: ['R', 'S'], branchMap: { pass: 'R', fail: 'S' } },
        { id: 'R', type: 'agent', deps: ['F'] },
        { id: 'S', type: 'agent', deps: ['F'] },
        { id: 'H', type: 'human', deps: [], assigneeId: 'member' },
      ],
    };
    const rows = [
      {
        id: 'r1',
        project_id: 'p1',
        state: readyState('r1', 'p1', pipeline.nodes),
        pipeline,
      },
      {
        id: 'r2',
        project_id: 'p2',
        state: readyState('r2', 'p2', [
          { id: 'A', type: 'agent', deps: [] },
          { id: 'X', type: 'tool', deps: [] },
        ]),
        pipeline: {
          nodes: [
            { id: 'A', type: 'agent', deps: [] },
            { id: 'X', type: 'tool', deps: [] },
          ],
        },
      },
    ];

    const snapshot = await coordinatorWith(rows).queueSnapshot('p1', 'r1');

    expect(snapshot.agent).toEqual({
      global: 4,
      project: 2,
      activeGlobal: 0,
      activeProject: 0,
    });
    expect(snapshot.tool).toEqual({ global: 8, active: 0 });
    expect(snapshot.nodes).toEqual({
      A: { kind: 'agent', position: 1, pending: true },
      B: { kind: 'agent', position: 2, pending: true },
      T: { kind: 'tool', position: 1, pending: true },
    });
    // Formula branches and human nodes do not queue; other runs stay out.
    expect(snapshot.nodes).not.toHaveProperty('F');
    expect(snapshot.nodes).not.toHaveProperty('H');
    expect(snapshot.nodes).not.toHaveProperty('X');
  });
});