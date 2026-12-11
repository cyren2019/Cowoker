import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentRuntime } from './agent-runtime';
import type {
  ContainerInfo,
  ContainerRunner,
  ContainerSpec,
  StopContainerOptions,
} from './container-runner';
import { applyEvent, createRun } from './engine';
import { RunCoordinator } from './runs';

class Runner implements ContainerRunner {
  readonly calls: string[] = [];
  readonly containers: ContainerInfo[] = [];
  removeError?: Error;

  async start(_spec: ContainerSpec) {
    throw new Error('not used');
  }
  async wait() {
    throw new Error('not used');
  }
  async stop(id: string, _options?: StopContainerOptions) {
    this.calls.push(`stop:${id}`);
  }
  async remove(id: string) {
    if (this.removeError) throw this.removeError;
    this.calls.push(`remove:${id}`);
  }
  async list(): Promise<ContainerInfo[]> {
    return this.containers;
  }
  async logs() {
    return '';
  }
}

function runningState() {
  let state = createRun({
    runId: 'run-1',
    projectId: 'p1',
    pipeline: { nodes: [{ id: 'A', type: 'agent', deps: [] }] },
  });
  state = applyEvent(state, { id: 'start-A', type: 'node.start', nodeId: 'A' });
  return state;
}

function coordinatorWith(runner: Runner) {
  const pool = {
    query: vi.fn(async () => ({
      rows: [{ id: 'run-1', state: runningState() }],
    })),
  };
  const calls: string[] = [];
  const runs = {
    appendSystem: vi.fn(async (_runId: string, event: { type: string }) => {
      calls.push(event.type);
      return runningState();
    }),
    recordUsage: vi.fn(async () => {}),
  };
  const runtime: AgentRuntime = {
    execute: vi.fn(async () => ({ ok: true as const })),
    shutdown: vi.fn(async () => {}),
  };
  const audit = { record: vi.fn(async () => {}) };
  const coordinator = new RunCoordinator(
    pool as any,
    runs as any,
    runtime,
    runner,
    audit as any,
  );
  return { coordinator, calls, runs, audit };
}

const originalMode = process.env.AGENT_RUNTIME;

afterEach(() => {
  if (originalMode === undefined) delete process.env.AGENT_RUNTIME;
  else process.env.AGENT_RUNTIME = originalMode;
});

describe('RunCoordinator recovery', () => {
  it('stops the old container before requeueing an interrupted node', async () => {
    process.env.AGENT_RUNTIME = 'container';
    const runner = new Runner();
    runner.containers.push({
      id: 'c1',
      name: 'c1',
      labels: {
        'cowoker.managed': 'true',
        'cowoker.kind': 'harness',
        'cowoker.run': 'run-1',
        'cowoker.node': 'A',
      },
      state: 'running',
      running: true,
    });
    const { coordinator, calls, runs } = coordinatorWith(runner);

    await (coordinator as any).recover();

    expect(runner.calls).toEqual(['stop:c1', 'remove:c1']);
    expect(calls).toEqual(['node.fail', 'node.retry']);
    expect(runs.appendSystem).toHaveBeenCalledWith('run-1', {
      type: 'node.fail',
      nodeId: 'A',
      error: 'orchestrator restarted while the node was running',
    });
  });

  it('does not requeue when the old container cannot be removed', async () => {
    process.env.AGENT_RUNTIME = 'container';
    const runner = new Runner();
    runner.removeError = new Error('docker unavailable');
    runner.containers.push({
      id: 'c1',
      name: 'c1',
      labels: {
        'cowoker.managed': 'true',
        'cowoker.kind': 'harness',
        'cowoker.run': 'run-1',
        'cowoker.node': 'A',
      },
      state: 'running',
      running: true,
    });
    const { coordinator, calls, audit } = coordinatorWith(runner);

    await (coordinator as any).recover();

    expect(runner.calls).toEqual(['stop:c1']);
    expect(calls).toEqual([]);
    expect(audit.record).toHaveBeenCalledWith(
      null,
      'container.orphan.removeFailed',
      'c1',
      expect.objectContaining({ error: 'docker unavailable' }),
    );
  });
});
