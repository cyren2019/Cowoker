import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentRuntime } from './agent-runtime';
import { applyEvent, createRun, type RunState } from './engine';
import { DATA_DIR, nodeDirectory } from './paths';
import { RunService } from './runs';

vi.mock('./paths', async () => {
  const fs = await import('node:fs');
  const osModule = await import('node:os');
  const pathModule = await import('node:path');
  const root = fs.mkdtempSync(pathModule.join(osModule.tmpdir(), 'cowoker-return-'));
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

const account = {
  id: 'account-1',
  username: 'reviewer',
  displayName: '评审员',
  isAdmin: false,
} as any;

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function write(root: string, relative: string, content: string): void {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/**
 * Round directories are read-only on POSIX; the test teardown has to restore
 * write permission before removing the temp tree.
 */
function chmodTreeWritable(root: string): void {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      try {
        chmodSync(full, 0o755);
      } catch {}
      chmodTreeWritable(full);
    }
  }
}

afterAll(() => {
  chmodTreeWritable(DATA_DIR);
  rmSync(DATA_DIR, { recursive: true, force: true });
});

afterEach(() => {
  chmodTreeWritable(path.join(DATA_DIR, 'p1'));
  rmSync(path.join(DATA_DIR, 'p1'), { recursive: true, force: true });
});

const mainGraph = {
  nodes: [
    {
      id: 'A',
      type: 'agent',
      deps: [],
      artifactSpecs: [{ name: '结果', glob: 'out/*.md', required: true }],
    },
    {
      id: 'B',
      type: 'agent',
      deps: ['A'],
      artifactSpecs: [{ name: 'B 报告', glob: 'report.txt', required: false }],
    },
    { id: 'R', type: 'human', deps: ['B'], assigneeId: 'account-1' },
    { id: 'D', type: 'agent', deps: [], artifactSpecs: [{ name: '独立', glob: 'done.txt' }] },
  ],
};

function complete(state: RunState, nodeId: string): RunState {
  state = applyEvent(state, { id: `start-${nodeId}-${state.round}`, type: 'node.start', nodeId });
  return applyEvent(state, { id: `done-${nodeId}-${state.round}`, type: 'node.done', nodeId });
}

function mainState(): RunState {
  let state = createRun({ runId: 'run-1', projectId: 'p1', pipeline: mainGraph as any });
  state = complete(state, 'D');
  state = complete(state, 'A');
  state = complete(state, 'B');
  state = applyEvent(state, { id: 'start-R', type: 'node.start', nodeId: 'R' });
  return state;
}

interface FakeOptions {
  state: RunState;
  pipeline?: unknown;
  toolJobs?: any;
  runtime?: AgentRuntime;
  workspaces?: any;
  roundRows?: any[];
}

function setup(options: FakeOptions) {
  const pipeline = options.pipeline ?? mainGraph;
  let current = {
    id: 'run-1',
    project_id: 'p1',
    pipeline_version_id: 'version-1',
    status: options.state.status,
    version: 1,
    state: options.state,
    pipeline,
    created_by: 'owner',
    created_at: '2026-12-11T00:00:00.000Z',
  };
  let roundRows = [...(options.roundRows ?? [])];

  const client = {
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql.includes('select state, version')) {
        return { rows: [{ state: current.state, version: current.version }], rowCount: 1 };
      }
      if (sql.includes('insert into run_events')) {
        return { rows: [{ seq: 1 }], rowCount: 1 };
      }
      if (sql.includes('update runs')) {
        const next = JSON.parse(String(values?.[0])) as RunState;
        current = { ...current, state: next, status: next.status, version: current.version + 1 };
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }),
    release: vi.fn(),
  };

  const pool = {
    connect: vi.fn(async () => client),
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql.includes('from runs where id')) return { rows: [current] };
      if (sql.includes('insert into run_rounds')) {
        const pkg = JSON.parse(String(values?.[6]));
        const row = {
          run_id: values?.[0],
          round: values?.[1],
          finished_round: values?.[2],
          from_node: values?.[3],
          to_node: values?.[4],
          reason: values?.[5],
          package: pkg,
          created_at: '2026-12-11T00:00:01.000Z',
        };
        roundRows = roundRows.filter(
          (item) => !(item.run_id === row.run_id && Number(item.round) === Number(row.round)),
        );
        roundRows.push(row);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('delete from run_rounds')) {
        roundRows = roundRows.filter(
          (item) =>
            !(item.run_id === values?.[0] && Number(item.round) === Number(values?.[1])),
        );
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('from run_rounds')) {
        if (sql.includes('and round = $2')) {
          return {
            rows: roundRows.filter(
              (item) =>
                item.run_id === values?.[0] && Number(item.round) === Number(values?.[1]),
            ),
          };
        }
        return {
          rows: roundRows
            .filter((item) => item.run_id === values?.[0])
            .sort((a, b) => Number(a.round) - Number(b.round)),
        };
      }
      return { rows: [] };
    }),
  };

  const projects = { access: vi.fn(async () => ({})) };
  const audit = { record: vi.fn(async () => {}) };
  const runtime: AgentRuntime =
    options.runtime ??
    ({
      execute: vi.fn(async () => ({ ok: true as const })),
      cancel: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    } as AgentRuntime);
  const workspaces = options.workspaces ?? {
    stop: vi.fn(async () => true),
    stopAllForProject: vi.fn(async () => 1),
  };

  const service = new RunService(
    pool as any,
    projects as any,
    audit as any,
    runtime,
    workspaces as any,
    undefined,
    {} as any,
    options.toolJobs,
  );

  return {
    service,
    client,
    pool,
    projects,
    audit,
    runtime,
    workspaces,
    toolJobs: options.toolJobs,
    getState: () => current.state,
    getRoundRows: () => roundRows,
  };
}

describe('human return validation', () => {
  it('rejects a target that is not an ancestor of the submitting node', async () => {
    const { service, runtime, workspaces } = setup({ state: mainState() });

    const error = await service
      .humanAction(account, 'run-1', 'R', 'submit', '', {
        return: { to: 'D', reason: '重做' },
      })
      .catch((caught) => caught);

    expect(error).toBeInstanceOf(BadRequestException);
    expect(error.message).toContain('祖先');
    expect(runtime.cancel).not.toHaveBeenCalled();
    expect(workspaces.stop).not.toHaveBeenCalled();
  });

  it('rejects an unknown target and an empty reason', async () => {
    const { service } = setup({ state: mainState() });

    await expect(
      service.humanAction(account, 'run-1', 'R', 'submit', '', {
        return: { to: 'missing', reason: '重做' },
      }),
    ).rejects.toThrow(/祖先|不存在/);

    await expect(
      service.humanAction(account, 'run-1', 'R', 'submit', '', {
        return: { to: 'A', reason: '   ' },
      }),
    ).rejects.toThrow(/退回说明/);
  });
});

describe('human return opens a new round', () => {
  function seedFiles(): void {
    write(nodeDirectory('p1', 'A'), 'out/result.md', 'target-result');
    write(nodeDirectory('p1', 'A'), 'notes.txt', 'keep me');
    write(nodeDirectory('p1', 'A'), '.cowoker/memory/memo.md', 'remember this');
    write(nodeDirectory('p1', 'B'), 'report.txt', 'b-report');
    write(nodeDirectory('p1', 'B'), 'aux.txt', 'b-aux');
    write(nodeDirectory('p1', 'D'), 'done.txt', 'independent');
  }

  it('archives and cleans the target subtree, persists the package and keeps independent branches', async () => {
    seedFiles();
    const { service, getState, getRoundRows, workspaces, audit, projects } = setup({
      state: mainState(),
    });

    const result = await service.humanAction(account, 'run-1', 'R', 'submit', '', {
      return: { to: 'A', reason: '结果不对' },
    });

    const state = getState();
    expect(result.state.round).toBe(2);
    expect(state.status).toBe('running');
    expect(state.nodes.A.status).toBe('ready');
    expect(state.nodes.B.status).toBe('blocked');
    expect(state.nodes.R.status).toBe('blocked');
    expect(state.nodes.D.status).toBe('done');
    expect(state.returnBudget.A).toEqual({ count: 1, limit: 3 });
    expect(state.returns).toEqual([{ round: 2, from: 'R', to: 'A', reason: '结果不对' }]);

    // Declared deliverables are deleted; auxiliary and platform files remain.
    expect(existsSync(path.join(nodeDirectory('p1', 'A'), 'out/result.md'))).toBe(false);
    expect(existsSync(path.join(nodeDirectory('p1', 'A'), 'out'))).toBe(true);
    expect(readFileSync(path.join(nodeDirectory('p1', 'A'), 'notes.txt'), 'utf8')).toBe('keep me');
    expect(
      readFileSync(path.join(nodeDirectory('p1', 'A'), '.cowoker/memory/memo.md'), 'utf8'),
    ).toBe('remember this');
    expect(existsSync(path.join(nodeDirectory('p1', 'B'), 'report.txt'))).toBe(false);
    expect(existsSync(path.join(nodeDirectory('p1', 'B'), 'aux.txt'))).toBe(true);
    // An independent branch is not part of the reset set.
    expect(readFileSync(path.join(nodeDirectory('p1', 'D'), 'done.txt'), 'utf8')).toBe('independent');

    // Snapshot happens before deletion and contains the whole directory.
    const snapshot = path.join(nodeDirectory('p1', 'A'), '.rounds', '1');
    expect(readFileSync(path.join(snapshot, 'out/result.md'), 'utf8')).toBe('target-result');
    expect(readFileSync(path.join(snapshot, 'notes.txt'), 'utf8')).toBe('keep me');
    expect(existsSync(path.join(nodeDirectory('p1', 'D'), '.rounds'))).toBe(false);

    const rows = getRoundRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      run_id: 'run-1',
      round: 2,
      finished_round: 1,
      from_node: 'R',
      to_node: 'A',
      reason: '结果不对',
      package: {
        round: 2,
        finishedRound: 1,
        from: 'R',
        to: 'A',
        reason: '结果不对',
        targetArtifacts: [
          { path: 'notes.txt', size: 7, sha256: sha256('keep me') },
          { path: 'out/result.md', size: 13, sha256: sha256('target-result') },
        ],
        memory: [{ path: 'memo.md', size: 13, content: 'remember this' }],
      },
    });
    expect(projects.access).toHaveBeenCalledWith(account, 'p1');
    expect(workspaces.stop).toHaveBeenCalledWith('p1', 'R', 'submitted');
    expect(audit.record).toHaveBeenCalledWith(
      account,
      'run.node.submit',
      'run-1',
      expect.objectContaining({
        nodeId: 'R',
        return: { to: 'A', reason: '结果不对' },
      }),
    );
  });

  it('stops a running descendant session and workspace before returning', async () => {
    const pipeline = {
      nodes: [
        { id: 'A', type: 'agent', deps: [] },
        { id: 'B', type: 'agent', deps: ['A'] },
        { id: 'R', type: 'human', deps: ['B'], assigneeId: 'account-1' },
        { id: 'C', type: 'agent', deps: ['A'] },
      ],
    };
    let state = createRun({ runId: 'run-1', projectId: 'p1', pipeline: pipeline as any });
    state = complete(state, 'A');
    state = complete(state, 'B');
    state = applyEvent(state, { id: 'start-R', type: 'node.start', nodeId: 'R' });
    state = applyEvent(state, { id: 'start-C', type: 'node.start', nodeId: 'C' });
    const { service, getState, runtime, workspaces, audit } = setup({ state, pipeline });

    const result = await service.humanAction(account, 'run-1', 'R', 'submit', '', {
      return: { to: 'A', reason: '重做' },
    });

    expect(runtime.cancel).toHaveBeenCalledWith({ runId: 'run-1', nodeId: 'C' });
    expect(workspaces.stop).toHaveBeenCalledWith('p1', 'C', 'returned');
    expect(audit.record).toHaveBeenCalledWith(null, 'run.event', 'run-1', {
      type: 'node.cancel',
      nodeId: 'C',
      source: 'system',
      before: 'running',
      after: 'cancelled',
    });
    expect(audit.record).toHaveBeenCalledWith(
      account,
      'run.return.stopped',
      'run-1',
      expect.objectContaining({ nodeId: 'C', status: 'running' }),
    );
    // The descendant is reset by the return, not left cancelled.
    expect(result.state.nodes.C.status).toBe('blocked');
    expect(getState().nodes.C.status).toBe('blocked');
  });

  it('cancels a waiting external tool job of a descendant', async () => {
    const pipeline = {
      nodes: [
        { id: 'A', type: 'agent', deps: [] },
        { id: 'R', type: 'human', deps: ['A'], assigneeId: 'account-1' },
        { id: 'T', type: 'tool', deps: ['A'], pluginId: 'test.tools', operationId: 'run' },
      ],
    };
    let state = createRun({ runId: 'run-1', projectId: 'p1', pipeline: pipeline as any });
    state = complete(state, 'A');
    state = applyEvent(state, { id: 'start-R', type: 'node.start', nodeId: 'R' });
    state = applyEvent(state, { id: 'start-T', type: 'node.start', nodeId: 'T' });
    state = applyEvent(state, { id: 'external-T', type: 'node.external', nodeId: 'T', jobId: 'job-1' });
    const toolJobs = {
      cancel: vi.fn(async () => ['job-1']),
      cancelRun: vi.fn(async () => []),
    };
    const { service, getState, toolJobs: jobs, audit } = setup({ state, pipeline, toolJobs });

    const result = await service.humanAction(account, 'run-1', 'R', 'submit', '', {
      return: { to: 'A', reason: '重做' },
    });

    expect(jobs.cancel).toHaveBeenCalledWith('run-1', 'T');
    expect(audit.record).toHaveBeenCalledWith(null, 'tool.job.cancelled', 'run-1', {
      nodeId: 'T',
      jobIds: ['job-1'],
    });
    expect(result.state.nodes.T.status).toBe('blocked');
    expect(getState().nodes.T.jobId).toBeUndefined();
  });
});

describe('return budget over the configured limit', () => {
  const pipeline = {
    nodes: [
      { id: 'A', type: 'agent', deps: [], returnLimit: 1, artifactSpecs: [{ name: '产出', glob: 'out.md' }] },
      { id: 'R', type: 'human', deps: ['A'], assigneeId: 'account-1' },
    ],
  };

  function oneReturnDone(): RunState {
    let state = createRun({ runId: 'run-1', projectId: 'p1', pipeline: pipeline as any });
    state = complete(state, 'A');
    state = applyEvent(state, { id: 'start-R-1', type: 'node.start', nodeId: 'R' });
    state = applyEvent(state, {
      id: 'return-1',
      type: 'node.done',
      nodeId: 'R',
      return: { to: 'A', reason: 'first' },
    });
    state = complete(state, 'A');
    return applyEvent(state, { id: 'start-R-2', type: 'node.start', nodeId: 'R' });
  }

  it('sets awaiting_decision and pendingReturn without starting a round', async () => {
    write(nodeDirectory('p1', 'A'), 'out.md', 'work');
    const { service, getState, getRoundRows, workspaces } = setup({ state: oneReturnDone(), pipeline });

    const result = await service.humanAction(account, 'run-1', 'R', 'submit', '', {
      return: { to: 'A', reason: 'again' },
    });

    const state = getState();
    expect(result.state.status).toBe('awaiting_decision');
    expect(state.pendingReturn).toEqual({ from: 'R', to: 'A', reason: 'again' });
    expect(state.round).toBe(2);
    expect(existsSync(path.join(nodeDirectory('p1', 'A'), '.rounds', '2'))).toBe(false);
    expect(getRoundRows()).toHaveLength(0);
    expect(workspaces.stop).toHaveBeenCalledWith('p1', 'R', 'submitted');
  });

  it('archives the pending round when the owner adds a round', async () => {
    write(nodeDirectory('p1', 'A'), 'out.md', 'work');
    const { service, getState, getRoundRows } = setup({ state: oneReturnDone(), pipeline });

    await service.humanAction(account, 'run-1', 'R', 'submit', '', {
      return: { to: 'A', reason: 'again' },
    });
    const result = await service.append(account, 'run-1', { type: 'decision.addRound' });

    const state = getState();
    expect(result.state.status).toBe('running');
    expect(state.round).toBe(3);
    expect(state.pendingReturn).toBeNull();
    expect(state.returnBudget.A).toEqual({ count: 2, limit: 2 });
    expect(state.nodes.A.status).toBe('ready');
    expect(existsSync(path.join(nodeDirectory('p1', 'A'), '.rounds', '2', 'out.md'))).toBe(true);
    expect(existsSync(path.join(nodeDirectory('p1', 'A'), 'out.md'))).toBe(false);
    expect(getRoundRows()).toHaveLength(1);
    expect(getRoundRows()[0]).toMatchObject({
      round: 3,
      finished_round: 2,
      from_node: 'R',
      to_node: 'A',
      reason: 'again',
    });
  });
});

describe('round history and return package access', () => {
  async function returnedService() {
    write(nodeDirectory('p1', 'A'), 'out/result.md', 'target-result');
    write(nodeDirectory('p1', 'A'), 'notes.txt', 'keep me');
    write(nodeDirectory('p1', 'A'), '.cowoker/memory/memo.md', 'remember this');
    const harness = setup({ state: mainState() });
    await harness.service.humanAction(account, 'run-1', 'R', 'submit', '', {
      return: { to: 'A', reason: '结果不对' },
    });
    return harness;
  }

  it('lists rounds for a run', async () => {
    const { service, projects } = await returnedService();

    const rounds = await service.rounds(account, 'run-1');

    expect(projects.access).toHaveBeenCalledWith(account, 'p1');
    expect(rounds).toHaveLength(1);
    expect(rounds[0]).toMatchObject({
      round: 2,
      finishedRound: 1,
      from: 'R',
      to: 'A',
      reason: '结果不对',
      createdAt: '2026-12-11T00:00:01.000Z',
    });
    expect(rounds[0].nodes.A.artifacts.map((item: any) => item.path)).toContain('notes.txt');
    expect(rounds[0].targetArtifacts.map((item: any) => item.path)).toEqual([
      'notes.txt',
      'out/result.md',
    ]);
  });

  it('lists rounds for a node with its manifest and package', async () => {
    const { service } = await returnedService();

    const rounds = await service.nodeRounds(account, 'run-1', 'A');

    expect(rounds).toHaveLength(1);
    expect(rounds[0]).toMatchObject({
      round: 2,
      finishedRound: 1,
      from: 'R',
      to: 'A',
      reason: '结果不对',
      isTarget: true,
      artifacts: [
        {
          path: '.cowoker/memory/memo.md',
          size: 13,
          sha256: sha256('remember this'),
        },
        { path: 'notes.txt', size: 7, sha256: sha256('keep me') },
        { path: 'out/result.md', size: 13, sha256: sha256('target-result') },
      ],
      returnPackage: {
        reason: '结果不对',
        targetArtifacts: [
          { path: 'notes.txt', size: 7, sha256: sha256('keep me') },
          { path: 'out/result.md', size: 13, sha256: sha256('target-result') },
        ],
        memory: [{ path: 'memo.md', content: 'remember this' }],
      },
    });

    expect(await service.nodeRounds(account, 'run-1', 'D')).toEqual([]);
  });

  it('exposes the return package for a node reset in the current round', async () => {
    const { service } = await returnedService();

    const pkg = await service.returnPackage(account, 'run-1', 'A');

    expect(pkg).toMatchObject({
      round: 2,
      finishedRound: 1,
      from: 'R',
      to: 'A',
      reason: '结果不对',
      memory: [{ path: 'memo.md', content: 'remember this' }],
    });
    await expect(service.returnPackage(account, 'run-1', 'D')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});