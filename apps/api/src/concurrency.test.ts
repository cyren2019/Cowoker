import { describe, expect, it } from 'vitest';
import {
  agentConcurrencyLimits,
  planAgentStarts,
  type AgentCandidate,
} from './concurrency';

const candidate = (
  key: string,
  projectId: string,
  order: number,
): AgentCandidate => ({ key, projectId, order });

describe('planAgentStarts', () => {
  it('starts ready agents FIFO until the global limit is reached', () => {
    const starts = planAgentStarts(
      [candidate('c', 'p2', 3), candidate('a', 'p1', 1), candidate('b', 'p1', 2)],
      new Map(),
      { global: 2, project: 2 },
    );

    expect(starts).toEqual(['a', 'b']);
  });

  it('counts already-running sessions against both limits', () => {
    const starts = planAgentStarts(
      [candidate('next', 'p1', 1)],
      new Map([
        ['p1', 1],
        ['p2', 1],
      ]),
      { global: 2, project: 2 },
    );

    expect(starts).toEqual([]);
  });

  it('skips a full project but lets another project use the remaining slot', () => {
    const starts = planAgentStarts(
      [candidate('p1-next', 'p1', 1), candidate('p2-next', 'p2', 2)],
      new Map([['p1', 2]]),
      { global: 4, project: 2 },
    );

    expect(starts).toEqual(['p2-next']);
  });

  it('starts nothing when a limit is zero', () => {
    expect(
      planAgentStarts([candidate('a', 'p1', 1)], new Map(), { global: 4, project: 0 }),
    ).toEqual([]);
  });
});

describe('agentConcurrencyLimits', () => {
  it('defaults to four global and two per project', () => {
    expect(agentConcurrencyLimits({})).toEqual({ global: 4, project: 2 });
  });

  it('accepts positive overrides and ignores invalid values', () => {
    expect(
      agentConcurrencyLimits({
        AGENT_CONCURRENCY_GLOBAL: '6',
        AGENT_CONCURRENCY_PROJECT: '3',
      }),
    ).toEqual({ global: 6, project: 3 });
    expect(
      agentConcurrencyLimits({
        AGENT_CONCURRENCY_GLOBAL: '0',
        AGENT_CONCURRENCY_PROJECT: 'nope',
      }),
    ).toEqual({ global: 4, project: 2 });
  });
});
