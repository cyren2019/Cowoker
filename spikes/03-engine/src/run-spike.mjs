import assert from 'node:assert/strict';
import { EngineError, RunStore } from './engine.mjs';

let seq = 0;
const ev = (type, data = {}) => ({ id: `e${++seq}`, type, ...data });
const apply = (store, runId, type, data = {}) => store.apply(runId, ev(type, data));
const node = (id, type, deps = [], branches = null) => ({
  id,
  type,
  deps,
  ...(branches ? { branches } : {}),
});

const linear = {
  nodes: [node('A', 'agent'), node('B', 'human', ['A']), node('C', 'agent', ['B'])],
};

const parallel = {
  nodes: [
    node('A', 'agent'),
    node('B', 'agent', ['A']),
    node('C', 'agent', ['A']),
    node('D', 'human', ['B', 'C']),
  ],
};

const branchPipeline = {
  nodes: [
    node('start', 'agent'),
    node('gate', 'branch', ['start'], ['left', 'right']),
    node('left', 'agent', ['gate']),
    node('right', 'agent', ['gate']),
    node('rightChild', 'agent', ['right']),
    node('join', 'human', ['left', 'right']),
    node('end', 'agent', ['join']),
  ],
};

const returnPipeline = {
  nodes: [
    node('A', 'agent'),
    node('B', 'agent', ['A']),
    node('C', 'agent', ['B']),
    node('R', 'human', ['C']),
    node('D', 'agent'),
  ],
};

const budgetPipeline = {
  nodes: [node('A', 'agent'), node('R', 'human', ['A'])],
};

function driveReturn(store) {
  apply(store, 'r1', 'node.start', { nodeId: 'D' });
  apply(store, 'r1', 'node.done', { nodeId: 'D' });
  apply(store, 'r1', 'node.start', { nodeId: 'A' });
  apply(store, 'r1', 'node.done', { nodeId: 'A' });
  apply(store, 'r1', 'node.start', { nodeId: 'B' });
  apply(store, 'r1', 'node.done', { nodeId: 'B' });
  apply(store, 'r1', 'node.start', { nodeId: 'C' });
  apply(store, 'r1', 'node.done', { nodeId: 'C' });
  apply(store, 'r1', 'node.start', { nodeId: 'R' });
  return apply(store, 'r1', 'node.done', { nodeId: 'R', return: { to: 'A', reason: 'rework' } });
}

const results = [];

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, pass: false, error: error.message });
    console.log(`FAIL ${name}: ${error.message}`);
  }
}

await test('linear: gating, single-flight, completion', () => {
  const store = new RunStore();
  let state = store.start({ runId: 'r1', projectId: 'p1', pipeline: linear });

  assert.equal(state.status, 'running');
  assert.equal(state.nodes.A.status, 'ready');
  assert.equal(state.nodes.B.status, 'blocked');

  state = apply(store, 'r1', 'node.start', { nodeId: 'A' });
  assert.equal(state.nodes.A.status, 'running');
  assert.throws(() => apply(store, 'r1', 'node.start', { nodeId: 'A' }), EngineError);

  state = apply(store, 'r1', 'node.done', { nodeId: 'A' });
  assert.equal(state.nodes.B.status, 'ready');

  apply(store, 'r1', 'node.start', { nodeId: 'B' });
  state = apply(store, 'r1', 'node.done', { nodeId: 'B' });
  assert.equal(state.nodes.C.status, 'ready');

  apply(store, 'r1', 'node.start', { nodeId: 'C' });
  state = apply(store, 'r1', 'node.done', { nodeId: 'C' });
  assert.equal(state.status, 'completed');
  assert.deepEqual(Object.values(state.nodes).map((item) => item.status), ['done', 'done', 'done']);
});

await test('parallel: independent branches, join waits for all', () => {
  const store = new RunStore();
  store.start({ runId: 'r1', projectId: 'p1', pipeline: parallel });

  apply(store, 'r1', 'node.start', { nodeId: 'A' });
  let state = apply(store, 'r1', 'node.done', { nodeId: 'A' });
  assert.equal(state.nodes.B.status, 'ready');
  assert.equal(state.nodes.C.status, 'ready');

  apply(store, 'r1', 'node.start', { nodeId: 'B' });
  apply(store, 'r1', 'node.start', { nodeId: 'C' });
  state = apply(store, 'r1', 'node.done', { nodeId: 'B' });
  assert.equal(state.nodes.D.status, 'blocked');

  state = apply(store, 'r1', 'node.done', { nodeId: 'C' });
  assert.equal(state.nodes.D.status, 'ready');
});

await test('branch: skip non-selected path, join still works', () => {
  const store = new RunStore();
  let state = store.start({ runId: 'r1', projectId: 'p1', pipeline: branchPipeline });

  apply(store, 'r1', 'node.start', { nodeId: 'start' });
  state = apply(store, 'r1', 'node.done', { nodeId: 'start' });
  assert.equal(state.nodes.gate.status, 'ready');

  apply(store, 'r1', 'node.start', { nodeId: 'gate' });
  assert.throws(() => apply(store, 'r1', 'node.done', { nodeId: 'gate' }), EngineError);
  assert.throws(() => apply(store, 'r1', 'node.done', { nodeId: 'gate', selected: 'nope' }), EngineError);

  state = apply(store, 'r1', 'node.done', { nodeId: 'gate', selected: 'left' });
  assert.equal(state.nodes.left.status, 'ready');
  assert.equal(state.nodes.right.status, 'skipped');
  assert.equal(state.nodes.rightChild.status, 'skipped');
  assert.equal(state.nodes.join.status, 'blocked');

  apply(store, 'r1', 'node.start', { nodeId: 'left' });
  state = apply(store, 'r1', 'node.done', { nodeId: 'left' });
  assert.equal(state.nodes.join.status, 'ready');

  apply(store, 'r1', 'node.start', { nodeId: 'join' });
  apply(store, 'r1', 'node.done', { nodeId: 'join' });
  state = store.get('r1');
  assert.equal(state.nodes.end.status, 'ready');

  apply(store, 'r1', 'node.start', { nodeId: 'end' });
  state = apply(store, 'r1', 'node.done', { nodeId: 'end' });
  assert.equal(state.status, 'completed');
});

await test('return: resets target descendants, independent branch stays done', () => {
  const store = new RunStore();
  store.start({ runId: 'r1', projectId: 'p1', pipeline: returnPipeline });

  const state = driveReturn(store);
  assert.equal(state.status, 'running');
  assert.equal(state.round, 2);
  assert.equal(state.nodes.A.status, 'ready');
  assert.equal(state.nodes.B.status, 'blocked');
  assert.equal(state.nodes.C.status, 'blocked');
  assert.equal(state.nodes.R.status, 'blocked');
  assert.equal(state.nodes.D.status, 'done');
  assert.deepEqual(state.returnBudget.A, { count: 1, limit: 3 });
  assert.equal(state.returns.length, 1);
  assert.equal(state.returns[0].to, 'A');
  assert.equal(state.returns[0].round, 2);
});

await test('return: target must be an ancestor', () => {
  const store = new RunStore();
  const pipeline = { nodes: [node('A', 'agent'), node('R', 'human', ['A']), node('D', 'agent')] };
  store.start({ runId: 'r1', projectId: 'p1', pipeline });

  apply(store, 'r1', 'node.start', { nodeId: 'A' });
  apply(store, 'r1', 'node.done', { nodeId: 'A' });
  apply(store, 'r1', 'node.start', { nodeId: 'R' });

  assert.throws(
    () => apply(store, 'r1', 'node.done', { nodeId: 'R', return: { to: 'D', reason: 'x' } }),
    EngineError,
  );
  assert.equal(store.get('r1').nodes.R.status, 'running');

  const state = apply(store, 'r1', 'node.done', { nodeId: 'R', return: { to: 'A', reason: 'ok' } });
  assert.equal(state.nodes.A.status, 'ready');
});

await test('return: budget 3 then awaiting, addRound extends', () => {
  const store = new RunStore();
  store.start({ runId: 'r1', projectId: 'p1', pipeline: budgetPipeline });

  const cycle = () => {
    apply(store, 'r1', 'node.start', { nodeId: 'A' });
    apply(store, 'r1', 'node.done', { nodeId: 'A' });
    apply(store, 'r1', 'node.start', { nodeId: 'R' });
    return apply(store, 'r1', 'node.done', { nodeId: 'R', return: { to: 'A', reason: 'rework' } });
  };

  cycle();
  cycle();
  let state = cycle();
  assert.equal(state.round, 4);
  assert.equal(state.returnBudget.A.count, 3);
  assert.equal(state.status, 'running');

  state = cycle();
  assert.equal(state.status, 'awaiting_decision');
  assert.equal(state.returns.length, 3);
  assert.equal(state.returnBudget.A.count, 3);
  assert.equal(state.pendingReturn.to, 'A');

  state = apply(store, 'r1', 'decision.addRound');
  assert.equal(state.status, 'running');
  assert.equal(state.round, 5);
  assert.equal(state.returnBudget.A.count, 4);
  assert.equal(state.returnBudget.A.limit, 4);
  assert.equal(state.returns.length, 4);
  assert.equal(state.nodes.A.status, 'ready');
  assert.equal(state.nodes.R.status, 'blocked');
});

await test('failure: awaiting, retry resumes', () => {
  const store = new RunStore();
  store.start({
    runId: 'r1',
    projectId: 'p1',
    pipeline: { nodes: [node('A', 'agent'), node('B', 'human', ['A'])] },
  });

  apply(store, 'r1', 'node.start', { nodeId: 'A' });
  let state = apply(store, 'r1', 'node.fail', { nodeId: 'A', error: 'boom' });
  assert.equal(state.status, 'awaiting_decision');
  assert.equal(state.nodes.B.status, 'blocked');

  state = apply(store, 'r1', 'node.retry', { nodeId: 'A' });
  assert.equal(state.status, 'running');
  assert.equal(state.nodes.A.status, 'ready');

  apply(store, 'r1', 'node.start', { nodeId: 'A' });
  state = apply(store, 'r1', 'node.done', { nodeId: 'A' });
  assert.equal(state.nodes.B.status, 'ready');
});

await test('pause: running node finishes, new starts blocked', () => {
  const store = new RunStore();
  store.start({
    runId: 'r1',
    projectId: 'p1',
    pipeline: { nodes: [node('A', 'agent'), node('B', 'human', ['A'])] },
  });

  apply(store, 'r1', 'node.start', { nodeId: 'A' });
  apply(store, 'r1', 'run.pause');
  let state = apply(store, 'r1', 'node.done', { nodeId: 'A' });
  assert.equal(state.status, 'paused');
  assert.equal(state.nodes.B.status, 'ready');

  assert.throws(() => apply(store, 'r1', 'node.start', { nodeId: 'B' }), EngineError);

  state = apply(store, 'r1', 'run.resume');
  assert.equal(state.status, 'running');
  apply(store, 'r1', 'node.start', { nodeId: 'B' });
  assert.equal(store.get('r1').nodes.B.status, 'running');
});

await test('cancel: terminal, nodes cancelled', () => {
  const store = new RunStore();
  store.start({
    runId: 'r1',
    projectId: 'p1',
    pipeline: { nodes: [node('A', 'agent'), node('B', 'human', ['A'])] },
  });

  apply(store, 'r1', 'node.start', { nodeId: 'A' });
  const state = apply(store, 'r1', 'run.cancel');
  assert.equal(state.status, 'cancelled');
  assert.equal(state.nodes.A.status, 'cancelled');
  assert.equal(state.nodes.B.status, 'cancelled');

  assert.throws(() => apply(store, 'r1', 'node.start', { nodeId: 'A' }), EngineError);
  assert.throws(() => apply(store, 'r1', 'run.cancel'), EngineError);
});

await test('one active run per project', () => {
  const store = new RunStore();
  store.start({ runId: 'r1', projectId: 'p1', pipeline: linear });
  assert.throws(() => store.start({ runId: 'r2', projectId: 'p1', pipeline: linear }), EngineError);

  apply(store, 'r1', 'run.cancel');
  const state = store.start({ runId: 'r2', projectId: 'p1', pipeline: linear });
  assert.equal(state.runId, 'r2');
});

await test('idempotent duplicate event', () => {
  const store = new RunStore();
  store.start({ runId: 'r1', projectId: 'p1', pipeline: linear });

  const event = ev('node.start', { nodeId: 'A' });
  const first = store.apply('r1', event);
  const second = store.apply('r1', event);
  assert.equal(second, first);
  assert.equal(store.events.get('r1').length, 1);
});

await test('replay matches incremental state', () => {
  const store = new RunStore();
  store.start({ runId: 'r1', projectId: 'p1', pipeline: returnPipeline });
  driveReturn(store);
  assert.deepEqual(store.replay('r1'), store.get('r1'));
});

await test('return blocked while descendant running', () => {
  const store = new RunStore();
  const pipeline = {
    nodes: [node('A', 'agent'), node('B', 'agent', ['A']), node('X', 'human', ['A'])],
  };
  store.start({ runId: 'r1', projectId: 'p1', pipeline });

  apply(store, 'r1', 'node.start', { nodeId: 'A' });
  apply(store, 'r1', 'node.done', { nodeId: 'A' });
  apply(store, 'r1', 'node.start', { nodeId: 'B' });
  apply(store, 'r1', 'node.start', { nodeId: 'X' });

  assert.throws(
    () => apply(store, 'r1', 'node.done', { nodeId: 'X', return: { to: 'A', reason: 'x' } }),
    EngineError,
  );
  const state = store.get('r1');
  assert.equal(state.nodes.X.status, 'running');
  assert.equal(state.nodes.B.status, 'running');
});

const pass = results.every((result) => result.pass);
console.log(`\n[summary] ${JSON.stringify({ pass, results }, null, 2)}`);
process.exitCode = pass ? 0 : 1;
