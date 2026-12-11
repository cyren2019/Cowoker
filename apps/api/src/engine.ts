export class EngineError extends Error {}

export type NodeStatus =
  | 'blocked'
  | 'ready'
  | 'running'
  | 'waiting_external'
  | 'done'
  | 'failed'
  | 'skipped'
  | 'cancelled';

export type RunStatus =
  | 'running'
  | 'paused'
  | 'awaiting_decision'
  | 'completed'
  | 'cancelled';

export interface PipelineNode {
  id: string;
  type: string;
  deps?: string[];
  branches?: string[];
  /** Per-node return budget; defaults to RETURN_BUDGET_LIMIT or 3. */
  returnLimit?: number;
  [key: string]: unknown;
}

export interface Pipeline {
  nodes: PipelineNode[];
}

export interface NodeTakeover {
  /** Effective type before the takeover (normally `agent`). */
  fromType: string;
  /** ISO timestamp of the decision. */
  at: string;
  /** Account that made the takeover decision. */
  by: string;
}

export interface NodeState {
  id: string;
  type: string;
  deps: string[];
  branches: string[];
  status: NodeStatus;
  attempt: number;
  round: number;
  selected: string | null;
  /**
   * The in-run assignee of a human node. A takeover sets it without touching
   * the immutable pipeline snapshot; absent on older stored states and on
   * nodes that still use the graph's assignment.
   */
  assignee?: string;
  /** Run-scoped takeover metadata (§5.7), used to offer "persist" later. */
  takeover?: NodeTakeover;
  error?: string;
  /** A preflight/auth failure the owner can retry without opening a decision. */
  retryable?: boolean;
  /** Accepted external job for a tool node in `waiting_external` (§5.8). */
  jobId?: string;
  /** Tool-node JSON output; the `nodes.{id}.result.{path}` namespace reads it. */
  result?: unknown;
}

export interface ReturnBudget {
  count: number;
  limit: number;
}

export interface ReturnRecord {
  round: number;
  from: string;
  to: string;
  reason: string;
}

export interface PendingReturn {
  from: string;
  to: string;
  reason: string;
}

export interface RunState {
  runId: string;
  projectId: string;
  status: RunStatus;
  round: number;
  nodes: Record<string, NodeState>;
  returnBudget: Record<string, ReturnBudget>;
  returns: ReturnRecord[];
  pendingReturn: PendingReturn | null;
  appliedEvents: string[];
}

export interface RunEvent {
  id: string;
  type: string;
  nodeId?: string;
  selected?: string;
  return?: { to: string; reason?: string };
  /** Takeover target member (decision.takeover). */
  assignee?: string;
  /** Account that initiated a decision, recorded in takeover metadata. */
  by?: string;
  error?: string;
  retryable?: boolean;
  [key: string]: unknown;
}

interface IndexNode {
  id: string;
  type: string;
  deps: string[];
  branches: string[];
}

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new EngineError(message);
}

function buildIndex(pipeline: Pipeline): Map<string, IndexNode> {
  ensure(pipeline && Array.isArray(pipeline.nodes) && pipeline.nodes.length > 0, 'pipeline needs nodes');
  const index = new Map<string, IndexNode>();

  for (const node of pipeline.nodes) {
    ensure(!index.has(node.id), `duplicate node: ${node.id}`);
    index.set(node.id, {
      id: node.id,
      type: node.type,
      deps: [...(node.deps ?? [])],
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
        const targetNode = index.get(target);
        ensure(targetNode, `unknown branch target ${target}`);
        ensure(targetNode.deps.includes(node.id), `branch target ${target} must depend on ${node.id}`);
        ensure(targetNode.deps.length === 1, `branch target ${target} must only depend on ${node.id}`);
      }
    } else {
      ensure(node.branches.length === 0, `non-branch ${node.id} has branches`);
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new EngineError(`cycle at ${id}`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of index.get(id)!.deps) visit(dep);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of index.keys()) visit(id);

  return index;
}

function getNode(state: RunState, nodeId: string): NodeState {
  const node = state.nodes[nodeId];
  ensure(node, `unknown node: ${nodeId}`);
  return node;
}

function childrenMap(state: RunState): Map<string, string[]> {
  const children = new Map<string, string[]>();
  for (const node of Object.values(state.nodes)) {
    for (const dep of node.deps) {
      const list = children.get(dep) ?? [];
      list.push(node.id);
      children.set(dep, list);
    }
  }
  return children;
}

/** The node itself and every downstream node; a return resets this set. */
export function descendantsOf(state: RunState, nodeId: string): Set<string> {
  const children = childrenMap(state);
  const seen = new Set<string>([nodeId]);
  const stack = [nodeId];
  while (stack.length) {
    const current = stack.pop()!;
    for (const child of children.get(current) ?? []) {
      if (!seen.has(child)) {
        seen.add(child);
        stack.push(child);
      }
    }
  }
  return seen;
}

/** Every transitive dependency of the node, excluding the node itself. */
export function ancestorsOf(state: RunState, nodeId: string): Set<string> {
  const seen = new Set<string>();
  const stack = [...state.nodes[nodeId].deps];
  while (stack.length) {
    const current = stack.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    stack.push(...state.nodes[current].deps);
  }
  return seen;
}

function recompute(state: RunState): void {
  const nodes = Object.values(state.nodes);
  let changed = true;
  let guard = 0;

  while (changed && guard <= nodes.length + 1) {
    changed = false;
    guard += 1;
    for (const node of nodes) {
      if (node.status !== 'blocked' && node.status !== 'ready') continue;
      const depStatuses = node.deps.map((dep) => state.nodes[dep].status);
      let next: NodeStatus = 'blocked';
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

function updateRun(state: RunState): void {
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

  const progressing = nodes.some(
    (node) =>
      node.status === 'ready' ||
      node.status === 'running' ||
      node.status === 'waiting_external',
  );
  const fatalFailure = nodes.some((node) => node.status === 'failed' && !node.retryable);
  const cancelled = nodes.some((node) => node.status === 'cancelled');
  if (!progressing && (fatalFailure || cancelled)) state.status = 'awaiting_decision';
}

function applyReturn(state: RunState, fromId: string, toId: string, reason: string): void {
  const budget = state.returnBudget[toId] ?? fallbackBudget();
  budget.count += 1;
  state.returnBudget[toId] = budget;

  state.round += 1;
  state.returns.push({ round: state.round, from: fromId, to: toId, reason });

  for (const id of descendantsOf(state, toId)) {
    const node = state.nodes[id];
    node.status = 'blocked';
    node.attempt = 0;
    node.round = state.round;
    node.selected = null;
    delete node.error;
    delete node.retryable;
    delete node.jobId;
    delete node.result;
  }
}

function processReturn(state: RunState, fromId: string, toId: string, reason: string): void {
  ensure(toId, 'return.to required');
  ensure(ancestorsOf(state, fromId).has(toId), `return target ${toId} is not an ancestor of ${fromId}`);

  for (const id of descendantsOf(state, toId)) {
    ensure(
      state.nodes[id].status !== 'running',
      `descendant ${id} is running; stop it before returning`,
    );
  }

  const budget = state.returnBudget[toId] ?? fallbackBudget();
  if (budget.count >= budget.limit) {
    state.pendingReturn = { from: fromId, to: toId, reason };
    state.status = 'awaiting_decision';
    return;
  }

  applyReturn(state, fromId, toId, reason);
}

function nodeDone(state: RunState, event: RunEvent): void {
  const nodeId = event.nodeId;
  ensure(nodeId, 'nodeId required');
  const node = getNode(state, nodeId);
  ensure(
    node.status === 'running' || node.status === 'waiting_external',
    `node ${node.id} is ${node.status}, not running`,
  );
  ensure(!(event.selected && event.return), 'selected and return are exclusive');
  ensure(event.selected || event.return || node.type !== 'branch', `branch ${node.id} needs selected or return`);

  if (node.type === 'branch' && event.selected) {
    ensure(node.branches.includes(event.selected), `invalid branch target ${event.selected}`);
  }
  if (node.type !== 'branch') {
    ensure(!event.selected, `node ${node.id} is not a branch`);
  }

  node.status = 'done';
  delete node.jobId;
  if (node.type === 'tool' && event.result !== undefined) {
    node.result = event.result;
  }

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
    processReturn(state, node.id, event.return.to, event.return.reason ?? '');
  }
}

function mutate(state: RunState, event: RunEvent): void {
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
      const nodeId = event.nodeId;
      ensure(nodeId, 'nodeId required');
      const node = getNode(state, nodeId);
      ensure(node.status === 'ready', `node ${node.id} is ${node.status}, not ready`);
      node.status = 'running';
      node.attempt += 1;
      return;
    }
    case 'node.done':
      nodeDone(state, event);
      return;
    case 'node.external': {
      const nodeId = event.nodeId;
      ensure(nodeId, 'nodeId required');
      ensure(typeof event.jobId === 'string' && event.jobId, 'jobId required');
      const node = getNode(state, nodeId);
      ensure(node.type === 'tool', `node ${node.id} is not a tool node`);
      ensure(node.status === 'running', `node ${node.id} is ${node.status}, not running`);
      node.status = 'waiting_external';
      node.jobId = event.jobId;
      return;
    }
    case 'node.fail': {
      const nodeId = event.nodeId;
      ensure(nodeId, 'nodeId required');
      const node = getNode(state, nodeId);
      ensure(
        node.status === 'running' || node.status === 'waiting_external',
        `node ${node.id} is ${node.status}, not running`,
      );
      node.status = 'failed';
      node.error = event.error ?? 'failed';
      node.retryable = event.retryable === true;
      delete node.jobId;
      return;
    }
    case 'node.assign': {
      ensure(
        state.status === 'running' || state.status === 'paused',
        `cannot assign while ${state.status}`,
      );
      const nodeId = event.nodeId;
      ensure(nodeId, 'nodeId required');
      ensure(typeof event.assignee === 'string' && event.assignee, 'assignee required');
      const node = getNode(state, nodeId);
      ensure(node.type === 'human', `node ${node.id} is not a human node`);
      ensure(
        node.status === 'ready' || node.status === 'running',
        `node ${node.id} is ${node.status}, not ready or running`,
      );
      node.assignee = event.assignee;
      delete node.error;
      delete node.retryable;
      return;
    }
    case 'node.cancel': {
      const nodeId = event.nodeId;
      ensure(nodeId, 'nodeId required');
      ensure(
        state.status === 'running' || state.status === 'paused',
        `cannot cancel node while ${state.status}`,
      );
      const node = getNode(state, nodeId);
      ensure(
        node.status === 'running' || node.status === 'ready' || node.status === 'waiting_external',
        `node ${node.id} is ${node.status}, not running or ready`,
      );
      node.status = 'cancelled';
      delete node.retryable;
      delete node.jobId;
      return;
    }
    case 'node.retry': {
      const nodeId = event.nodeId;
      ensure(nodeId, 'nodeId required');
      const node = getNode(state, nodeId);
      ensure(node.status === 'failed', `node ${node.id} is ${node.status}, not failed`);
      ensure(
        node.deps.every((dep) => ['done', 'skipped'].includes(state.nodes[dep].status)),
        `node ${node.id} deps are not satisfied`,
      );
      node.status = 'ready';
      delete node.error;
      delete node.retryable;
      delete node.jobId;
      if (state.status === 'awaiting_decision' && !state.pendingReturn) state.status = 'running';
      return;
    }
    case 'decision.addRound': {
      ensure(state.status === 'awaiting_decision', `cannot add round while ${state.status}`);
      const pending = state.pendingReturn;
      ensure(pending, 'no pending return');
      const budget = state.returnBudget[pending.to] ?? fallbackBudget();
      budget.limit += 1;
      state.returnBudget[pending.to] = budget;
      state.status = 'running';
      state.pendingReturn = null;
      applyReturn(state, pending.from, pending.to, pending.reason);
      return;
    }
    /**
     * §5.7: the run-scoped takeover turns an agent node into a human node
     * without editing the immutable pipeline snapshot. The engine only owns
     * the state transition; stopping the original session belongs to the
     * caller.
     */
    case 'decision.takeover': {
      ensure(state.status === 'awaiting_decision', `cannot take over while ${state.status}`);
      const nodeId = event.nodeId;
      ensure(nodeId, 'nodeId required');
      ensure(typeof event.assignee === 'string' && event.assignee, 'assignee required');
      const node = getNode(state, nodeId);
      ensure(node.type === 'agent', `node ${node.id} is not an agent node`);
      ensure(
        node.status !== 'done' && node.status !== 'skipped',
        `node ${node.id} is already finished`,
      );

      node.type = 'human';
      node.assignee = event.assignee;
      node.takeover = {
        fromType: 'agent',
        at: new Date().toISOString(),
        by: typeof event.by === 'string' && event.by ? event.by : event.assignee,
      };
      node.status = node.deps.every((dep) =>
        ['done', 'skipped'].includes(state.nodes[dep].status),
      )
        ? 'ready'
        : 'blocked';
      delete node.error;
      delete node.retryable;
      delete node.jobId;

      state.pendingReturn = null;
      state.status = 'running';
      return;
    }
    default:
      throw new EngineError(`unknown event: ${event.type}`);
  }
}

export const DEFAULT_RETURN_LIMIT = 3;

/** The v1 default budget, overridable process-wide by `RETURN_BUDGET_LIMIT`. */
export function defaultReturnLimit(): number {
  const env = Number(process.env.RETURN_BUDGET_LIMIT);
  if (Number.isInteger(env) && env > 0) return env;
  return DEFAULT_RETURN_LIMIT;
}

/** Shorthand for a legacy state that has no budget entry yet. */
function fallbackBudget(): ReturnBudget {
  return { count: 0, limit: defaultReturnLimit() };
}

/**
 * Node override wins, then RETURN_BUDGET_LIMIT, then the v1 default of 3.
 * A malformed node value is an engine error, not a silent fallback.
 */
function returnLimitFor(node: PipelineNode): number {
  if (node.returnLimit !== undefined) {
    ensure(
      typeof node.returnLimit === 'number' &&
        Number.isInteger(node.returnLimit) &&
        node.returnLimit > 0,
      `node ${node.id} has invalid returnLimit`,
    );
    return node.returnLimit;
  }
  return defaultReturnLimit();
}

export function createRun({
  runId,
  projectId,
  pipeline,
}: {
  runId: string;
  projectId: string;
  pipeline: Pipeline;
}): RunState {
  const index = buildIndex(pipeline);
  const nodes: Record<string, NodeState> = {};
  const returnBudget: Record<string, ReturnBudget> = {};
  const pipelineNodes = new Map(pipeline.nodes.map((node) => [node.id, node]));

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
    returnBudget[node.id] = {
      count: 0,
      limit: returnLimitFor(pipelineNodes.get(node.id)!),
    };
  }

  const state: RunState = {
    runId,
    projectId,
    status: 'running',
    round: 1,
    nodes,
    returnBudget,
    returns: [],
    pendingReturn: null,
    appliedEvents: [],
  };

  recompute(state);
  return state;
}

export function applyEvent(state: RunState, event: RunEvent): RunState {
  ensure(event && event.id, 'event.id required');
  if (state.appliedEvents.includes(event.id)) return state;

  const next = structuredClone(state);
  mutate(next, event);
  recompute(next);
  next.appliedEvents.push(event.id);
  return next;
}
