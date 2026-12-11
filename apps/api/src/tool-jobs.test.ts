import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyEvent, createRun } from './engine';
import { ToolExecutor } from './executors';
import { PluginRegistry } from './plugins';
import {
  ToolJobService,
  type ExternalJobRow,
  type ExternalJobStore,
  type ToolRun,
} from './tool-jobs';

const roots: string[] = [];
const live: ToolJobService[] = [];
const originalFetch = global.fetch;
let fetchMock: ReturnType<typeof vi.fn>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for job state');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function tempDir(prefix: string): string {
  const root = mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

class MemoryStore implements ExternalJobStore {
  readonly rows: Array<ExternalJobRow & { status: string }> = [];

  async save(row: ExternalJobRow): Promise<void> {
    this.rows.push({ ...row, status: 'submitted' });
  }

  async settle(jobId: string, status: 'done' | 'failed' | 'cancelled'): Promise<void> {
    const row = this.rows.find((item) => item.jobId === jobId);
    if (row) row.status = status;
  }

  async active(): Promise<ExternalJobRow[]> {
    return this.rows.filter((row) => row.status === 'submitted');
  }
}

interface Fixture {
  dir: string;
  workspace: string;
  service: ToolJobService;
  store: MemoryStore;
  calls: Array<{ type: string; [key: string]: unknown }>;
  audits: Array<{ action: string; target: string; detail: any }>;
  run: ToolRun;
  loadRun: (runId: string) => Promise<ToolRun | null>;
}

function runWith(nodes: Array<Record<string, unknown>>, state?: any): ToolRun {
  return {
    id: 'run-1',
    projectId: 'p1',
    pipeline: { nodes },
    state: state ?? createRun({ runId: 'run-1', projectId: 'p1', pipeline: { nodes } as any }),
  };
}

function toolNode(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    type: 'tool',
    deps: [],
    pluginId: 'test.tools',
    operationId: 'run',
    inputs: { value: 'hello' },
    ...extra,
  };
}

/**
 * One subprocess operation whose command is `node <workspace>/main.mjs`; the
 * plugin directory and the workspace stand in for the node directory.
 */
function fixture(
  operation: Record<string, unknown> = {},
  main: string | null = null,
  overrides: {
    secrets?: Record<string, string>;
    nodes?: Array<Record<string, unknown>>;
    loadRun?: (runId: string) => Promise<ToolRun | null>;
  } = {},
): Fixture {
  const dir = tempDir('cowoker-tooljobs-plugins-');
  const workspace = tempDir('cowoker-tooljobs-ws-');
  writeFileSync(
    path.join(dir, 'test.json'),
    JSON.stringify({
      id: 'test.tools',
      version: '1.0.0',
      operations: [
        {
          id: 'run',
          executor: {
            type: 'subprocess',
            command: process.execPath,
            args: [path.join(workspace, 'main.mjs')],
          },
          ...operation,
        },
      ],
      permissions: { network: [], filesystem: ['node'] },
    }),
    'utf8',
  );
  if (main !== null) writeFileSync(path.join(workspace, 'main.mjs'), main, 'utf8');

  const calls: Array<{ type: string; [key: string]: unknown }> = [];
  const audits: Array<{ action: string; target: string; detail: any }> = [];
  const run = runWith(overrides.nodes ?? [toolNode('A')]);
  const store = new MemoryStore();
  const loadRun = overrides.loadRun ?? (async (id: string) => (id === run.id ? run : null));
  const service = new ToolJobService({
    executor: new ToolExecutor(),
    sources: { registry: PluginRegistry.load(dir) },
    secrets: async () => overrides.secrets ?? { PLUGIN_TOKEN: 's3cret' },
    sink: {
      appendSystem: vi.fn(async (_runId: string, event: any) => {
        calls.push(event);
        return run.state;
      }),
    },
    workspace: () => workspace,
    loadRun,
    store,
    audit: async (action, target, detail) => {
      audits.push({ action, target, detail });
    },
    pollDelay: () => 5,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  live.push(service);
  return {
    dir,
    workspace,
    service,
    store,
    calls,
    audits,
    run,
    loadRun,
  };
}

beforeEach(() => {
  fetchMock = vi.fn();
  global.fetch = fetchMock as any;
});

afterEach(async () => {
  for (const service of live) await service.shutdown();
  live.length = 0;
  global.fetch = originalFetch;
  while (roots.length) {
    rmSync(roots.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('ToolJobService preflight', () => {
  it('fails a retryable node when the plugin is not installed', async () => {
    const { service, calls } = fixture();
    const run = runWith([toolNode('A', { pluginId: 'missing.plugin' })]);

    expect(await service.start(run, 'A')).toMatchObject({ kind: 'failed' });
    expect(calls.map((call) => call.type)).toEqual(['node.start', 'node.fail']);
    expect(calls[1]).toMatchObject({ retryable: true });
    expect(calls[1].error).toMatch(/未找到插件/);
  });

  it('fails a retryable node when the bound version is not installed', async () => {
    const { service, calls } = fixture();
    const run = runWith([toolNode('A', { pluginVersion: '9.9.9' })]);

    await service.start(run, 'A');

    expect(calls[1].type).toBe('node.fail');
    expect(calls[1].error).toMatch(/9\.9\.9/);
  });

  it('fails a retryable node when input does not match the operation inputSchema', async () => {
    const { service, calls } = fixture({
      inputSchema: { type: 'object', required: ['case'], properties: { case: { type: 'string' } } },
    });

    await service.start(runWith([toolNode('A')]), 'A');

    expect(calls[1]).toMatchObject({ type: 'node.fail', retryable: true });
    expect(calls[1].error).toMatch(/\$\.case 缺少必填字段/);
  });

  it('fails with a readable error when a declared secret has no project credential', async () => {
    const { service, calls } = fixture({ secrets: ['PLUGIN_TOKEN'] }, null, { secrets: {} });

    await service.start(runWith([toolNode('A')]), 'A');

    expect(calls[1]).toMatchObject({
      type: 'node.fail',
      error: '缺少插件密钥 PLUGIN_TOKEN：项目未配置对应凭据',
      retryable: true,
    });
  });
});

describe('ToolJobService submission', () => {
  it('completes a synchronous job with its result and artifacts', async () => {
    const { service, calls, audits } = fixture({}, `
      import fs from 'node:fs';
      fs.mkdirSync('out', { recursive: true });
      fs.writeFileSync('out/result.json', '{"speed":12}');
      process.stdout.write(JSON.stringify({
        result: { speed: 12 },
        artifacts: [{ path: 'out/result.json' }],
      }));
    `);

    expect(await service.start(runWith([toolNode('A')]), 'A')).toEqual({
      kind: 'completed',
    });
    expect(calls.map((call) => call.type)).toEqual(['node.start', 'node.done']);
    const done = calls.find((call) => call.type === 'node.done')!;
    expect(done.result).toEqual({ speed: 12 });
    expect(done.artifacts).toEqual([
      {
        path: 'out/result.json',
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        size: 12,
      },
    ]);
    expect(audits).toContainEqual({
      action: 'tool.node.completed',
      target: 'run-1/A',
      detail: { artifacts: ['out/result.json'] },
    });
  });

  it('passes node env and static input to the subprocess', async () => {
    const { service, calls } = fixture({}, `
      import fs from 'node:fs';
      const input = JSON.parse(fs.readFileSync(0, 'utf8'));
      process.stdout.write(JSON.stringify({
        result: { threads: process.env.OMP_NUM_THREADS, value: input.value },
      }));
    `);

    await service.start(
      runWith([toolNode('A', { env: { OMP_NUM_THREADS: '4' } })]),
      'A',
    );

    const done = calls.find((call) => call.type === 'node.done')!;
    expect(done.result).toEqual({ threads: '4', value: 'hello' });
  });

  it('checks the spec `outputs` declaration as well as `artifactSpecs`', async () => {
    const { service, calls } = fixture({}, `
      process.stdout.write(JSON.stringify({ result: null, artifacts: [] }));
    `);
    const run = runWith([
      toolNode('A', { outputs: [{ name: 'report', glob: 'out/*.json', required: true }] }),
    ]);

    await service.start(run, 'A');

    expect(calls.map((call) => call.type)).toEqual(['node.start', 'node.fail']);
    expect(calls[1].error).toMatch(/缺少交付物：report（out\/\*\.json）/);
  });

  it('fails the node when the executor succeeds but a required output is missing', async () => {
    const { service, calls } = fixture({}, `
      process.stdout.write(JSON.stringify({ result: null, artifacts: [] }));
    `);
    const run = runWith([
      toolNode('A', {
        artifactSpecs: [{ name: 'report', glob: 'out/*.json', required: true }],
      }),
    ]);

    await service.start(run, 'A');

    expect(calls.map((call) => call.type)).toEqual(['node.start', 'node.fail']);
    expect(calls[1].error).toMatch(/缺少交付物：report（out\/\*\.json）/);
  });

  it('fails the node on a non-zero exit with the stderr text', async () => {
    const { service, calls } = fixture({}, `console.error('boom'); process.exit(2);`);

    await service.start(runWith([toolNode('A')]), 'A');

    expect(calls.map((call) => call.type)).toEqual(['node.start', 'node.fail']);
    expect(calls[1].error).toMatch(/boom/);
  });

  it('applies the node timeout over the operation timeout', async () => {
    const { service, calls } = fixture(
      { timeoutSeconds: 60 },
      `setTimeout(() => process.stdout.write('{}'), 5000);`,
    );

    await service.start(runWith([toolNode('A', { timeoutSeconds: 0.2 })]), 'A');

    const fail = calls.find((item) => item.type === 'node.fail')!;
    expect(fail.error).toMatch(/子进程执行超时/);
  });
});

describe('ToolJobService asynchronous jobs', () => {
  /** An HTTP operation bound to a local runner whose fetch responses are stubbed. */
  function httpFixture(
    options: {
      nodes?: Array<Record<string, unknown>>;
      loadRun?: (runId: string) => Promise<ToolRun | null>;
      store?: ExternalJobStore;
      sink?: { appendSystem: (runId: string, event: any) => Promise<any> };
    } = {},
  ): Fixture {
    const dir = tempDir('cowoker-tooljobs-http-');
    const workspace = tempDir('cowoker-tooljobs-ws-');
    writeFileSync(
      path.join(dir, 'http.json'),
      JSON.stringify({
        id: 'test.tools',
        version: '1.0.0',
        operations: [
          {
            id: 'run',
            executor: {
              type: 'http',
              endpoint: 'https://runner.local/jobs',
              pollIntervalMs: 5,
              timeoutSeconds: 60,
            },
            artifacts: [],
            secrets: [],
          },
        ],
        permissions: { network: ['runner.local'], filesystem: ['node'] },
      }),
      'utf8',
    );
    const calls: Array<{ type: string; [key: string]: unknown }> = [];
    const audits: Array<{ action: string; target: string; detail: any }> = [];
    const run = runWith(options.nodes ?? [toolNode('A', { pluginId: 'test.tools' })]);
    const store = options.store ?? new MemoryStore();
    const loadRun = options.loadRun ?? (async (id: string) => (id === run.id ? run : null));
    const service = new ToolJobService({
      executor: new ToolExecutor(),
      sources: { registry: PluginRegistry.load(dir) },
      secrets: async () => ({}),
      sink: options.sink ?? {
        appendSystem: vi.fn(async (_runId: string, event: any) => {
          calls.push(event);
          return run.state;
        }),
      },
      workspace: () => workspace,
      loadRun,
      store,
      audit: async (action, target, detail) => {
        audits.push({ action, target, detail });
      },
      pollDelay: () => 5,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    live.push(service);
    // A caller that prepared its own response mock keeps it.
    if (!fetchMock.getMockImplementation()) {
      fetchMock.mockImplementation(async () => jsonResponse({ status: 'running' }, 200));
    }
    return { dir, workspace, service, store, calls, audits, run, loadRun };
  }

  it('persists an accepted job before recording it and then completes on poll', async () => {
    const { service, calls, store } = httpFixture();
    let polls = 0;
    fetchMock.mockImplementation(async (_url: any, init?: any) => {
      if (init?.method === 'POST') return jsonResponse({ jobId: 'job-1' }, 202);
      polls += 1;
      return polls < 2
        ? jsonResponse({ status: 'running' }, 200)
        : jsonResponse({ status: 'completed', result: { speed: 12 }, artifacts: [] }, 200);
    });

    const result = await service.start(runWith([toolNode('A')]), 'A');
    // The node is recorded only after the job is durable.
    expect(store.rows).toHaveLength(1);
    expect(result).toEqual({ kind: 'accepted', jobId: 'job-1' });
    expect(store.rows[0]).toMatchObject({
      jobId: 'job-1',
      status: 'submitted',
      origin: 'https://runner.local',
    });
    expect(calls.map((call) => call.type)).toEqual(['node.start', 'node.external']);

    await waitFor(() => calls.some((call) => call.type === 'node.done'));
    const done = calls.find((call) => call.type === 'node.done')!;
    expect(done.nodeId).toBe('A');
    expect(done.result).toEqual({ speed: 12 });
    expect(store.rows[0].status).toBe('done');
    expect(polls).toBeGreaterThanOrEqual(2);
  });

  it('fails a waiting node when the runner no longer knows the job', async () => {
    const { service, calls } = httpFixture();
    let accepted = false;
    fetchMock.mockImplementation(async (url: any, init?: any) => {
      if (init?.method === 'POST') {
        accepted = true;
        return jsonResponse({ jobId: 'job-1' }, 202);
      }
      return String(url).endsWith('/jobs/job-1') && accepted
        ? new Response('missing', { status: 404 })
        : jsonResponse({ status: 'running' }, 200);
    });

    await service.start(runWith([toolNode('A')]), 'A');
    await waitFor(() => calls.some((call) => call.type === 'node.fail'));

    const fail = calls.find((call) => call.type === 'node.fail')!;
    expect(fail.error).toMatch(/外部作业失败/);
  });

  it('deletes the external job on cancel and records the cancellation', async () => {
    const { service, calls } = httpFixture();
    fetchMock.mockImplementation(async (_url: any, init?: any) => {
      if (init?.method === 'DELETE') return new Response('', { status: 204 });
      if (init?.method === 'POST') return jsonResponse({ jobId: 'job-1' }, 202);
      return jsonResponse({ status: 'running' }, 200);
    });

    await service.start(runWith([toolNode('A')]), 'A');
    await service.cancel('run-1', 'A');

    const deletes = fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE');
    expect(deletes.map(([url]) => String(url))).toEqual(['https://runner.local/jobs/job-1']);
    expect(calls.map((call) => call.type)).toEqual(['node.start', 'node.external']);
  });

  it('resumes polling an accepted job after a restart', async () => {
    // A durable row is all a restarted process has.
    const { service, calls, store } = httpFixture({
      store: awaitingJob('job-1'),
    });
    fetchMock.mockImplementation(async () =>
      jsonResponse({ status: 'completed', result: { resumed: true }, artifacts: [] }, 200),
    );

    await service.resume();
    await waitFor(() => calls.some((call) => call.type === 'node.done'));

    const done = calls.find((call) => call.type === 'node.done')!;
    expect(done.result).toEqual({ resumed: true });
    expect(store.rows[0].status).toBe('done');
  });

  it('fails a resumed job whose runner no longer knows it', async () => {
    const { service, calls, store } = httpFixture({
      store: awaitingJob('gone-1'),
    });
    fetchMock.mockImplementation(async () => new Response('missing', { status: 404 }));

    await service.resume();
    await waitFor(() => calls.some((call) => call.type === 'node.fail'));

    expect(calls.find((call) => call.type === 'node.fail')!.error).toMatch(
      /外部作业失败：HTTP 404/,
    );
    expect(store.rows[0].status).toBe('failed');
  });

  it('settles a resumed job whose plugin is no longer installed', async () => {
    const { service, calls, store } = httpFixture({
      store: awaitingJob('old-1', '0.1.0'),
    });

    await service.resume();
    await waitFor(() => calls.some((call) => call.type === 'node.fail'));

    expect(calls.find((call) => call.type === 'node.fail')!.error).toMatch(/无法恢复/);
    expect(store.rows.every((item) => item.status === 'failed')).toBe(true);
  });

  it('drops a resumed job whose run is gone without writing anything', async () => {
    const { service, calls, store } = httpFixture({
      store: awaitingJob('orphan-1'),
      loadRun: async () => null,
    });

    await service.resume();

    expect(store.rows[0].status).toBe('failed');
    expect(calls).toEqual([]);
  });

  it('deletes a resumed job whose run was cancelled before the restart', async () => {
    const graph = { nodes: [toolNode('A')] };
    let state = createRun({ runId: 'run-1', projectId: 'p1', pipeline: graph as any });
    state = applyEvent(state, { id: 's', type: 'node.start', nodeId: 'A' });
    state = applyEvent(state, { id: 'e', type: 'node.external', nodeId: 'A', jobId: 'job-1' });
    state = applyEvent(state, { id: 'c', type: 'run.cancel' });
    const cancelled = { id: 'run-1', projectId: 'p1', pipeline: graph, state };
    const { service, calls, store } = httpFixture({
      store: awaitingJob('job-1'),
      loadRun: async () => cancelled,
    });
    fetchMock.mockImplementation(async (_url: any, init?: any) =>
      init?.method === 'DELETE' ? new Response('', { status: 204 }) : jsonResponse({ status: 'running' }),
    );

    await service.resume();
    await new Promise((resolve) => setTimeout(resolve, 30));

    // §5.1: cancelling a run terminates its external jobs, even across a restart.
    const deletes = fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE');
    expect(deletes.map(([url]) => String(url))).toEqual(['https://runner.local/jobs/job-1']);
    expect(store.rows[0].status).toBe('cancelled');
    expect(calls).toEqual([]);
  });

  it('settles a resumed job whose node finished before the restart', async () => {
    const graph = { nodes: [toolNode('A')] };
    let state = createRun({ runId: 'run-1', projectId: 'p1', pipeline: graph as any });
    state = applyEvent(state, { id: 's', type: 'node.start', nodeId: 'A' });
    state = applyEvent(state, { id: 'e', type: 'node.external', nodeId: 'A', jobId: 'job-1' });
    state = applyEvent(state, { id: 'd', type: 'node.done', nodeId: 'A' });
    const finished = { id: 'run-1', projectId: 'p1', pipeline: graph, state };
    const { service, calls, store } = httpFixture({
      store: awaitingJob('job-1'),
      loadRun: async () => finished,
    });

    await service.resume();
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(store.rows[0].status).toBe('done');
    expect(calls).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stops polling a cancelled job without marking the node', async () => {
    let polls = 0;
    let releasePoll: (response: Response) => void = () => {};
    const pollGate = new Promise<Response>((resolve) => {
      releasePoll = resolve;
    });
    let startedPolling: () => void = () => {};
    const firstPoll = new Promise<void>((resolve) => {
      startedPolling = resolve;
    });
    fetchMock.mockImplementation(async (_url: any, init?: any) => {
      if (init?.method === 'POST') return jsonResponse({ jobId: 'job-1' }, 202);
      if (init?.method === 'DELETE') return new Response('', { status: 204 });
      polls += 1;
      startedPolling();
      return pollGate;
    });
    const { service, calls } = httpFixture();

    await service.start(runWith([toolNode('A')]), 'A');
    await firstPoll;
    // Cancel while the poll request is still in flight; its late completion
    // must not mark the already-cancelled node done.
    await service.cancel('run-1', 'A');
    releasePoll(
      jsonResponse({ status: 'completed', result: { late: true }, artifacts: [] }, 200),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(polls).toBe(1);
    expect(calls.map((call) => call.type)).toEqual(['node.start', 'node.external']);
  });

  it('cancels an accepted job when the node was cancelled mid-submit', async () => {
    const calls: Array<{ type: string }> = [];
    const { service, store } = httpFixture({
      // The run refuses `node.external`: the node was cancelled while submitting.
      sink: {
        appendSystem: vi.fn(async (_runId: string, event: any) => {
          calls.push(event);
          if (event.type === 'node.external') throw new Error('node A is cancelled, not running');
          return {} as any;
        }),
      },
    });
    let resolveSubmit: (response: Response) => void = () => {};
    const submitGate = new Promise<Response>((resolve) => {
      resolveSubmit = resolve;
    });
    fetchMock.mockImplementation(async (_url: any, init?: any) => {
      if (init?.method === 'DELETE') return new Response('', { status: 204 });
      if (init?.method === 'POST') return submitGate;
      return jsonResponse({ status: 'running' }, 200);
    });

    const starting = service.start(runWith([toolNode('A')]), 'A');
    await service.cancel('run-1', 'A');
    resolveSubmit(jsonResponse({ jobId: 'job-1' }, 202));
    const result = await starting;

    expect(result).toMatchObject({ kind: 'failed', error: /节点已取消/ });
    expect(store.rows[0].status).toBe('cancelled');
    const deletes = fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE');
    expect(deletes.map(([url]) => String(url))).toEqual(['https://runner.local/jobs/job-1']);
  });

  it('fails a polled job whose node output declaration is missing', async () => {
    const { service, calls, store } = httpFixture({
      nodes: [
        toolNode('A', {
          artifactSpecs: [{ name: 'report', glob: 'out/*.json', required: true }],
        }),
      ],
    });
    fetchMock.mockImplementation(async (_url: any, init?: any) => {
      if (init?.method === 'POST') return jsonResponse({ jobId: 'job-1' }, 202);
      return jsonResponse({ status: 'completed', result: null, artifacts: [] }, 200);
    });

    await service.start(runWith([toolNode('A')]), 'A');
    await waitFor(() => calls.some((call) => call.type === 'node.fail'));

    expect(calls.map((call) => call.type)).toEqual(['node.start', 'node.external', 'node.fail']);
    expect(calls[2].error).toMatch(/缺少交付物：report/);
    expect(store.rows[0].status).toBe('done');
  });

  function awaitingRow(jobId: string, pluginVersion = '1.0.0'): ExternalJobRow {
    return {
      jobId,
      runId: 'run-1',
      nodeId: 'A',
      origin: 'https://runner.local',
      deadline: Date.now() + 60_000,
      pluginId: 'test.tools',
      pluginVersion,
      operationId: 'run',
    };
  }

  function awaitingJob(jobId: string, pluginVersion = '1.0.0'): MemoryStore {
    const store = new MemoryStore();
    void store.save(awaitingRow(jobId, pluginVersion));
    return store;
  }
});
