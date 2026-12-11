import { describe, expect, it } from 'vitest';
import {
  agentConcurrencyLimits,
  planAgentStarts,
  queueKind,
  queuePositions,
  type AgentCandidate,
  type QueueCandidate,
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

const queued = (
  key: string,
  kind: 'agent' | 'tool',
  order?: number,
): QueueCandidate => ({ key, kind, order });

describe('queueKind', () => {
  it('maps effective node types to their concurrency pool', () => {
    expect(queueKind('agent', 'formula')).toBe('agent');
    expect(queueKind('tool', 'formula')).toBe('tool');
    expect(queueKind('branch', 'agent')).toBe('agent');
    expect(queueKind('branch', 'formula')).toBeNull();
    expect(queueKind('human', 'formula')).toBeNull();
  });
});

describe('queuePositions', () => {
  it('numbers each pool FIFO independently', () => {
    const positions = queuePositions([
      queued('r1:b', 'agent', 3),
      queued('r2:a', 'tool', 2),
      queued('r1:a', 'agent', 1),
      queued('r2:t', 'tool', 1),
    ]);

    expect(positions.get('r1:a')).toEqual({ kind: 'agent', position: 1, pending: false });
    expect(positions.get('r1:b')).toEqual({ kind: 'agent', position: 2, pending: false });
    expect(positions.get('r2:t')).toEqual({ kind: 'tool', position: 1, pending: false });
    expect(positions.get('r2:a')).toEqual({ kind: 'tool', position: 2, pending: false });
  });

  it('puts candidates without a coordinator order after known ones', () => {
    const positions = queuePositions([
      queued('r1:new', 'agent'),
      queued('r1:known', 'agent', 7),
    ]);

    expect(positions.get('r1:known')).toEqual({ kind: 'agent', position: 1, pending: false });
    expect(positions.get('r1:new')).toEqual({ kind: 'agent', position: 2, pending: true });
  });
});
