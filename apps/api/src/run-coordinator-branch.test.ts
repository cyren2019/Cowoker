import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { applyEvent, createRun } from './engine';
import { DATA_DIR, nodeDirectory } from './paths';
import { RunCoordinator } from './runs';
import type { AgentRuntime } from './agent-runtime';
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
  async start(_spec: ContainerSpec) {
    throw new Error('not used');
  }
  async wait() {
    throw new Error('not used');
  }
  async stop(_id: string) {
    throw new Error('not used');
  }
  async remove(_id: string) {
    throw new Error('not used');
  }
  async list(): Promise<ContainerInfo[]> {
    return [];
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

function coordinatorFor(run: any) {
  const pool = {
    query: vi.fn(async () => ({ rows: [{ id: 'run-1', state: run.state }] })),
  };
  const runs = {
    load: vi.fn(async () => run),
    appendSystem: vi.fn(async () => run.state),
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
    new Runner(),
    audit as any,
  );
  return { coordinator, runs, audit };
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
});