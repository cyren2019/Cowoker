import { Inject, Injectable, Optional, type OnApplicationBootstrap } from '@nestjs/common';
import { AuditService } from './audit';
import { recordAuditSafely, type AuditSink } from './audit-sink';
import {
  COWOKER_LABELS,
  HARNESS_CONTAINER_KIND,
  stopFailureAction,
  type ContainerInfo,
  type ContainerRunner,
} from './container-runner';
import { PG_POOL } from './db';
import { errorMessage } from './errors';
import { CONTAINER_RUNNER } from './runtime.tokens';

export const ACTIVE_RUNS_SQL =
  "select id from runs where status in ('running','paused','awaiting_decision')";

export interface StopContainersResult {
  removed: string[];
  failed: Array<{ id: string; error: string }>;
}

interface StopContainersOptions {
  runner: ContainerRunner;
  audit: AuditSink;
  containers: ContainerInfo[];
  removedAction: string;
  stopGraceSeconds?: number;
  extraDetail?: Record<string, unknown>;
}

async function stopAndRemove({
  runner,
  audit,
  containers,
  removedAction,
  stopGraceSeconds = 5,
  extraDetail = {},
}: StopContainersOptions): Promise<StopContainersResult> {
  const removed: string[] = [];
  const failed: Array<{ id: string; error: string }> = [];

  for (const container of containers) {
    const detail = {
      ...extraDetail,
      runId: container.labels[COWOKER_LABELS.run] ?? null,
      nodeId: container.labels[COWOKER_LABELS.node] ?? null,
    };

    try {
      await runner.stop(container.id, { graceSeconds: stopGraceSeconds });
    } catch (error) {
      await recordAuditSafely(
        audit,
        stopFailureAction(error),
        container.id,
        { ...detail, error: errorMessage(error) },
        'container cleanup',
      );
    }

    try {
      await runner.remove(container.id);
      removed.push(container.id);
      await recordAuditSafely(audit, removedAction, container.id, detail, 'container cleanup');
    } catch (error) {
      const message = errorMessage(error);
      failed.push({ id: container.id, error: message });
      await recordAuditSafely(
        audit,
        'container.orphan.removeFailed',
        container.id,
        { ...detail, error: message },
        'container cleanup',
      );
    }
  }

  return { removed, failed };
}

export interface SweepOrphanContainersOptions {
  runner: ContainerRunner;
  activeRunIds: Set<string>;
  audit: AuditSink;
  stopGraceSeconds?: number;
}

/**
 * Removes harness containers whose run is no longer active. A container with
 * no run label counts as orphaned: nothing can resume it.
 */
export async function sweepOrphanContainers({
  runner,
  activeRunIds,
  audit,
  stopGraceSeconds = 5,
}: SweepOrphanContainersOptions): Promise<StopContainersResult> {
  const containers = await runner.list(
    {
      [COWOKER_LABELS.managed]: 'true',
      [COWOKER_LABELS.kind]: HARNESS_CONTAINER_KIND,
    },
    { all: true },
  );

  const orphans = containers.filter((container) => {
    const runId = container.labels[COWOKER_LABELS.run];
    return !runId || !activeRunIds.has(runId);
  });

  return stopAndRemove({
    runner,
    audit,
    containers: orphans,
    removedAction: 'container.orphan.removed',
    stopGraceSeconds,
  });
}

export interface StopNodeContainersOptions {
  runner: ContainerRunner;
  audit: AuditSink;
  runId: string;
  nodeId: string;
  stopGraceSeconds?: number;
}

/**
 * Stops the previous harness container before an interrupted node is requeued.
 * ADR-0008: never retry while the old container may still write the node
 * private directory.
 */
export async function stopHarnessContainersForNode({
  runner,
  audit,
  runId,
  nodeId,
  stopGraceSeconds = 5,
}: StopNodeContainersOptions): Promise<StopContainersResult> {
  const containers = await runner.list(
    {
      [COWOKER_LABELS.managed]: 'true',
      [COWOKER_LABELS.kind]: HARNESS_CONTAINER_KIND,
      [COWOKER_LABELS.run]: runId,
      [COWOKER_LABELS.node]: nodeId,
    },
    { all: true },
  );

  return stopAndRemove({
    runner,
    audit,
    containers,
    removedAction: 'container.recovery.stopped',
    stopGraceSeconds,
  });
}

interface RunLookup {
  query(text: string): Promise<{ rows: Array<{ id: string }> }>;
}

interface SweeperOptions {
  stopGraceSeconds?: number;
  logger?: Pick<Console, 'warn'>;
}

@Injectable()
export class OrphanContainerSweeper implements OnApplicationBootstrap {
  constructor(
    @Inject(CONTAINER_RUNNER) private readonly runner: ContainerRunner,
    @Inject(PG_POOL) private readonly pool: RunLookup,
    private readonly audit: AuditService,
    @Optional() private readonly options: SweeperOptions = {},
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const logger = this.options.logger ?? console;
    try {
      const { rows } = await this.pool.query(ACTIVE_RUNS_SQL);
      const result = await sweepOrphanContainers({
        runner: this.runner,
        activeRunIds: new Set(rows.map((row) => row.id)),
        audit: this.audit,
        stopGraceSeconds: this.options.stopGraceSeconds,
      });

      if (result.removed.length) {
        console.log(`[container] 清理了 ${result.removed.length} 个孤儿容器`);
      }
      for (const failure of result.failed) {
        logger.warn(`[container] 孤儿容器 ${failure.id} 删除失败：${failure.error}`);
      }
    } catch (error) {
      // Docker may be unavailable outside the compose deployment; the API
      // must still start so human nodes and the fake demo keep working.
      const message = errorMessage(error);
      logger.warn(`[container] 启动清理跳过：${message}`);
      await recordAuditSafely(
        this.audit,
        'container.cleanup.skipped',
        'startup',
        { error: message },
        'container cleanup',
      );
    }
  }
}
