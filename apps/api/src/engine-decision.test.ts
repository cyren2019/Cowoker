import { describe, expect, it } from 'vitest';
import {
  EngineError,
  applyEvent,
  createRun,
  type PipelineNode,
  type RunEvent,
  type RunState,
} from './engine';

const node = (id: string, type: string, deps: string[] = []): PipelineNode => ({
  id,
  type,
  deps,
});

let seq = 0;
const ev = (type: string, data: Partial<RunEvent> = {}): RunEvent => ({
  id: `d${++seq}`,
  type,
  ...data,
});

const run = (nodes: PipelineNode[]): RunState =>
  createRun({ runId: 'r1', projectId: 'p1', pipeline: { nodes } });

/** Fail the first attempt of an agent node so the run needs a decision. */
function failedAgent(nodes: PipelineNode[], nodeId = 'A'): RunState {
  let state = run(nodes);
  state = applyEvent(state, ev('node.start', { nodeId }));
  state = applyEvent(state, ev('node.fail', { nodeId, error: '会话异常' }));
  return state;
}

describe('decision.takeover', () => {
  it('turns an awaiting-decision agent node into an assigned human node and resumes', () => {
    let state = failedAgent([node('A', 'agent')]);
    expect(state.status).toBe('awaiting_decision');
    expect(state.nodes.A.status).toBe('failed');
    expect(state.nodes.A.error).toBe('会话异常');

    state = applyEvent(
      state,
      ev('decision.takeover', { nodeId: 'A', assignee: 'member-1', by: 'owner-1' }),
    );

    expect(state.status).toBe('running');
    expect(state.pendingReturn).toBeNull();
    expect(state.nodes.A).toMatchObject({
      id: 'A',
      type: 'human',
      assignee: 'member-1',
      status: 'ready',
      takeover: { fromType: 'agent', by: 'owner-1' },
    });
    expect(typeof state.nodes.A.takeover?.at).toBe('string');
    expect(state.nodes.A.error).toBeUndefined();
    expect(state.nodes.A.retryable).toBeUndefined();
    expect(state.nodes.A.jobId).toBeUndefined();

    // The taken-over human node finishes the run through the human path.
    state = applyEvent(state, ev('node.start', { nodeId: 'A' }));
    expect(state.nodes.A.status).toBe('running');
    state = applyEvent(state, ev('node.done', { nodeId: 'A' }));
    expect(state.nodes.A.status).toBe('done');
    expect(state.status).toBe('completed');
  });

  it('rejects a run that is not awaiting a decision', () => {
    const state = run([node('A', 'agent')]);
    expect(() =>
      applyEvent(state, ev('decision.takeover', { nodeId: 'A', assignee: 'member-1' })),
    ).toThrow(EngineError);
  });

  it('only takes over agent nodes', () => {
    const state = failedAgent([node('A', 'agent'), node('H', 'human', ['A'])]);
    expect(state.status).toBe('awaiting_decision');
    expect(state.nodes.H.status).toBe('blocked');

    expect(() =>
      applyEvent(state, ev('decision.takeover', { nodeId: 'H', assignee: 'member-1' })),
    ).toThrow(/not an agent node/);
  });

  it('requires an assignee', () => {
    const state = failedAgent([node('A', 'agent')]);
    expect(() => applyEvent(state, ev('decision.takeover', { nodeId: 'A' }))).toThrow(
      /assignee required/,
    );
  });

  it('leaves a taken-over node blocked when its dependencies are unfinished', () => {
    let state = failedAgent([node('A', 'agent'), node('B', 'agent', ['A'])]);
    expect(state.status).toBe('awaiting_decision');

    state = applyEvent(state, ev('decision.takeover', { nodeId: 'B', assignee: 'member-1' }));

    expect(state.nodes.B).toMatchObject({ type: 'human', assignee: 'member-1', status: 'blocked' });
  });

  it('is backward-compatible with stored states that have no assignee field', () => {
    const initial = run([node('A', 'agent')]);
    const stored = JSON.parse(JSON.stringify(initial)) as RunState;
    expect(stored.nodes.A.assignee).toBeUndefined();

    let state = applyEvent(stored, ev('node.start', { nodeId: 'A' }));
    state = applyEvent(state, ev('node.fail', { nodeId: 'A', error: 'boom' }));
    state = applyEvent(state, ev('decision.takeover', { nodeId: 'A', assignee: 'member-1' }));

    expect(state.nodes.A.assignee).toBe('member-1');
    expect(JSON.parse(JSON.stringify(state)).nodes.A.assignee).toBe('member-1');
  });
});