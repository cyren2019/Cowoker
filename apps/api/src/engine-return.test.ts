import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ancestorsOf,
  applyEvent,
  createRun,
  descendantsOf,
  EngineError,
  type PipelineNode,
} from './engine';

const node = (id: string, type: string, deps: string[] = []): PipelineNode => ({
  id,
  type,
  deps,
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('return budget configuration', () => {
  it('seeds every node with the default limit of 3', () => {
    const state = createRun({
      runId: 'r1',
      projectId: 'p1',
      pipeline: { nodes: [node('A', 'agent'), node('B', 'human', ['A'])] },
    });

    expect(state.returnBudget).toEqual({
      A: { count: 0, limit: 3 },
      B: { count: 0, limit: 3 },
    });
  });

  it('seeds the node returnLimit when the graph declares one', () => {
    const state = createRun({
      runId: 'r1',
      projectId: 'p1',
      pipeline: { nodes: [{ ...node('A', 'agent'), returnLimit: 1 }] },
    });

    expect(state.returnBudget.A).toEqual({ count: 0, limit: 1 });
  });

  it('falls back to RETURN_BUDGET_LIMIT when the node has no override', () => {
    vi.stubEnv('RETURN_BUDGET_LIMIT', '5');
    const state = createRun({
      runId: 'r1',
      projectId: 'p1',
      pipeline: { nodes: [{ ...node('A', 'agent'), returnLimit: 2 }, node('B', 'agent')] },
    });

    expect(state.returnBudget.A.limit).toBe(2);
    expect(state.returnBudget.B.limit).toBe(5);
  });

  it('applies RETURN_BUDGET_LIMIT to a legacy stored state missing a budget entry', () => {
    vi.stubEnv('RETURN_BUDGET_LIMIT', '2');
    let state = createRun({
      runId: 'r1',
      projectId: 'p1',
      pipeline: { nodes: [node('A', 'agent'), node('R', 'human', ['A'])] },
    });
    // Older states may lack the derived per-target budget; the engine must
    // fall back to the same configured default as a fresh run.
    const legacy = JSON.parse(JSON.stringify(state)) as typeof state;
    delete legacy.returnBudget.A;

    state = applyEvent(legacy, { id: 'start-A', type: 'node.start', nodeId: 'A' });
    state = applyEvent(state, { id: 'done-A', type: 'node.done', nodeId: 'A' });
    state = applyEvent(state, { id: 'start-R', type: 'node.start', nodeId: 'R' });
    state = applyEvent(state, {
      id: 'return-R',
      type: 'node.done',
      nodeId: 'R',
      return: { to: 'A', reason: 'rework' },
    });

    expect(state.returnBudget.A).toEqual({ count: 1, limit: 2 });
  });

  it('rejects a non-positive or non-integer returnLimit', () => {
    for (const returnLimit of [0, -1, 1.5, '2']) {
      expect(() =>
        createRun({
          runId: 'r1',
          projectId: 'p1',
          pipeline: { nodes: [{ ...node('A', 'agent'), returnLimit } as PipelineNode] },
        }),
      ).toThrow(EngineError);
    }
  });

  it('enters awaiting_decision on the configured limit and addRound extends it', () => {
    let state = createRun({
      runId: 'r1',
      projectId: 'p1',
      pipeline: {
        nodes: [{ ...node('A', 'agent'), returnLimit: 1 }, node('R', 'human', ['A'])],
      },
    });

    const cycle = (): void => {
      state = applyEvent(state, { id: `start-A-${state.round}`, type: 'node.start', nodeId: 'A' });
      state = applyEvent(state, { id: `done-A-${state.round}`, type: 'node.done', nodeId: 'A' });
      state = applyEvent(state, { id: `start-R-${state.round}`, type: 'node.start', nodeId: 'R' });
      state = applyEvent(state, {
        id: `return-${state.round}`,
        type: 'node.done',
        nodeId: 'R',
        return: { to: 'A', reason: 'rework' },
      });
    };

    cycle();
    expect(state.round).toBe(2);
    expect(state.returnBudget.A).toEqual({ count: 1, limit: 1 });

    cycle();
    expect(state.status).toBe('awaiting_decision');
    expect(state.pendingReturn).toEqual({ from: 'R', to: 'A', reason: 'rework' });
    expect(state.round).toBe(2);

    state = applyEvent(state, { id: 'add-round', type: 'decision.addRound' });
    expect(state.status).toBe('running');
    expect(state.round).toBe(3);
    expect(state.returnBudget.A).toEqual({ count: 2, limit: 2 });
  });
});

describe('graph walk helpers', () => {
  const pipeline = {
    nodes: [
      node('A', 'agent'),
      node('B', 'agent', ['A']),
      node('R', 'human', ['B']),
      node('C', 'agent', ['A']),
      node('D', 'agent'),
    ],
  };

  it('lists the target and all of its descendants', () => {
    const state = createRun({ runId: 'r1', projectId: 'p1', pipeline });
    expect([...descendantsOf(state, 'A')].sort()).toEqual(['A', 'B', 'C', 'R']);
    expect([...descendantsOf(state, 'R')].sort()).toEqual(['R']);
    expect([...descendantsOf(state, 'D')].sort()).toEqual(['D']);
  });

  it('lists only ancestors, nearest first is not required', () => {
    const state = createRun({ runId: 'r1', projectId: 'p1', pipeline });
    expect([...ancestorsOf(state, 'R')].sort()).toEqual(['A', 'B']);
    expect([...ancestorsOf(state, 'A')].sort()).toEqual([]);
  });
});