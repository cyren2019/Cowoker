import { describe, expect, it } from 'vitest';
import {
  EngineError,
  applyEvent,
  createRun,
  type Pipeline,
  type PipelineNode,
  type RunEvent,
  type RunState,
} from './engine';

const node = (
  id: string,
  type: string,
  deps: string[] = [],
  branches?: string[],
): PipelineNode => ({ id, type, deps, ...(branches ? { branches } : {}) });

let seq = 0;
const ev = (type: string, data: Partial<RunEvent> = {}): RunEvent => ({
  id: `e${++seq}`,
  type,
  ...data,
});

const run = (pipeline: Pipeline): RunState =>
  createRun({ runId: 'r1', projectId: 'p1', pipeline });

const apply = (state: RunState, event: RunEvent): RunState => applyEvent(state, event);

describe('node.assign', () => {
  it('reassigns a ready human node and clears its retryable error', () => {
    let state = run({ nodes: [node('H', 'human')] });
    state = apply(state, ev('node.assign', { nodeId: 'H', assignee: 'member-2' }));

    expect(state.nodes.H).toMatchObject({ assignee: 'member-2', status: 'ready' });
    expect(state.nodes.H.error).toBeUndefined();
    expect(state.nodes.H.retryable).toBeUndefined();
  });

  it('reassigns a running human node and rejects non-human or terminal nodes', () => {
    let state = run({
      nodes: [node('A', 'agent'), node('H', 'human'), node('R', 'human', ['A'])],
    });
    state = apply(state, ev('node.start', { nodeId: 'H' }));
    state = apply(state, ev('node.assign', { nodeId: 'H', assignee: 'member-2' }));
    expect(state.nodes.H.assignee).toBe('member-2');

    expect(() =>
      apply(state, ev('node.assign', { nodeId: 'A', assignee: 'member-2' })),
    ).toThrow(/not a human node/);
    expect(() =>
      apply(state, ev('node.assign', { nodeId: 'R', assignee: 'member-2' })),
    ).toThrow(/not ready or running/);
  });
});

describe('run engine', () => {
  it('gates linear nodes and completes the run', () => {
    let state = run({
      nodes: [node('A', 'agent'), node('B', 'human', ['A']), node('C', 'agent', ['B'])],
    });

    expect(state.nodes.A.status).toBe('ready');
    expect(state.nodes.B.status).toBe('blocked');

    state = apply(state, ev('node.start', { nodeId: 'A' }));
    expect(state.nodes.A.status).toBe('running');
    expect(() => apply(state, ev('node.start', { nodeId: 'A' }))).toThrow(EngineError);

    state = apply(state, ev('node.done', { nodeId: 'A' }));
    expect(state.nodes.B.status).toBe('ready');

    state = apply(state, ev('node.start', { nodeId: 'B' }));
    state = apply(state, ev('node.done', { nodeId: 'B' }));
    expect(state.nodes.C.status).toBe('ready');

    state = apply(state, ev('node.start', { nodeId: 'C' }));
    state = apply(state, ev('node.done', { nodeId: 'C' }));
    expect(state.status).toBe('completed');
  });

  it('skips the non-selected branch and still joins', () => {
    let state = run({
      nodes: [
        node('start', 'agent'),
        node('gate', 'branch', ['start'], ['left', 'right']),
        node('left', 'agent', ['gate']),
        node('right', 'agent', ['gate']),
        node('join', 'human', ['left', 'right']),
      ],
    });

    state = apply(state, ev('node.start', { nodeId: 'start' }));
    state = apply(state, ev('node.done', { nodeId: 'start' }));
    expect(state.nodes.gate.status).toBe('ready');

    state = apply(state, ev('node.start', { nodeId: 'gate' }));
    expect(() => apply(state, ev('node.done', { nodeId: 'gate' }))).toThrow(EngineError);

    state = apply(state, ev('node.done', { nodeId: 'gate', selected: 'left' }));
    expect(state.nodes.left.status).toBe('ready');
    expect(state.nodes.right.status).toBe('skipped');
    expect(state.nodes.join.status).toBe('blocked');

    state = apply(state, ev('node.start', { nodeId: 'left' }));
    state = apply(state, ev('node.done', { nodeId: 'left' }));
    expect(state.nodes.join.status).toBe('ready');
  });

  it('returns to an ancestor, resets descendants, keeps independent branches', () => {
    let state = run({
      nodes: [
        node('A', 'agent'),
        node('B', 'agent', ['A']),
        node('R', 'human', ['B']),
        node('D', 'agent'),
      ],
    });

    state = apply(state, ev('node.start', { nodeId: 'D' }));
    state = apply(state, ev('node.done', { nodeId: 'D' }));
    for (const id of ['A', 'B']) {
      state = apply(state, ev('node.start', { nodeId: id }));
      state = apply(state, ev('node.done', { nodeId: id }));
    }
    state = apply(state, ev('node.start', { nodeId: 'R' }));
    state = apply(
      state,
      ev('node.done', { nodeId: 'R', return: { to: 'A', reason: 'rework' } }),
    );

    expect(state.status).toBe('running');
    expect(state.round).toBe(2);
    expect(state.nodes.A.status).toBe('ready');
    expect(state.nodes.B.status).toBe('blocked');
    expect(state.nodes.R.status).toBe('blocked');
    expect(state.nodes.D.status).toBe('done');
    expect(state.returns).toHaveLength(1);
    expect(state.returnBudget.A).toEqual({ count: 1, limit: 3 });
  });

  it('enters awaiting_decision after the third return and addRound extends it', () => {
    let state = run({ nodes: [node('A', 'agent'), node('R', 'human', ['A'])] });

    const cycle = (): void => {
      state = apply(state, ev('node.start', { nodeId: 'A' }));
      state = apply(state, ev('node.done', { nodeId: 'A' }));
      state = apply(state, ev('node.start', { nodeId: 'R' }));
      state = apply(
        state,
        ev('node.done', { nodeId: 'R', return: { to: 'A', reason: 'rework' } }),
      );
    };

    cycle();
    cycle();
    cycle();
    expect(state.round).toBe(4);
    expect(state.returnBudget.A.count).toBe(3);

    cycle();
    expect(state.status).toBe('awaiting_decision');
    expect(state.pendingReturn?.to).toBe('A');

    state = apply(state, ev('decision.addRound'));
    expect(state.status).toBe('running');
    expect(state.returnBudget.A.limit).toBe(4);
    expect(state.nodes.A.status).toBe('ready');
  });

  it('is idempotent by event id and resumes after a failure', () => {
    let state = run({ nodes: [node('A', 'agent'), node('B', 'human', ['A'])] });

    const start = ev('node.start', { nodeId: 'A' });
    const first = apply(state, start);
    const second = apply(first, start);
    expect(second).toBe(first);

    state = apply(first, ev('node.fail', { nodeId: 'A', error: 'boom' }));
    expect(state.status).toBe('awaiting_decision');
    state = apply(state, ev('node.retry', { nodeId: 'A' }));
    expect(state.status).toBe('running');
    expect(state.nodes.A.status).toBe('ready');
  });

  it('cancels a running agent node and waits for a decision when nothing can progress', () => {
    let state = run({ nodes: [node('A', 'agent'), node('B', 'agent', ['A'])] });

    state = apply(state, ev('node.start', { nodeId: 'A' }));
    state = apply(state, ev('node.cancel', { nodeId: 'A' }));

    expect(state.nodes.A.status).toBe('cancelled');
    expect(state.nodes.B.status).toBe('blocked');
    expect(state.status).toBe('awaiting_decision');
    expect(() => apply(state, ev('node.cancel', { nodeId: 'A' }))).toThrow(EngineError);
  });

  it('cancels a queued ready node before it starts', () => {
    let state = run({ nodes: [node('A', 'agent'), node('B', 'agent', ['A'])] });

    state = apply(state, ev('node.cancel', { nodeId: 'A' }));

    expect(state.nodes.A.status).toBe('cancelled');
    expect(state.nodes.B.status).toBe('blocked');
    expect(state.status).toBe('awaiting_decision');
  });

  it('keeps the run running when a retryable preflight failure can be retried', () => {
    let state = run({ nodes: [node('A', 'agent'), node('B', 'human', ['A'])] });

    state = apply(state, ev('node.start', { nodeId: 'A' }));
    state = apply(
      state,
      ev('node.fail', {
        nodeId: 'A',
        error: '项目未配置模型凭据',
        retryable: true,
      }),
    );

    expect(state.nodes.A.status).toBe('failed');
    expect(state.nodes.A.retryable).toBe(true);
    expect(state.status).toBe('running');

    state = apply(state, ev('node.retry', { nodeId: 'A' }));
    expect(state.nodes.A.status).toBe('ready');
    expect(state.nodes.A.retryable).toBeUndefined();
    expect(state.status).toBe('running');
  });

  describe('tool nodes with external jobs', () => {
    const toolRun = () =>
      run({ nodes: [node('T', 'tool'), node('B', 'agent', ['T'])] });

    it('waits on an accepted job and completes when polling reports done', () => {
      let state = toolRun();

      state = apply(state, ev('node.start', { nodeId: 'T' }));
      state = apply(state, ev('node.external', { nodeId: 'T', jobId: 'job-1' }));
      expect(state.nodes.T.status).toBe('waiting_external');
      expect(state.nodes.T.jobId).toBe('job-1');
      expect(state.status).toBe('running');

      state = apply(state, ev('node.done', { nodeId: 'T', result: { speed: 12 } }));
      expect(state.nodes.T.status).toBe('done');
      expect(state.nodes.T.jobId).toBeUndefined();
      expect(state.nodes.T.result).toEqual({ speed: 12 });
      expect(state.nodes.B.status).toBe('ready');
    });

    it('keeps the run running while an external job is pending', () => {
      let state = run({ nodes: [node('T', 'tool'), node('X', 'agent')] });
      state = apply(state, ev('node.start', { nodeId: 'T' }));
      state = apply(state, ev('node.external', { nodeId: 'T', jobId: 'job-1' }));

      // An independent failure leaves no other progress, but the pending job
      // still counts as progress, so the run waits rather than asking for a decision.
      state = apply(state, ev('node.start', { nodeId: 'X' }));
      state = apply(state, ev('node.fail', { nodeId: 'X', error: 'unreachable' }));
      expect(state.nodes.X.status).toBe('failed');
      expect(state.status).toBe('running');
    });

    it('fails a waiting job with a readable error and retries cleanly', () => {
      let state = toolRun();
      state = apply(state, ev('node.start', { nodeId: 'T' }));
      state = apply(state, ev('node.external', { nodeId: 'T', jobId: 'job-1' }));

      state = apply(
        state,
        ev('node.fail', { nodeId: 'T', error: '外部作业超时：job-1' }),
      );
      expect(state.nodes.T.status).toBe('failed');
      expect(state.nodes.T.error).toBe('外部作业超时：job-1');
      expect(state.nodes.T.jobId).toBeUndefined();
      expect(state.status).toBe('awaiting_decision');

      state = apply(state, ev('node.retry', { nodeId: 'T' }));
      expect(state.nodes.T.status).toBe('ready');
      expect(state.status).toBe('running');
    });

    it('cancels a waiting external job', () => {
      let state = toolRun();
      state = apply(state, ev('node.start', { nodeId: 'T' }));
      state = apply(state, ev('node.external', { nodeId: 'T', jobId: 'job-1' }));

      state = apply(state, ev('node.cancel', { nodeId: 'T' }));
      expect(state.nodes.T.status).toBe('cancelled');
      expect(state.status).toBe('awaiting_decision');
    });

    it('clears an external job when a return resets the node', () => {
      let state = run({
        nodes: [node('A', 'agent'), node('T', 'tool', ['A']), node('R', 'human', ['T'])],
      });
      state = apply(state, ev('node.start', { nodeId: 'A' }));
      state = apply(state, ev('node.done', { nodeId: 'A' }));
      state = apply(state, ev('node.start', { nodeId: 'T' }));
      state = apply(state, ev('node.external', { nodeId: 'T', jobId: 'job-1' }));
      state = apply(state, ev('node.done', { nodeId: 'T' }));
      state = apply(state, ev('node.start', { nodeId: 'R' }));
      state = apply(
        state,
        ev('node.done', { nodeId: 'R', return: { to: 'T', reason: 'rerun' } }),
      );

      expect(state.nodes.T.status).toBe('ready');
      expect(state.nodes.T.jobId).toBeUndefined();
      expect(state.nodes.T.result).toBeUndefined();
    });
  });
});
