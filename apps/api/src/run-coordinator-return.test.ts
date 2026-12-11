import { rmSync } from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { AgentExecution, AgentRuntime } from './agent-runtime';
import type { ContainerInfo, ContainerRunner, ContainerSpec } from './container-runner';
import { createRun, type RunState } from './engine';
import { DATA_DIR } from './paths';
import { RunCoordinator } from './runs';

vi.mock('./paths', async () => {
  const fs = await import('node:fs');
  const osModule = await import('node:os');
  const pathModule = await import('node:path');
  const root = fs.mkdtempSync(pathModule.join(osModule.tmpdir(), 'cowoker-return-coordinator-'));
  return {
    DATA_DIR: root,
    PLUGINS_DIR: pathModule.join(root, 'plugins'),
    projectDirectory: (projectId: string) => pathModule.join(root, projectId),
    nodeDirectory: (projectId: string, nodeId: string) =>
      pathModule.join(root, projectId, nodeId),
    projectSharedDirectory: (projectId: string) =>
      pathModule.join(root, projectId, 'shared'),
    projectMetadataDirectory: (projectId: string) =>
      pathModule.join(root, projectId, '.cowoker'),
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

const returnPackage = {
  round: 2,
  finishedRound: 1,
  from: 'R',
  to: 'A',
  reason: '载荷数值不对，需要重算。',
  nodes: {
    A: {
      artifacts: [
        { path: 'out/result.md', size: 10, sha256: 'abc123' },
      ],
    },
  },
  targetArtifacts: [{ path: 'out/result.md', size: 10, sha256: 'abc123' }],
  memory: [{ path: 'memo.md', size: 6, content: '核对工况' }],
};

function runWith(nodes: RunState['nodes'], round: number, pipeline: unknown) {
  let state = createRun({ runId: 'run-1', projectId: 'p1', pipeline: pipeline as any });
  state = { ...state, round, nodes };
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

function coordinatorFor(run: any, captured: AgentExecution[]) {
  const pool = {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('from run_rounds')) {
        return { rows: [{ package: returnPackage }] };
      }
      if (sql.includes('select id from runs')) {
        return { rows: [{ id: 'run-1' }] };
      }
      return { rows: [{ id: 'run-1', state: run.state, pipeline: run.pipeline }] };
    }),
  };
  const runs = {
    load: vi.fn(async () => run),
    appendSystem: vi.fn(async () => run.state),
    recordUsage: vi.fn(async () => {}),
  };
  const runtime: AgentRuntime = {
    execute: vi.fn(async (execution: AgentExecution) => {
      captured.push(execution);
      return { ok: true as const };
    }),
    cancel: vi.fn(async () => {}),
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
  return { coordinator, runtime, runs };
}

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

describe('return package injection', () => {
  it('adds the package to the reset node session execution', async () => {
    const pipeline = { nodes: [{ id: 'A', type: 'agent', deps: [] }] };
    const base = createRun({ runId: 'run-1', projectId: 'p1', pipeline: pipeline as any });
    const state = {
      ...base,
      round: 2,
      nodes: { A: { ...base.nodes.A, round: 2 } },
    };
    const run = runWith(state.nodes, 2, pipeline);
    const captured: AgentExecution[] = [];
    const { coordinator } = coordinatorFor(run, captured);

    await (coordinator as any).tick();
    await waitFor(() => expect(captured).toHaveLength(1));

    expect(captured[0]).toMatchObject({
      nodeId: 'A',
      round: 2,
      returnPackage: {
        round: 2,
        finishedRound: 1,
        from: 'R',
        to: 'A',
        reason: '载荷数值不对，需要重算。',
        artifacts: [{ path: 'out/result.md', size: 10, sha256: 'abc123' }],
        memory: [{ path: 'memo.md', size: 6, content: '核对工况' }],
      },
    });
  });

  it('does not inject the package into an independent branch on an older round', async () => {
    const pipeline = {
      nodes: [
        { id: 'A', type: 'agent', deps: [] },
        { id: 'B', type: 'agent', deps: [] },
      ],
    };
    const base = createRun({ runId: 'run-1', projectId: 'p1', pipeline: pipeline as any });
    const state = {
      ...base,
      round: 2,
      nodes: {
        A: { ...base.nodes.A, round: 2 },
        B: { ...base.nodes.B, round: 1 },
      },
    };
    const run = runWith(state.nodes, 2, pipeline);
    const captured: AgentExecution[] = [];
    const { coordinator } = coordinatorFor(run, captured);

    await (coordinator as any).tick();
    await waitFor(() => expect(captured).toHaveLength(2));

    const a = captured.find((item) => item.nodeId === 'A')!;
    const b = captured.find((item) => item.nodeId === 'B')!;
    expect(a.returnPackage?.reason).toBe('载荷数值不对，需要重算。');
    expect(b.returnPackage).toBeNull();
  });
});