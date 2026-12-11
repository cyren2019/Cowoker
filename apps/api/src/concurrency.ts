/** Agent-session concurrency limits (v1 spec §5.3). */
export interface ConcurrencyLimits {
  global: number;
  project: number;
}

export interface AgentCandidate {
  /** Stable coordinator key: `${runId}:${nodeId}`. */
  key: string;
  projectId: string;
  /** FIFO order, assigned the first time the coordinator sees the node ready. */
  order: number;
}

/** FIFO by first-ready order, then by key so ties are stable across ticks. */
export function compareReadyOrder(
  left: { key: string; order: number },
  right: { key: string; order: number },
): number {
  return left.order - right.order || left.key.localeCompare(right.key);
}

export function agentConcurrencyLimits(env: NodeJS.ProcessEnv = process.env): ConcurrencyLimits {
  return {
    global: positiveInt(env.AGENT_CONCURRENCY_GLOBAL, 4),
    project: positiveInt(env.AGENT_CONCURRENCY_PROJECT, 2),
  };
}

/**
 * Picks the ready agent nodes to start now. Over-limit nodes stay `ready`:
 * this only decides which executions the coordinator may launch this tick.
 */
export function planAgentStarts(
  candidates: AgentCandidate[],
  activeByProject: ReadonlyMap<string, number>,
  limits: ConcurrencyLimits,
): string[] {
  if (limits.global <= 0 || limits.project <= 0) return [];

  const activeTotal = [...activeByProject.values()].reduce((sum, count) => sum + count, 0);
  const usedByProject = new Map(activeByProject);
  const starts: string[] = [];
  let total = activeTotal;

  const ordered = [...candidates].sort(compareReadyOrder);

  for (const candidate of ordered) {
    if (total >= limits.global) break;
    const used = usedByProject.get(candidate.projectId) ?? 0;
    if (used >= limits.project) continue;
    usedByProject.set(candidate.projectId, used + 1);
    total += 1;
    starts.push(candidate.key);
  }

  return starts;
}

/** A positive integer env setting, or the fallback when unset/invalid. */
export function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/** Which concurrency pool a ready node waits in, if it queues at all. */
export type QueueKind = 'agent' | 'tool';

/**
 * Effective node type decides the pool: a takeover changes an agent node to
 * `human` in run state and removes it from every queue. Agent-mode branch
 * evaluation is a harness session and queues with agents (ticket #15).
 */
export function queueKind(
  nodeType: string,
  branchMode: 'formula' | 'agent',
): QueueKind | null {
  if (nodeType === 'tool') return 'tool';
  if (nodeType === 'agent') return 'agent';
  if (nodeType === 'branch' && branchMode === 'agent') return 'agent';
  return null;
}

export interface QueueCandidate {
  /** `${runId}:${nodeId}`, matching the coordinator's ready key. */
  key: string;
  kind: QueueKind;
  /** FIFO order the coordinator assigned the first time it saw the node ready. */
  order?: number;
}

export interface QueuePosition {
  kind: QueueKind;
  /** 1-based position among ready nodes of the same pool, across projects. */
  position: number;
  /** True until the next coordinator tick assigns the node a FIFO order. */
  pending: boolean;
}

/**
 * FIFO positions for the read-only queue display. Agent and tool pools number
 * independently, and the order map is global, so the position is truthful even
 * when other projects hold the global slots. A node the coordinator has not
 * ordered yet sorts after known candidates.
 */
export function queuePositions(
  candidates: QueueCandidate[],
): Map<string, QueuePosition> {
  const positions = new Map<string, QueuePosition>();
  for (const kind of ['agent', 'tool'] as const) {
    const ordered = candidates
      .filter((candidate) => candidate.kind === kind)
      .sort((left, right) => {
        const leftOrder = left.order ?? Number.MAX_SAFE_INTEGER;
        const rightOrder = right.order ?? Number.MAX_SAFE_INTEGER;
        return leftOrder - rightOrder || left.key.localeCompare(right.key);
      });
    ordered.forEach((candidate, index) => {
      positions.set(candidate.key, {
        kind,
        position: index + 1,
        pending: candidate.order === undefined,
      });
    });
  }
  return positions;
}
