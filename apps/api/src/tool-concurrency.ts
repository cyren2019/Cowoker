import { compareReadyOrder, positiveInt } from './concurrency';

/** Tool-job concurrency limit (v1 spec §5.3): global only, default 8. */
export interface ToolConcurrencyLimits {
  global: number;
}

export function toolConcurrencyLimits(
  env: NodeJS.ProcessEnv = process.env,
): ToolConcurrencyLimits {
  return { global: positiveInt(env.TOOL_CONCURRENCY_GLOBAL, 8) };
}

export interface ToolCandidate {
  /** Stable coordinator key: `${runId}:${nodeId}`. */
  key: string;
  /** FIFO order, assigned the first time the coordinator sees the node ready. */
  order: number;
}

/**
 * Picks at most the free slots' worth of ready tool nodes to submit this tick.
 * Over-limit nodes stay `ready`: the coordinator only decides who submits now.
 */
export function planToolStarts(
  candidates: ToolCandidate[],
  active: number,
  limits: ToolConcurrencyLimits,
): string[] {
  const remaining = limits.global - active;
  if (remaining <= 0) return [];
  return [...candidates]
    .sort(compareReadyOrder)
    .slice(0, remaining)
    .map((candidate) => candidate.key);
}
