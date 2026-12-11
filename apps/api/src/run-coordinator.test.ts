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
  const pipeline = { nodes: [{ id: 'A', type: 'agent', deps: [] }] };
  const pool = {
    query: vi.fn(async () => ({
      rows: [{ id: 'run-1', state: runningState(), pipeline }],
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

function toolRun(status: 'ready' | 'waiting_external', nodeId: string) {
  const graph = {
    nodes: [{ id: nodeId, type: 'tool', deps: [], pluginId: 'test.tools', operationId: 'run' }],
  };
  let state = createRun({ runId: 'run-1', projectId: 'p1', pipeline: graph as any });
  if (status === 'waiting_external') {
    state = applyEvent(state, { id: 'start', type: 'node.start', nodeId });
    state = applyEvent(state, {
      id: 'external',
      type: 'node.external',
      nodeId,
      jobId: 'job-1',
    });
  }
  return {
    id: 'run-1',
    project_id: 'p1',
    pipeline_version_id: 'version-1',
    status: state.status,
    version: 1,
    state,
    pipeline: graph,
    created_by: 'account-1',
    created_at: '2026-12-10T00:00:00.000Z',
  };
}

function toolCoordinator(run: ReturnType<typeof toolRun>) {
  const pool = {
    query: vi.fn(async () => ({
      rows: [{ id: 'run-1', state: run.state, pipeline: run.pipeline }],
    })),
  };
  const runs = {
    appendSystem: vi.fn(async () => run.state),
    load: vi.fn(async () => run),
  };
  const runtime: AgentRuntime = {
    execute: vi.fn(async () => ({ ok: true as const })),
    shutdown: vi.fn(async () => {}),
  };
  const audit = { record: vi.fn(async () => {}) };
  const toolJobs = {
    start: vi.fn(async () => ({ kind: 'completed' as const })),
    cancel: vi.fn(async () => [] as string[]),
    cancelRun: vi.fn(async () => [] as string[]),
    resume: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
  };
  const coordinator = new RunCoordinator(
    pool as any,
    runs as any,
    runtime,
    new Runner(),
    audit as any,
    toolJobs as any,
  );
  return { coordinator, runs, toolJobs, audit };
}

describe('RunCoordinator tool nodes', () => {
  it('submits a ready tool node through the tool-job service', async () => {
    const { coordinator, toolJobs } = toolCoordinator(toolRun('ready', 'T'));

    await (coordinator as any).tick();

    expect(toolJobs.start).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'run-1', projectId: 'p1' }),
      'T',
    );
  });

  it('leaves a tool node ready while the external-job limit is reached', async () => {
    // Eight jobs already waiting fill the global external-job limit.
    const graph = {
      nodes: [
        { id: 'T', type: 'tool', deps: [], pluginId: 'test.tools', operationId: 'run' },
        ...Array.from({ length: 8 }, (_, index) => ({
          id: `W${index}`,
          type: 'tool',
          deps: [],
          pluginId: 'test.tools',
          operationId: 'run',
        })),
      ],
    };
    const run = { ...toolRun('ready', 'T'), pipeline: graph, state: createRun({ runId: 'run-1', projectId: 'p1', pipeline: graph as any }) };
    for (const index of [0, 1, 2, 3, 4, 5, 6, 7]) {
      run.state = applyEvent(run.state, { id: `s${index}`, type: 'node.start', nodeId: `W${index}` });
      run.state = applyEvent(run.state, { id: `e${index}`, type: 'node.external', nodeId: `W${index}`, jobId: `job-${index}` });
    }
    const { coordinator, toolJobs } = toolCoordinator(run);

    await (coordinator as any).tick();

    expect(toolJobs.start).not.toHaveBeenCalled();
  });

  it('cancels an interrupted tool node before requeueing it', async () => {
    const run = toolRun('ready', 'T');
    run.state = applyEvent(run.state, { id: 'start', type: 'node.start', nodeId: 'T' });
    const { coordinator, runs, toolJobs } = toolCoordinator(run);

    await (coordinator as any).recover();

    expect(toolJobs.cancel).toHaveBeenCalledWith('run-1', 'T');
    expect(runs.appendSystem).toHaveBeenCalledWith('run-1', {
      type: 'node.fail',
      nodeId: 'T',
      error: 'orchestrator restarted while the tool node was running',
    });
    expect(runs.appendSystem).toHaveBeenCalledWith('run-1', { type: 'node.retry', nodeId: 'T' });
  });

  it('resumes accepted external jobs on startup', async () => {
    const { coordinator, toolJobs } = toolCoordinator(toolRun('waiting_external', 'T'));

    await (coordinator as any).recover();

    expect(toolJobs.resume).toHaveBeenCalled();
    // A pending job is not an interrupted submit: its node is left alone.
    expect(toolJobs.cancel).not.toHaveBeenCalled();
  });
});

describe('RunCoordinator archive integration', () => {
  it('registers the runtime releaser and flushes pending archives on each tick', async () => {
    const pool = { query: vi.fn(async () => ({ rows: [] })) };
    const runs = { appendSystem: vi.fn(async () => ({})), recordUsage: vi.fn(async () => {}) };
    const runtime: AgentRuntime = {
      execute: vi.fn(async () => ({ ok: true as const })),
      shutdown: vi.fn(async () => {}),
    };
    const archive = {
      registerReleaser: vi.fn(),
      flushPending: vi.fn(async () => [] as string[]),
    };
    const coordinator = new RunCoordinator(
      pool as any,
      runs as any,
      runtime,
      new Runner(),
      { record: vi.fn(async () => {}) } as any,
      undefined,
      undefined,
      archive as any,
    );

    expect(archive.registerReleaser).toHaveBeenCalledWith(
      expect.objectContaining({
        stopWorkspace: expect.any(Function),
        cancelNodeJobs: expect.any(Function),
      }),
    );

    await (coordinator as any).tick();

    expect(archive.flushPending).toHaveBeenCalled();
  });
});
