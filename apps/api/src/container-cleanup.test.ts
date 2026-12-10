import { describe, expect, it, vi } from 'vitest';
import type { AuditSink } from './audit-sink';
import {
  ContainerStopTimeoutError,
  type ContainerInfo,
  type ContainerRunner,
  type ContainerSpec,
} from './container-runner';
import {
  OrphanContainerSweeper,
  stopHarnessContainersForNode,
  sweepOrphanContainers,
} from './container-cleanup';

class SweepRunner implements ContainerRunner {
  readonly stopped: Array<{ id: string; graceSeconds?: number }> = [];
  readonly removed: string[] = [];
  readonly listFilters: Record<string, string>[] = [];
  listError?: Error;
  stopErrors = new Map<string, Error>();
  removeErrors = new Map<string, Error>();

  constructor(private readonly containers: ContainerInfo[]) {}

  async list(
    labels: Record<string, string> = {},
  ): Promise<ContainerInfo[]> {
    this.listFilters.push(labels);
    if (this.listError) throw this.listError;
    return this.containers;
  }

  async stop(id: string, options?: { graceSeconds?: number }) {
    this.stopped.push({ id, graceSeconds: options?.graceSeconds });
    const error = this.stopErrors.get(id);
    if (error) throw error;
  }

  async remove(id: string) {
    const error = this.removeErrors.get(id);
    if (error) throw error;
    this.removed.push(id);
  }

  async start(_spec: ContainerSpec) {
    throw new Error('not used');
  }

  async wait() {
    throw new Error('not used');
  }

  async logs() {
    return '';
  }
}

const container = (
  id: string,
  labels: Record<string, string>,
): ContainerInfo => ({
  id,
  name: id,
  labels,
  state: 'running',
  running: true,
});

const harnessLabels = (runId?: string, nodeId = 'node-1'): Record<string, string> => ({
  'cowoker.managed': 'true',
  'cowoker.kind': 'harness',
  ...(runId ? { 'cowoker.run': runId } : {}),
  'cowoker.node': nodeId,
});

describe('sweepOrphanContainers', () => {
  it('stops and removes harness containers with no active run reference', async () => {
    const runner = new SweepRunner([
      container('c-active', harnessLabels('run-1')),
      container('c-old', harnessLabels('run-2')),
      container('c-none', harnessLabels()),
    ]);
    const audit = { record: vi.fn(async () => {}) };

    const result = await sweepOrphanContainers({
      runner,
      activeRunIds: new Set(['run-1']),
      audit,
    });

    expect(runner.listFilters).toEqual([
      { 'cowoker.managed': 'true', 'cowoker.kind': 'harness' },
    ]);
    expect(runner.stopped.map((item) => item.id)).toEqual(['c-old', 'c-none']);
    expect(runner.removed).toEqual(['c-old', 'c-none']);
    expect(result).toEqual({ removed: ['c-old', 'c-none'], failed: [] });
    expect(audit.record).toHaveBeenCalledWith(
      null,
      'container.orphan.removed',
      'c-old',
      expect.objectContaining({ runId: 'run-2', nodeId: 'node-1' }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      null,
      'container.orphan.removed',
      'c-none',
      expect.objectContaining({ runId: null }),
    );
  });

  it('keeps containers that belong to an active run', async () => {
    const runner = new SweepRunner([container('c-active', harnessLabels('run-1'))]);
    const audit = { record: vi.fn(async () => {}) };

    const result = await sweepOrphanContainers({
      runner,
      activeRunIds: new Set(['run-1']),
      audit,
    });

    expect(result).toEqual({ removed: [], failed: [] });
    expect(runner.stopped).toEqual([]);
    expect(runner.removed).toEqual([]);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('audits a stop timeout and still force-removes the orphan', async () => {
    const runner = new SweepRunner([container('c-stuck', harnessLabels('run-2'))]);
    runner.stopErrors.set(
      'c-stuck',
      new ContainerStopTimeoutError('容器停止超时：c-stuck 在 5 秒内未停止'),
    );
    const audit = { record: vi.fn(async () => {}) };

    const result = await sweepOrphanContainers({
      runner,
      activeRunIds: new Set(),
      audit,
      stopGraceSeconds: 5,
    });

    expect(runner.removed).toEqual(['c-stuck']);
    expect(result.removed).toEqual(['c-stuck']);
    expect(audit.record).toHaveBeenCalledWith(
      null,
      'container.stopTimeout',
      'c-stuck',
      expect.objectContaining({ error: expect.stringContaining('容器停止超时') }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      null,
      'container.orphan.removed',
      'c-stuck',
      expect.any(Object),
    );
  });

  it('reports an orphan that cannot be removed', async () => {
    const runner = new SweepRunner([container('c-bad', harnessLabels('run-2'))]);
    runner.removeErrors.set('c-bad', new Error('device or resource busy'));
    const audit = { record: vi.fn(async () => {}) };

    const result = await sweepOrphanContainers({
      runner,
      activeRunIds: new Set(),
      audit,
    });

    expect(result).toEqual({
      removed: [],
      failed: [{ id: 'c-bad', error: 'device or resource busy' }],
    });
    expect(audit.record).toHaveBeenCalledWith(
      null,
      'container.orphan.removeFailed',
      'c-bad',
      expect.objectContaining({ error: 'device or resource busy' }),
    );
  });
});

describe('stopHarnessContainersForNode', () => {
  it('stops the previous container for an interrupted node before requeue', async () => {
    const runner = new SweepRunner([container('c-old', harnessLabels('run-1', 'node-1'))]);
    const audit = { record: vi.fn(async () => {}) };

    const result = await stopHarnessContainersForNode({
      runner,
      audit,
      runId: 'run-1',
      nodeId: 'node-1',
      stopGraceSeconds: 4,
    });

    expect(runner.listFilters).toEqual([
      {
        'cowoker.managed': 'true',
        'cowoker.kind': 'harness',
        'cowoker.run': 'run-1',
        'cowoker.node': 'node-1',
      },
    ]);
    expect(runner.stopped).toEqual([{ id: 'c-old', graceSeconds: 4 }]);
    expect(runner.removed).toEqual(['c-old']);
    expect(result).toEqual({ removed: ['c-old'], failed: [] });
    expect(audit.record).toHaveBeenCalledWith(
      null,
      'container.recovery.stopped',
      'c-old',
      expect.objectContaining({ runId: 'run-1', nodeId: 'node-1' }),
    );
  });

  it('reports an old container that could not be removed so the node is not requeued', async () => {
    const runner = new SweepRunner([container('c-stuck', harnessLabels('run-1', 'node-1'))]);
    runner.removeErrors.set('c-stuck', new Error('device or resource busy'));
    const audit = { record: vi.fn(async () => {}) };

    const result = await stopHarnessContainersForNode({
      runner,
      audit,
      runId: 'run-1',
      nodeId: 'node-1',
    });

    expect(result.failed).toEqual([{ id: 'c-stuck', error: 'device or resource busy' }]);
  });
});

describe('OrphanContainerSweeper', () => {
  const audit = (): AuditSink => ({ record: vi.fn(async () => {}) });

  it('reads active run ids and sweeps labeled containers on bootstrap', async () => {
    const runner = new SweepRunner([container('c-old', harnessLabels('run-2'))]);
    const pool = {
      query: vi.fn(async () => ({ rows: [{ id: 'run-1' }] })),
    };
    const sink = audit();

    const sweeper = new OrphanContainerSweeper(runner, pool as any, sink);
    await sweeper.onApplicationBootstrap();

    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.query.mock.calls[0][0]).toContain('status in');
    expect(runner.removed).toEqual(['c-old']);
  });

  it('does not block API startup when Docker is unavailable', async () => {
    const runner = new SweepRunner([]);
    runner.listError = new Error('Docker 请求失败：无法连接');
    const pool = { query: vi.fn(async () => ({ rows: [] })) };
    const sink = audit();
    const logger = { warn: vi.fn() };
    const sweeper = new OrphanContainerSweeper(runner, pool as any, sink, {
      stopGraceSeconds: 5,
      logger,
    });

    await expect(sweeper.onApplicationBootstrap()).resolves.toBeUndefined();

    expect(logger.warn).toHaveBeenCalled();
    expect(sink.record).toHaveBeenCalledWith(
      null,
      'container.cleanup.skipped',
      'startup',
      expect.objectContaining({ error: expect.stringContaining('无法连接') }),
    );
  });
});
