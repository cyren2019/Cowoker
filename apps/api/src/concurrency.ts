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
