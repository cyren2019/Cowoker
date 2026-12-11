import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentRuntime } from './agent-runtime';
import { applyEvent, createRun, type RunState } from './engine';
import { DATA_DIR, nodeDirectory } from './paths';
import { RunService } from './runs';

vi.mock('./paths', async () => {
  const fs = await import('node:fs');
  const osModule = await import('node:os');
  const pathModule = await import('node:path');
  const root = fs.mkdtempSync(pathModule.join(osModule.tmpdir(), 'cowoker-decision-'));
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

afterEach(() => {
  rmSync(path.join(DATA_DIR, 'p1'), { recursive: true, force: true });
});

const owner = {
  id: 'owner',
  username: 'owner',
  displayName: '负责人',
  isAdmin: false,
} as any;

const member = {
  id: 'member-1',
  username: 'member-1',
  displayName: '成员',
  isAdmin: false,
} as any;

function write(root: string, relative: string, content: string): void {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function complete(state: RunState, nodeId: string): RunState {
  state = applyEvent(state, { id: `start-${nodeId}-${state.round}`, type: 'node.start', nodeId });
  return applyEvent(state, { id: `done-${nodeId}-${state.round}`, type: 'node.done', nodeId });
}

/** An unretryable agent failure leaves the run without a path forward. */
function failedState(nodes: any[], nodeId = 'A'): RunState {
  let state = createRun({ runId: 'run-1', projectId: 'p1', pipeline: { nodes } as any });
  state = applyEvent(state, { id: `start-${nodeId}`, type: 'node.start', nodeId });
  return applyEvent(state, {
    id: `fail-${nodeId}`,
    type: 'node.fail',
    nodeId,
    error: '会话异常',
  });
}

/** Two returns against a limit of one leave a deferred return awaiting a decision. */
function pendingReturnState(): RunState {
  const pipeline = {
    nodes: [
      { id: 'A', type: 'agent', deps: [], returnLimit: 1 },
      { id: 'R', type: 'human', deps: ['A'], assigneeId: 'member-1' },
    ],
  };
  let state = createRun({ runId: 'run-1', projectId: 'p1', pipeline: pipeline as any });
  const cycle = (): void => {
    state = complete(state, 'A');
    state = applyEvent(state, {
      id: `start-R-${state.round}`,
      type: 'node.start',
      nodeId: 'R',
    });
    state = applyEvent(state, {
      id: `return-${state.round}`,
      type: 'node.done',
      nodeId: 'R',
      return: { to: 'A', reason: '结果不对' },
    });
  };
  cycle();
  state = complete(state, 'A');
  state = applyEvent(state, { id: 'start-R-2', type: 'node.start', nodeId: 'R' });
  state = applyEvent(state, {
    id: 'return-2',
    type: 'node.done',
    nodeId: 'R',
    return: { to: 'A', reason: '还要改' },
  });
  return state;
}

const graph = {
  nodes: [
    {
      id: 'A',
      type: 'agent',
      deps: [],
      roleCardVersionId: 'card-version-1',
      artifactSpecs: [{ name: '交付', glob: 'out.md', required: true }],
    },
  ],
};

interface Options {
  state: RunState;
  pipeline?: unknown;
  draftGraph?: unknown;
  runtime?: AgentRuntime;
  workspaces?: any;
  toolJobs?: any;
  members?: string[];
  grant?: boolean;
  roundRows?: any[];
}

function setup(options: Options) {
  const pipeline = options.pipeline ?? graph;
  let current: any = {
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
  const members = new Set(options.members ?? ['member-1']);
  let project: any = {
    id: 'p1',
    status: 'active',
    draft_graph: options.draftGraph ?? pipeline,
  };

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
        return { rows: roundRows.filter((item) => item.run_id === values?.[0]) };
      }
      if (sql.includes('from project_members')) {
        return { rows: members.has(String(values?.[1])) ? [{ role: 'member' }] : [] };
      }
      if (sql.includes('select draft_graph')) return { rows: [project] };
      if (sql.includes('update projects set draft_graph')) {
        project = { ...project, draft_graph: JSON.parse(String(values?.[1])) };
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('from role_grants')) {
        return { rows: options.grant === false ? [] : [{ '?column?': 1 }] };
      }
      if (sql.includes('from runs where id')) return { rows: [current] };
      if (sql.includes('artifact_specs')) return { rows: [{ artifact_specs: [] }] };
      return { rows: [] };
    }),
  };

  const projects = {
    access: vi.fn(async (account: any, _projectId: string, write = false) => {
      if (account.isAdmin || account.id === 'owner') return project;
      if (account.id === 'member-1') {
        if (write) throw new ForbiddenException('需要项目负责人权限');
        return project;
      }
      throw new ForbiddenException('无权访问该项目');
    }),
  };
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
  const toolJobs = options.toolJobs ?? {
    cancel: vi.fn(async () => []),
    cancelRun: vi.fn(async () => []),
  };

  const service = new RunService(
    pool as any,
    projects as any,
    audit as any,
    runtime,
    workspaces as any,
    undefined,
    {} as any,
    toolJobs,
  );

  return {
    service,
    pool,
    projects,
    audit,
    runtime,
    workspaces,
    toolJobs,
    getProject: () => project,
    getRun: () => current,
    getState: () => current.state,
    getRoundRows: () => roundRows,
  };
}

describe('decision permissions and run state', () => {
  it('rejects project members; only the owner or an admin may decide', async () => {
    const { service, projects, runtime } = setup({ state: failedState([{ id: 'A', type: 'agent', deps: [] }]) });

    await expect(service.decide(member, 'run-1', { action: 'terminate' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(projects.access).toHaveBeenCalledWith(member, 'p1', true);
    expect(runtime.cancel).not.toHaveBeenCalled();
  });

  it('rejects a run that is not awaiting a decision', async () => {
    let state = createRun({
      runId: 'run-1',
      projectId: 'p1',
      pipeline: { nodes: [{ id: 'A', type: 'agent', deps: [] }] } as any,
    });
    const { service } = setup({ state });

    await expect(
      service.decide(owner, 'run-1', { action: 'terminate', reason: '结束' }),
    ).rejects.toThrow(/等待裁决/);
  });

  it('rejects an unknown action', async () => {
    const { service } = setup({ state: failedState([{ id: 'A', type: 'agent', deps: [] }]) });

    await expect(
      service.decide(owner, 'run-1', { action: 'explode' as any }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('decision: add a round', () => {
  it('archives the deferred round, raises the budget once and resumes the run', async () => {
    const { service, getState, getRoundRows, audit, projects } = setup({
      state: pendingReturnState(),
    });

    const result = await service.decide(owner, 'run-1', {
      action: 'add-round',
      reason: '再给一次机会',
    });

    const state = getState();
    expect(result.state.status).toBe('running');
    expect(state.status).toBe('running');
    expect(state.round).toBe(3);
    expect(state.pendingReturn).toBeNull();
    expect(state.returnBudget.A).toEqual({ count: 2, limit: 2 });
    expect(state.nodes.A.status).toBe('ready');
    expect(getRoundRows()).toHaveLength(1);
    expect(projects.access).toHaveBeenCalledWith(owner, 'p1', true);
    expect(audit.record).toHaveBeenCalledWith(
      owner,
      'run.decision',
      'run-1',
      expect.objectContaining({
        action: 'add-round',
        nodeId: 'A',
        reason: '再给一次机会',
        before: { run: 'awaiting_decision', node: { type: 'agent', status: 'done' } },
        after: { run: 'running', node: { type: 'agent', status: 'ready' } },
      }),
    );
  });

  it('fails a second add-round once the run has left awaiting_decision', async () => {
    const { service } = setup({ state: pendingReturnState() });
    await service.decide(owner, 'run-1', { action: 'add-round' });

    await expect(service.decide(owner, 'run-1', { action: 'add-round' })).rejects.toThrow(
      /等待裁决/,
    );
  });

  it('rejects add-round when there is no deferred return', async () => {
    const { service } = setup({ state: failedState([{ id: 'A', type: 'agent', deps: [] }]) });

    await expect(service.decide(owner, 'run-1', { action: 'add-round' })).rejects.toThrow(
      /待退回|加轮/,
    );
  });
});

describe('decision: takeover', () => {
  it('requires the assignee to be a project member', async () => {
    const { service, runtime } = setup({
      state: failedState([{ id: 'A', type: 'agent', deps: [] }]),
      members: ['member-1'],
    });

    await expect(
      service.decide(owner, 'run-1', {
        action: 'takeover',
        nodeId: 'A',
        assigneeId: 'stranger',
      }),
    ).rejects.toThrow(/项目成员/);
    expect(runtime.cancel).not.toHaveBeenCalled();
  });

  it('requires the assignee to hold the node role card', async () => {
    const { service, runtime } = setup({
      state: failedState(graph.nodes as any),
      pipeline: graph,
      grant: false,
    });

    await expect(
      service.decide(owner, 'run-1', {
        action: 'takeover',
        nodeId: 'A',
        assigneeId: 'member-1',
      }),
    ).rejects.toThrow(/角色卡/);
    expect(runtime.cancel).not.toHaveBeenCalled();
  });

  it('stops the original session and turns the agent node into an assigned human node', async () => {
    const { service, getState, getRun, runtime, workspaces, toolJobs, audit } = setup({
      state: failedState(graph.nodes as any),
      pipeline: graph,
    });

    const result = await service.decide(owner, 'run-1', {
      action: 'takeover',
      nodeId: 'A',
      assigneeId: 'member-1',
      reason: '智能体无法处理',
    });

    expect(runtime.cancel).toHaveBeenCalledWith({ runId: 'run-1', nodeId: 'A' });
    expect(workspaces.stop).toHaveBeenCalledWith('p1', 'A', 'taken-over');
    expect(toolJobs.cancel).toHaveBeenCalledWith('run-1', 'A');
    expect(audit.record).toHaveBeenCalledWith(owner, 'run.takeover.stopped', 'run-1', {
      nodeId: 'A',
      status: 'failed',
      type: 'agent',
    });

    const state = getState();
    expect(result.state.status).toBe('running');
    expect(state.status).toBe('running');
    expect(state.nodes.A).toMatchObject({
      type: 'human',
      assignee: 'member-1',
      status: 'ready',
    });
    expect(state.nodes.A.error).toBeUndefined();
    expect(state.nodes.A.retryable).toBeUndefined();
    expect(audit.record).toHaveBeenCalledWith(
      owner,
      'run.decision',
      'run-1',
      expect.objectContaining({
        action: 'takeover',
        nodeId: 'A',
        assigneeId: 'member-1',
        reason: '智能体无法处理',
        before: { run: 'awaiting_decision', node: { type: 'agent', status: 'failed' } },
        after: { run: 'running', node: { type: 'human', status: 'ready' } },
      }),
    );
    // The immutable pipeline snapshot and the draft are untouched.
    expect(getRun().pipeline).toBe(graph);
  });

  it('rejects taking over a human node or a node that is already finished', async () => {
    const { service } = setup({
      state: failedState([
        { id: 'A', type: 'agent', deps: [] },
        { id: 'H', type: 'human', deps: ['A'], assigneeId: 'member-1' },
      ]),
      pipeline: {
        nodes: [
          { id: 'A', type: 'agent', deps: [] },
          { id: 'H', type: 'human', deps: ['A'], assigneeId: 'member-1' },
        ],
      },
    });

    await expect(
      service.decide(owner, 'run-1', {
        action: 'takeover',
        nodeId: 'H',
        assigneeId: 'member-1',
      }),
    ).rejects.toThrow(/智能体节点/);
  });

  it('hands the node to the assignee for human start, submit and run completion', async () => {
    const { service, getState, workspaces } = setup({
      state: failedState(graph.nodes as any),
      pipeline: graph,
    });
    await service.decide(owner, 'run-1', {
      action: 'takeover',
      nodeId: 'A',
      assigneeId: 'member-1',
    });

    await service.humanAction(member, 'run-1', 'A', 'start');
    expect(getState().nodes.A.status).toBe('running');
    expect(workspaces.stop).not.toHaveBeenCalledWith('p1', 'A', 'submitted');

    // Artifact specs still come from the graph node, even though it is an agent node.
    await expect(
      service.humanAction(member, 'run-1', 'A', 'submit', '完成'),
    ).rejects.toThrow(/缺少必需输出/);

    write(nodeDirectory('p1', 'A'), 'out.md', 'delivered');
    const result = await service.humanAction(member, 'run-1', 'A', 'submit', '完成');

    expect(result.state.nodes.A.status).toBe('done');
    expect(result.state.status).toBe('completed');
    expect(workspaces.stop).toHaveBeenCalledWith('p1', 'A', 'submitted');
  });
});

describe('persist a takeover into the draft', () => {
  const takeoverPipeline = {
    nodes: [
      {
        id: 'A',
        type: 'agent',
        name: '分析',
        deps: [],
        roleCardVersionId: 'card-version-1',
        artifactSpecs: [{ name: '交付', glob: 'out.md', required: true }],
      },
    ],
  };

  function completedTakenOverState(): RunState {
    let state = failedState(takeoverPipeline.nodes as any);
    state = applyEvent(state, {
      id: 'take-A',
      type: 'decision.takeover',
      nodeId: 'A',
      assignee: 'member-1',
      by: 'owner',
    });
    return complete(state, 'A');
  }

  it('turns the draft node into an assigned human node and audits the decision', async () => {
    const { service, audit, getProject } = setup({
      state: completedTakenOverState(),
      pipeline: takeoverPipeline,
      draftGraph: takeoverPipeline,
    });

    const result = await service.persistTakeover(owner, 'run-1', 'A');

    const draft = getProject().draft_graph;
    expect(draft.nodes[0]).toMatchObject({
      id: 'A',
      type: 'human',
      assigneeId: 'member-1',
      name: '分析',
      roleCardVersionId: 'card-version-1',
    });
    expect(result.graph.nodes[0]).toMatchObject({ type: 'human', assigneeId: 'member-1' });
    expect(audit.record).toHaveBeenCalledWith(
      owner,
      'run.takeover.persist',
      'run-1',
      expect.objectContaining({ nodeId: 'A', assigneeId: 'member-1' }),
    );
  });

  it('rejects members, non-terminal runs and nodes without takeover metadata', async () => {
    const completed = setup({
      state: completedTakenOverState(),
      pipeline: takeoverPipeline,
      draftGraph: takeoverPipeline,
    });
    await expect(
      completed.service.persistTakeover(member, 'run-1', 'A'),
    ).rejects.toThrow(/项目负责人/);

    const active = setup({
      state: failedState(takeoverPipeline.nodes as any),
      pipeline: takeoverPipeline,
      draftGraph: takeoverPipeline,
    });
    await expect(active.service.persistTakeover(owner, 'run-1', 'A')).rejects.toThrow(
      /尚未结束/,
    );

    let humanState = createRun({
      runId: 'run-1',
      projectId: 'p1',
      pipeline: { nodes: [{ id: 'H', type: 'human', deps: [], assigneeId: 'member-1' }] } as any,
    });
    humanState = complete(humanState, 'H');
    const plain = setup({
      state: humanState,
      pipeline: { nodes: [{ id: 'H', type: 'human', deps: [], assigneeId: 'member-1' }] },
      draftGraph: { nodes: [{ id: 'H', type: 'human', deps: [], assigneeId: 'member-1' }] },
    });
    await expect(plain.service.persistTakeover(owner, 'run-1', 'H')).rejects.toThrow(
      /接管/,
    );
  });
});

describe('assign an active human node', () => {
  const humanPipeline = {
    nodes: [{ id: 'H', type: 'human', deps: [], assigneeId: 'member-1' }],
  };

  function runningHumanState(): RunState {
    let state = createRun({
      runId: 'run-1',
      projectId: 'p1',
      pipeline: humanPipeline as any,
    });
    return applyEvent(state, { id: 'start-H', type: 'node.start', nodeId: 'H' });
  }

  it('reassigns the node, stops the previous workspace and audits the change', async () => {
    const { service, getState, workspaces, audit } = setup({
      state: runningHumanState(),
      pipeline: humanPipeline,
      members: ['member-1', 'member-2'],
    });

    const result = await service.assignNode(owner, 'run-1', 'H', {
      assigneeId: 'member-2',
      reason: '原承担者请假',
    });

    expect(result.state.nodes.H).toMatchObject({ type: 'human', assignee: 'member-2' });
    expect(getState().nodes.H.assignee).toBe('member-2');
    expect(workspaces.stop).toHaveBeenCalledWith('p1', 'H', 'reassigned');
    expect(audit.record).toHaveBeenCalledWith(
      owner,
      'run.node.assign',
      'run-1',
      expect.objectContaining({
        nodeId: 'H',
        before: 'member-1',
        after: 'member-2',
        reason: '原承担者请假',
      }),
    );
  });

  it('rejects members, non-members and non-human or terminal nodes', async () => {
    const { service } = setup({
      state: runningHumanState(),
      pipeline: humanPipeline,
      members: ['member-1', 'member-2'],
    });

    await expect(
      service.assignNode(member, 'run-1', 'H', { assigneeId: 'member-2' }),
    ).rejects.toThrow(/项目负责人/);
    await expect(
      service.assignNode(owner, 'run-1', 'H', { assigneeId: 'stranger' }),
    ).rejects.toThrow(/项目成员/);

    let agentState = createRun({
      runId: 'run-1',
      projectId: 'p1',
      pipeline: { nodes: [{ id: 'A', type: 'agent', deps: [] }] } as any,
    });
    agentState = applyEvent(agentState, { id: 'start-A', type: 'node.start', nodeId: 'A' });
    const agentSetup = setup({
      state: agentState,
      pipeline: { nodes: [{ id: 'A', type: 'agent', deps: [] }] },
    });
    await expect(
      agentSetup.service.assignNode(owner, 'run-1', 'A', { assigneeId: 'member-1' }),
    ).rejects.toThrow(/人工节点/);
  });
});

describe('decision: terminate', () => {
  it('cancels the run, stops all work and keeps completed nodes', async () => {
    const pipeline = {
      nodes: [
        { id: 'D', type: 'agent', deps: [] },
        { id: 'A', type: 'agent', deps: [] },
      ],
    };
    let state = createRun({ runId: 'run-1', projectId: 'p1', pipeline: pipeline as any });
    state = complete(state, 'D');
    state = applyEvent(state, { id: 'start-A', type: 'node.start', nodeId: 'A' });
    state = applyEvent(state, { id: 'fail-A', type: 'node.fail', nodeId: 'A', error: '异常' });
    expect(state.status).toBe('awaiting_decision');

    const { service, getState, runtime, toolJobs, workspaces, audit } = setup({
      state,
      pipeline,
      toolJobs: {
        cancel: vi.fn(async () => []),
        cancelRun: vi.fn(async () => ['job-1']),
      },
    });

    const result = await service.decide(owner, 'run-1', {
      action: 'terminate',
      reason: '不再继续',
    });

    expect(result.state.status).toBe('cancelled');
    const next = getState();
    expect(next.status).toBe('cancelled');
    expect(next.nodes.D.status).toBe('done');
    expect(next.nodes.A.status).toBe('cancelled');
    expect(runtime.cancel).toHaveBeenCalledWith({ runId: 'run-1' });
    expect(toolJobs.cancelRun).toHaveBeenCalledWith('run-1');
    expect(workspaces.stopAllForProject).toHaveBeenCalledWith('p1', 'run-cancelled');
    expect(audit.record).toHaveBeenCalledWith(
      owner,
      'run.decision',
      'run-1',
      expect.objectContaining({
        action: 'terminate',
        reason: '不再继续',
        before: { run: 'awaiting_decision', node: null },
        after: { run: 'cancelled', node: null },
      }),
    );
  });
});