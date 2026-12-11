import { describe, expect, it } from 'vitest';
import { planToolStarts, toolConcurrencyLimits } from './tool-concurrency';

const candidate = (key: string, order: number) => ({ key, order });

describe('tool concurrency', () => {
  it('defaults the global external-job limit to 8 from the environment', () => {
    expect(toolConcurrencyLimits({})).toEqual({ global: 8 });
    expect(toolConcurrencyLimits({ TOOL_CONCURRENCY_GLOBAL: '3' })).toEqual({ global: 3 });
    // An invalid limit keeps the default rather than blocking every job.
    expect(toolConcurrencyLimits({ TOOL_CONCURRENCY_GLOBAL: '0' })).toEqual({ global: 8 });
  });

  it('fills the free slots first-ready first', () => {
    const starts = planToolStarts(
      [candidate('r1:N3', 3), candidate('r1:N1', 1), candidate('r2:N2', 2)],
      6,
      { global: 8 },
    );

    expect(starts).toEqual(['r1:N1', 'r2:N2']);
  });

  it('submits nothing when the global limit is reached', () => {
    expect(planToolStarts([candidate('r1:N1', 1)], 8, { global: 8 })).toEqual([]);
  });
});
