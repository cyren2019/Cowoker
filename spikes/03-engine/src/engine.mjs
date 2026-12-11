export class EngineError extends Error {}

const ACTIVE = new Set(['running', 'paused', 'awaiting_decision']);

function ensure(condition, message) {
  if (!condition) throw new EngineError(message);
}

function buildIndex(pipeline) {
  ensure(pipeline && Array.isArray(pipeline.nodes) && pipeline.nodes.length > 0, 'pipeline needs nodes');
  const index = new Map();

  for (const node of pipeline.nodes) {
    ensure(!index.has(node.id), `duplicate node: ${node.id}`);
    index.set(node.id, {
      id: node.id,
      type: node.type,
      deps: [...(node.deps || [])],
      branches: node.branches ? [...node.branches] : [],
    });
  }

  for (const node of index.values()) {
    for (const dep of node.deps) {
      ensure(index.has(dep), `unknown dep ${dep} for ${node.id}`);
    }
    if (node.type === 'branch') {
      ensure(node.branches.length >= 2, `branch ${node.id} needs at least two targets`);
      for (const target of node.branches) {
        ensure(index.has(target), `unknown branch target ${target}`);
        ensure(index.get(target).deps.includes(node.id), `branch target ${target} must depend on ${node.id}`);
        ensure(index.get(target).deps.length === 1, `branch target ${target} must only depend on ${node.id}`);
      }
    } else {
      ensure(node.branches.length === 0, `non-branch ${node.id} has branches`);
    }
  }

  const visiting = new Set();
  const visited = new Set();
  const visit = (id) => {
    if (visiting.has(id)) throw new EngineError(`cycle at ${id}`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of index.get(id).deps) visit(dep);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of index.keys()) visit(id);

  return index;
}

function getNode(state, nodeId) {
  const node = state.nodes[nodeId];
  ensure(node, `unknown node: ${nodeId}`);
  return node;
}

function childrenMap(state) {
  const children = new Map();
  for (const node of Object.values(state.nodes)) {
    for (const dep of node.deps) {
      if (!children.has(dep)) children.set(dep, []);
      children.get(dep).push(node.id);
    }
  }
  return children;
}

function descendantsOf(state, nodeId) {
  const children = childrenMap(state);
  const seen = new Set([nodeId]);
  const stack = [nodeId];
  while (stack.length) {
    const current = stack.pop();
    for (const child of children.get(current) || []) {
      if (!seen.has(child)) {
        seen.add(child);
        stack.push(child);
      }
    }
  }
  return seen;
}

function ancestorsOf(state, nodeId) {
  const seen = new Set();
  const stack = [...state.nodes[nodeId].deps];
  while (stack.length) {
    const current = stack.pop();
    if (seen.has(current)) continue;
    seen.add(current);
    stack.push(...state.nodes[current].deps);
  }
  return seen;
}

function recompute(state) {
  const nodes = Object.values(state.nodes);
  let changed = true;
  let guard = 0;

  while (changed && guard <= nodes.length + 1) {
    changed = false;
    guard += 1;
    for (const node of nodes) {
      if (node.status !== 'blocked' && node.status !== 'ready') continue;
      const depStatuses = node.deps.map((dep) => state.nodes[dep].status);
      let next = 'blocked';
      if (node.deps.length === 0) {
        next = 'ready';
      } else if (depStatuses.every((status) => status === 'done' || status === 'skipped')) {
        next = depStatuses.every((status) => status === 'skipped') ? 'skipped' : 'ready';
      }
      if (next !== node.status) {
        node.status = next;
        changed = true;
      }
    }
  }

  updateRun(state);
}

function updateRun(state) {
  if (state.pendingReturn) {
    state.status = 'awaiting_decision';
    return;
  }
  if (state.status === 'completed' || state.status === 'cancelled') return;

  const nodes = Object.values(state.nodes);
  if (nodes.every((node) => node.status === 'done' || node.status === 'skipped')) {
    state.status = 'completed';
    return;
  }
  if (state.status !== 'running') return;

  const progressing = nodes.some((node) => node.status === 'ready' || node.status === 'running');
  const stuck = nodes.some((node) => node.status === 'failed');
  if (!progressing && stuck) state.status = 'awaiting_decision';
}

function applyReturn(state, fromId, toId, reason) {
  const budget = state.returnBudget[toId] || { count: 0, limit: 3 };
  budget.count += 1;
  state.returnBudget[toId] = budget;

  state.round += 1;
  state.returns.push({ round: state.round, from: fromId, to: toId, reason: reason || '' });

  for (const id of descendantsOf(state, toId)) {
    const node = state.nodes[id];
    node.status = 'blocked';
    node.attempt = 0;
    node.round = state.round;
    node.selected = null;
    delete node.error;
  }
}

function processReturn(state, fromId, toId, reason) {
  ensure(toId, 'return.to required');
  ensure(ancestorsOf(state, fromId).has(toId), `return target ${toId} is not an ancestor of ${fromId}`);

  for (const id of descendantsOf(state, toId)) {
    ensure(
      state.nodes[id].status !== 'running',
      `descendant ${id} is running; stop it before returning`,
    );
  }

  const budget = state.returnBudget[toId] || { count: 0, limit: 3 };
  if (budget.count >= budget.limit) {
    state.pendingReturn = { from: fromId, to: toId, reason: reason || '' };
    state.status = 'awaiting_decision';
    return;
  }

  applyReturn(state, fromId, toId, reason);
}

function nodeDone(state, event) {
  const node = getNode(state, event.nodeId);
  ensure(node.status === 'running', `node ${node.id} is ${node.status}, not running`);
  ensure(!(event.selected && event.return), 'selected and return are exclusive');
  ensure(event.selected || event.return || node.type !== 'branch', `branch ${node.id} needs selected or return`);

  if (node.type === 'branch' && event.selected) {
    ensure(node.branches.includes(event.selected), `invalid branch target ${event.selected}`);
  }
  if (node.type !== 'branch') {
    ensure(!event.selected, `node ${node.id} is not a branch`);
  }

  node.status = 'done';

  if (node.type === 'branch' && event.selected) {
    node.selected = event.selected;
    for (const target of node.branches) {
      if (target === event.selected) continue;
      const other = state.nodes[target];
      ensure(
        other.status === 'blocked' || other.status === 'ready',
        `branch target ${target} is ${other.status}`,
      );
      other.status = 'skipped';
    }
  }

  if (event.return) {
    processReturn(state, node.id, event.return.to, event.return.reason);
  }
}

function mutate(state, event) {
  switch (event.type) {
    case 'run.pause': {
      ensure(state.status === 'running', `cannot pause ${state.status}`);
      state.status = 'paused';
      return;
    }
    case 'run.resume': {
      ensure(state.status === 'paused', `cannot resume ${state.status}`);
      state.status = 'running';
      return;
    }
    case 'run.cancel': {
      ensure(state.status !== 'completed' && state.status !== 'cancelled', `cannot cancel ${state.status}`);
      state.status = 'cancelled';
      state.pendingReturn = null;
      for (const node of Object.values(state.nodes)) {
        if (node.status !== 'done' && node.status !== 'skipped' && node.status !== 'cancelled') {
          node.status = 'cancelled';
        }
      }
      return;
    }
    case 'node.start': {
      ensure(state.status === 'running', `cannot start while ${state.status}`);
      const node = getNode(state, event.nodeId);
      ensure(node.status === 'ready', `node ${node.id} is ${node.status}, not ready`);
      node.status = 'running';
      node.attempt += 1;
      return;
    }
    case 'node.done':
      nodeDone(state, event);
      return;
    case 'node.fail': {
      const node = getNode(state, event.nodeId);
      ensure(node.status === 'running', `node ${node.id} is ${node.status}, not running`);
      node.status = 'failed';
      node.error = event.error || 'failed';
      return;
    }
    case 'node.retry': {
      const node = getNode(state, event.nodeId);
      ensure(node.status === 'failed', `node ${node.id} is ${node.status}, not failed`);
      ensure(
        node.deps.every((dep) => ['done', 'skipped'].includes(state.nodes[dep].status)),
        `node ${node.id} deps are not satisfied`,
      );
      node.status = 'ready';
      delete node.error;
      if (state.status === 'awaiting_decision' && !state.pendingReturn) state.status = 'running';
      return;
    }
    case 'decision.addRound': {
      ensure(state.status === 'awaiting_decision', `cannot add round while ${state.status}`);
      ensure(state.pendingReturn, 'no pending return');
      const pending = state.pendingReturn;
      const budget = state.returnBudget[pending.to] || { count: 0, limit: 3 };
      budget.limit += 1;
      state.returnBudget[pending.to] = budget;
      state.status = 'running';
      state.pendingReturn = null;
      applyReturn(state, pending.from, pending.to, pending.reason);
      return;
    }
    default:
      throw new EngineError(`unknown event: ${event.type}`);
  }
}

export function createRun({ runId, projectId, pipeline }) {
  const index = buildIndex(pipeline);
  const nodes = {};

  for (const node of index.values()) {
    nodes[node.id] = {
      id: node.id,
      type: node.type,
      deps: [...node.deps],
      branches: [...node.branches],
      status: 'blocked',
      attempt: 0,
      round: 1,
      selected: null,
    };
  }

  const state = {
    runId,
    projectId,
    status: 'running',
    round: 1,
    nodes,
    returnBudget: {},
    returns: [],
    pendingReturn: null,
    appliedEvents: [],
  };

  recompute(state);
  return state;
}

export function applyEvent(state, event) {
  ensure(event && event.id, 'event.id required');
  if (state.appliedEvents.includes(event.id)) return state;

  const next = structuredClone(state);
  mutate(next, event);
  recompute(next);
  next.appliedEvents.push(event.id);
  return next;
}

export class RunStore {
  constructor() {
    this.runs = new Map();
    this.initial = new Map();
    this.events = new Map();
  }

  start({ runId, projectId, pipeline }) {
    for (const run of this.runs.values()) {
      if (run.projectId === projectId && ACTIVE.has(run.status)) {
        throw new EngineError(`project ${projectId} already has active run ${run.runId}`);
      }
    }

    const state = createRun({ runId, projectId, pipeline });
    this.runs.set(runId, state);
    this.initial.set(runId, { runId, projectId, pipeline: structuredClone(pipeline) });
    this.events.set(runId, []);
    return state;
  }

  get(runId) {
    const state = this.runs.get(runId);
    ensure(state, `unknown run: ${runId}`);
    return state;
  }

  apply(runId, event) {
    const current = this.get(runId);
    const next = applyEvent(current, event);
    if (next !== current) {
      this.runs.set(runId, next);
      this.events.get(runId).push(structuredClone(event));
    }
    return next;
  }

  replay(runId) {
    ensure(this.initial.has(runId), `unknown run: ${runId}`);
    let state = createRun(this.initial.get(runId));
    for (const event of this.events.get(runId)) {
      state = applyEvent(state, event);
    }
    return state;
  }
}
