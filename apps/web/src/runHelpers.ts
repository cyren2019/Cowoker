import type {
  Graph,
  GraphNode,
  PendingReturn,
  ReturnBudget,
  Run,
  RunQueueSnapshot,
  RunStateNode,
} from './types';

const RUN_STATUS_LABELS: Record<string, string> = {
  running: '运行中',
  paused: '已暂停',
  awaiting_decision: '等待裁决',
  completed: '已完成',
  cancelled: '已取消',
};

const NODE_STATUS_LABELS: Record<string, string> = {
  blocked: '未就绪',
  ready: '就绪',
  running: '进行中',
  waiting_external: '等待外部作业',
  done: '已完成',
  failed: '失败',
  skipped: '已跳过',
  cancelled: '已取消',
};

const NODE_TYPE_LABELS: Record<string, string> = {
  agent: '智能体',
  human: '人工',
  tool: '工具',
  branch: '判断',
};

export function runStatusLabel(status: string): string {
  return RUN_STATUS_LABELS[status] ?? status;
}

export function nodeStatusLabel(status: string): string {
  return NODE_STATUS_LABELS[status] ?? status;
}

export function nodeTypeLabel(type: string): string {
  return NODE_TYPE_LABELS[type] ?? type;
}

/** Effective type and assignee come from run state; a takeover mutates both. */
export function effectiveNodeType(run: Run | null, graphNode?: GraphNode): string | null {
  if (run && graphNode) return run.state.nodes[graphNode.id]?.type ?? graphNode.type;
  return graphNode?.type ?? null;
}

export function effectiveAssignee(run: Run | null, graphNode?: GraphNode): string | null {
  if (run && graphNode) {
    const state = run.state.nodes[graphNode.id];
    if (state?.assignee !== undefined) return state.assignee;
  }
  return graphNode?.assigneeId ?? null;
}

export function pendingReturnOf(run: Run | null): PendingReturn | null {
  return run?.state.pendingReturn ?? null;
}

export function returnBudgetFor(run: Run | null, nodeId: string): ReturnBudget | null {
  return run?.state.returnBudget?.[nodeId] ?? null;
}

export function canPauseRun(run: Run | null): boolean {
  return run?.status === 'running';
}

export function canResumeRun(run: Run | null): boolean {
  return run?.status === 'paused';
}

export function canCancelRun(run: Run | null): boolean {
  return run?.status === 'running'
    || run?.status === 'paused'
    || run?.status === 'awaiting_decision';
}

/**
 * Mirrors the server's `parseBranchNodeConfig`: only an explicit
 * `mode === 'agent'` selects agent mode. A missing, default, or malformed
 * value is `formula`, so the UI and the engine agree on which branches exist.
 */
export function branchModeOf(graphNode: GraphNode | undefined): 'formula' | 'agent' {
  return graphNode?.mode === 'agent' ? 'agent' : 'formula';
}

/**
 * §5.2/§5.7: the owner may stop a ready/running agent, a ready/running or
 * external-waiting tool node, and a ready/running agent-mode judgment. The
 * effective type matters: a taken-over node is human and is not stopped here.
 */
export function canCancelNode(
  run: Run | null,
  graphNode: GraphNode | undefined,
  nodeId: string,
): boolean {
  const state = run?.state.nodes[nodeId];
  if (!state || !run) return false;
  const status = state.status;
  if (state.type === 'tool') {
    return status === 'running' || status === 'ready' || status === 'waiting_external';
  }
  if (state.type === 'agent') return status === 'running' || status === 'ready';
  if (state.type === 'branch') {
    return (
      branchModeOf(graphNode) === 'agent' && (status === 'running' || status === 'ready')
    );
  }
  return false;
}

/** Every transitive dependency of a node, i.e. the legal return targets. */
export function ancestorIds(graph: Graph, nodeId: string): Set<string> {
  const ancestors = new Set<string>();
  const stack = [...(graph.nodes.find((node) => node.id === nodeId)?.deps ?? [])];
  while (stack.length) {
    const current = stack.pop() as string;
    if (current === nodeId || ancestors.has(current)) continue;
    ancestors.add(current);
    const node = graph.nodes.find((item) => item.id === current);
    for (const dep of node?.deps ?? []) stack.push(dep);
  }
  return ancestors;
}

export function returnTargets(graph: Graph, nodeId: string): GraphNode[] {
  const ancestors = ancestorIds(graph, nodeId);
  return graph.nodes.filter((node) => ancestors.has(node.id));
}

export interface DecisionAvailability {
  visible: boolean;
  addRound: boolean;
  takeover: boolean;
  terminate: boolean;
  pendingReturn: PendingReturn | null;
}

/** The decision panel only exists for `awaiting_decision` (§5.7). */
export function decisionAvailability(run: Run | null): DecisionAvailability {
  if (run?.status !== 'awaiting_decision') {
    return {
      visible: false,
      addRound: false,
      takeover: false,
      terminate: false,
      pendingReturn: null,
    };
  }
  const pendingReturn = pendingReturnOf(run);
  const takeover = Object.values(run.state.nodes).some(
    (node) => node.type === 'agent' && node.status !== 'done' && node.status !== 'skipped',
  );
  return {
    visible: true,
    addRound: Boolean(pendingReturn),
    takeover,
    terminate: true,
    pendingReturn,
  };
}

/** Unfinished effective agent nodes the owner can take over in this run. */
export function takeoverNodes(run: Run | null, graph: Graph): GraphNode[] {
  if (run?.status !== 'awaiting_decision') return [];
  return graph.nodes.filter((node) => {
    const state = run.state.nodes[node.id];
    return (
      state?.type === 'agent' && state.status !== 'done' && state.status !== 'skipped'
    );
  });
}

export function queuePositionLabel(
  entry: RunQueueSnapshot['nodes'][string] | undefined,
): string | null {
  if (!entry) return null;
  if (entry.pending || entry.position < 1) return '排队中';
  return `排队第 ${entry.position} 位`;
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function shortSha(sha: string): string {
  return sha.length > 12 ? `${sha.slice(0, 12)}…` : sha;
}

export function nodeStatusOf(run: Run | null, nodeId: string): RunStateNode | null {
  return run?.state.nodes[nodeId] ?? null;
}