import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { applyEvent, createRun } from './engine';
import { DATA_DIR, nodeDirectory } from './paths';
import { RunCoordinator } from './runs';
import type { AgentExecution, AgentRuntime } from './agent-runtime';
import { DECISION_RESULT_FILE } from './branch';
import type { ContainerInfo, ContainerRunner, ContainerSpec } from './container-runner';

vi.mock('./paths', async () => {
  const fs = await import('node:fs');
  const osModule = await import('node:os');
  const pathModule = await import('node:path');
  const root = fs.mkdtempSync(pathModule.join(osModule.tmpdir(), 'cowoker-branch-coordinator-'));
  return {
    DATA_DIR: root,
    nodeDirectory: (projectId: string, nodeId: string) =>
      pathModule.join(root, projectId, nodeId),
    projectSharedDirectory: (projectId: string) =>
      pathModule.join(root, projectId, 'shared'),
  };
});

afterAll(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
});

class Runner implements ContainerRunner {
  readonly calls: string[] = [];
  readonly containers: ContainerInfo[] = [];

  async start(_spec: ContainerSpec) {
    throw new Error('not used');
  }
  async wait() {
    throw new Error('not used');
  }
  async stop(id: string) {
    this.calls.push(`stop:${id}`);
  }
  async remove(id: string) {
    this.calls.push(`remove:${id}`);
  }
  async list(): Promise<ContainerInfo[]> {
    return this.containers;
  }
  async logs() {
    return '';
  }
}

const pipeline = {
  nodes: [
    { id: 'start', type: 'agent', deps: [] },
    { id: 'calc', type: 'tool', deps: ['start'], pluginId: 'test.tools', operationId: 'run' },
    {
      id: 'gate',
      type: 'branch',
      deps: ['calc'],
      formula: 'nodes.calc.result.score >= 60',
      branchMap: { pass: 'left', fail: 'right' },
      branches: ['left', 'right'],
      env: {},
    },
    { id: 'left', type: 'agent', deps: ['gate'] },
    { id: 'right', type: 'agent', deps: ['gate'] },
  ],
};

function runWith(score?: number) {
  let state = createRun({ runId: 'run-1', projectId: 'p1', pipeline: pipeline as any });
  for (const id of ['start', 'calc']) {
    state = applyEvent(state, { id: `start-${id}`, type: 'node.start', nodeId: id });
    state = applyEvent(state, {
      id: `done-${id}`,
      type: 'node.done',
      nodeId: id,
      ...(score === undefined ? {} : { result: { score } }),
    });
  }
  return {
    id: 'run-1',
    project_id: 'p1',
    pipeline_version_id: 'version-1',
    status: state.status,
    version: 1,
    state,
    pipeline,
    created_by: 'account-1',
    created_at: '2026-12-11T00:00:00.000Z',
  };
}

function coordinatorFor(
  run: any,
  execute?: AgentRuntime['execute'],
  cancel?: AgentRuntime['cancel'],
  runner: Runner = new Runner(),
) {
  const pool = {
    query: vi.fn(async () => ({
      rows: [{ id: 'run-1', state: run.state, pipeline: run.pipeline }],
    })),
  };
  const runs = {
    load: vi.fn(async () => run),
    appendSystem: vi.fn(async () => run.state),
    recordUsage: vi.fn(async () => {}),
  };
  const runtime: AgentRuntime = {
    execute: vi.fn(execute ?? (async () => ({ ok: true as const }))),
    cancel: cancel ? vi.fn(cancel) : vi.fn(async () => {}),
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
  return { coordinator, runs, audit, runtime, runner };
}

const agentPipeline = {
  nodes: [
    { id: 'start', type: 'agent', deps: [] },
    { id: 'calc', type: 'tool', deps: ['start'], pluginId: 'test.tools', operationId: 'run' },
    {
      id: 'gate',
      type: 'branch',
      deps: ['calc'],
      mode: 'agent',
      model: 'deepseek/deepseek-flash',
      prompt: '判断上游结果是否达标。',
      resultSchema: {
        type: 'object',
        required: ['pass', 'reason'],
        properties: { pass: { type: 'boolean' }, reason: { type: 'string' } },
      },
      timeoutSeconds: 1,
      branchMap: { pass: 'left', fail: 'right' },
      branches: ['left', 'right'],
    },
    { id: 'left', type: 'agent', deps: ['gate'] },
    { id: 'right', type: 'agent', deps: ['gate'] },
  ],
};

function agentRun() {
  let state = createRun({ runId: 'run-1', projectId: 'p1', pipeline: agentPipeline as any });
  for (const id of ['start', 'calc']) {
    state = applyEvent(state, { id: `start-${id}`, type: 'node.start', nodeId: id });
    state = applyEvent(state, { id: `done-${id}`, type: 'node.done', nodeId: id });
  }
  return {
    id: 'run-1',
    project_id: 'p1',
    pipeline_version_id: 'version-1',
    status: state.status,
    version: 1,
    state,
    pipeline: agentPipeline,
    created_by: 'account-1',
    created_at: '2026-12-11T00:00:00.000Z',
  };
}

/** The coordinator launches executions in the background; wait for the rows. */
async function waitFor(assertion: () => void): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      assertion();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  assertion();
}

function writeJudgment(input: AgentExecution, judgment: unknown): void {
  mkdirSync(input.nodeDir, { recursive: true });
  writeFileSync(
    path.join(input.nodeDir, DECISION_RESULT_FILE),
    JSON.stringify(judgment),
    'utf8',
  );
}

describe('RunCoordinator branch nodes', () => {
  it('evaluates a ready branch, writes the decision and emits selected', async () => {
    const run = runWith(82);
    const { coordinator, runs } = coordinatorFor(run);

    await (coordinator as any).tick();

    expect(runs.appendSystem).toHaveBeenCalledWith('run-1', {
      type: 'node.start',
      nodeId: 'gate',
    });
    expect(runs.appendSystem).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({
        type: 'node.done',
        nodeId: 'gate',
        selected: 'left',
        pass: true,
      }),
    );
    const decision = JSON.parse(
      readFileSync(path.join(nodeDirectory('p1', 'gate'), 'decision.json'), 'utf8'),
    );
    expect(decision).toMatchObject({ pass: true, selected: 'left' });
    expect(decision.reason).toContain('left');
  });

  it('fails the node without emitting selected when a variable is missing', async () => {
    const run = runWith(undefined);
    const { coordinator, runs } = coordinatorFor(run);

    await (coordinator as any).tick();

    expect(runs.appendSystem).toHaveBeenCalledWith('run-1', {
      type: 'node.start',
      nodeId: 'gate',
    });
    expect(runs.appendSystem).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({
        type: 'node.fail',
        nodeId: 'gate',
        error: expect.stringContaining('变量缺失'),
      }),
    );
    expect(runs.appendSystem).not.toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ type: 'node.done' }),
    );
  });

  it('requeues an interrupted branch node after a restart', async () => {
    const run = runWith(82);
    run.state = applyEvent(run.state, {
      id: 'gate-start',
      type: 'node.start',
      nodeId: 'gate',
    });
    const { coordinator, runs } = coordinatorFor(run);

    await (coordinator as any).recover();

    expect(runs.appendSystem).toHaveBeenCalledWith('run-1', {
      type: 'node.fail',
      nodeId: 'gate',
      error: 'orchestrator restarted while the branch node was evaluating',
    });
    expect(runs.appendSystem).toHaveBeenCalledWith('run-1', {
      type: 'node.retry',
      nodeId: 'gate',
    });
  });

  it('runs an agent-mode branch through the runtime and selects the pass branch', async () => {
    const run = agentRun();
    const { coordinator, runs, runtime } = coordinatorFor(run, async (input) => {
      writeJudgment(input as AgentExecution, {
        pass: true,
        reason: '上游达标。',
        branch: 'left',
      });
      return { ok: true as const, summary: 'judged' };
    });

    await (coordinator as any).tick();
    await waitFor(() => {
      expect(runs.appendSystem).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          type: 'node.done',
          nodeId: 'gate',
          selected: 'left',
          pass: true,
        }),
      );
    });

    expect(runtime.execute).toHaveBeenCalledTimes(1);
    const execution = (runtime.execute as any).mock.calls[0][0] as AgentExecution;
    expect(execution).toMatchObject({
      nodeId: 'gate',
      model: 'deepseek/deepseek-flash',
      prompt: '判断上游结果是否达标。',
      timeoutMs: 1000,
      decision: {
        resultFile: DECISION_RESULT_FILE,
        branchMap: { pass: 'left', fail: 'right' },
      },
    });
    const artifact = JSON.parse(
      readFileSync(path.join(nodeDirectory('p1', 'gate'), 'decision.json'), 'utf8'),
    );
    expect(artifact).toMatchObject({ mode: 'agent', pass: true, selected: 'left' });
  });

  it('selects the fail branch for a false agent verdict', async () => {
    const run = agentRun();
    const { coordinator, runs } = coordinatorFor(run, async (input) => {
      writeJudgment(input as AgentExecution, {
        pass: false,
        reason: '上游不达标。',
        branch: 'right',
      });
      return { ok: true as const, summary: 'judged' };
    });

    await (coordinator as any).tick();
    await waitFor(() => {
      expect(runs.appendSystem).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ type: 'node.done', nodeId: 'gate', selected: 'right' }),
      );
    });
  });

  it('fails the agent branch on a schema violation without selecting a branch', async () => {
    const run = agentRun();
    const { coordinator, runs } = coordinatorFor(run, async (input) => {
      writeJudgment(input as AgentExecution, { pass: 'yes', reason: '类型错误' });
      return { ok: true as const, summary: 'judged' };
    });

    await (coordinator as any).tick();
    await waitFor(() => {
      expect(runs.appendSystem).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          type: 'node.fail',
          nodeId: 'gate',
          error: expect.stringContaining('schema'),
        }),
      );
    });
    expect(runs.appendSystem).not.toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ type: 'node.done' }),
    );
  });

  it('fails the agent branch on timeout and cancels the harness session', async () => {
    const run = agentRun();
    (run.pipeline.nodes[2] as any).timeoutSeconds = 0.01;
    const { coordinator, runs, runtime } = coordinatorFor(
      run,
      () => new Promise(() => {}),
    );

    await (coordinator as any).tick();
    await waitFor(() => {
      expect(runs.appendSystem).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          type: 'node.fail',
          nodeId: 'gate',
          error: expect.stringContaining('超时'),
        }),
      );
    });

    expect(runtime.cancel).toHaveBeenCalledWith({ runId: 'run-1', nodeId: 'gate' });
    expect(runs.appendSystem).not.toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ type: 'node.done' }),
    );
  });

  it('stops the old harness container before requeueing an interrupted agent branch', async () => {
    const originalMode = process.env.AGENT_RUNTIME;
    process.env.AGENT_RUNTIME = 'container';
    try {
      const run = agentRun();
      run.state = applyEvent(run.state, {
        id: 'gate-start',
        type: 'node.start',
        nodeId: 'gate',
      });
      const runner = new Runner();
      runner.containers.push({
        id: 'c1',
        name: 'c1',
        labels: {
          'cowoker.managed': 'true',
          'cowoker.kind': 'harness',
          'cowoker.run': 'run-1',
          'cowoker.node': 'gate',
        },
        state: 'running',
        running: true,
      });
      const { coordinator, runs } = coordinatorFor(run, undefined, undefined, runner);

      await (coordinator as any).recover();

      expect(runner.calls).toEqual(['stop:c1', 'remove:c1']);
      expect(runs.appendSystem).toHaveBeenCalledWith('run-1', {
        type: 'node.fail',
        nodeId: 'gate',
        error: 'orchestrator restarted while the node was running',
      });
      expect(runs.appendSystem).toHaveBeenCalledWith('run-1', {
        type: 'node.retry',
        nodeId: 'gate',
      });
    } finally {
      if (originalMode === undefined) delete process.env.AGENT_RUNTIME;
      else process.env.AGENT_RUNTIME = originalMode;
    }
  });
});