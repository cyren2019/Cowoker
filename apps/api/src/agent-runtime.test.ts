import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentNodeExecutor,
  ContainerAgentRuntime,
  FakeAgentRuntime,
  createAgentRuntime,
  resolveAgentRuntimeMode,
  type AgentRuntime,
  type AgentExecution,
} from './agent-runtime';
import type {
  ContainerInfo,
  ContainerRunner,
  ContainerSpec,
  StopContainerOptions,
} from './container-runner';
import { ContainerStopTimeoutError } from './container-runner';

const dirs: string[] = [];

function tempNodeDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cowoker-agent-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const execution = (overrides: Partial<AgentExecution> = {}): AgentExecution => ({
  runId: 'run-1',
  projectId: 'project-1',
  nodeId: 'node-1',
  nodeName: '编码',
  round: 1,
  attempt: 1,
  nodeDir: tempNodeDir(),
  upstream: [],
  ...overrides,
});

class FakeContainerRunner implements ContainerRunner {
  readonly specs: ContainerSpec[] = [];
  readonly stopped: Array<{ id: string; options?: StopContainerOptions }> = [];
  readonly removed: string[] = [];
  startError?: Error;
  stopError?: Error;
  exitCode = 0;
  logsText = '';
  waitImpl?: (id: string) => Promise<{ exitCode: number }>;

  async start(spec: ContainerSpec) {
    this.specs.push(spec);
    if (this.startError) throw this.startError;
    return { id: `c${this.specs.length}` };
  }

  async wait(id: string) {
    return this.waitImpl ? this.waitImpl(id) : { exitCode: this.exitCode };
  }

  async stop(id: string, options?: StopContainerOptions) {
    this.stopped.push({ id, options });
    if (this.stopError) throw this.stopError;
  }

  async remove(id: string) {
    this.removed.push(id);
  }

  async list(): Promise<ContainerInfo[]> {
    return [];
  }

  async logs() {
    return this.logsText;
  }
}

describe('FakeAgentRuntime', () => {
  it('writes the demo artifact into the node directory', async () => {
    const runtime = new FakeAgentRuntime({ delayMs: 0 });
    const input = execution();

    const outcome = await runtime.execute(input);

    expect(outcome).toEqual({ ok: true, summary: 'fake harness completed' });
    const content = readFileSync(path.join(input.nodeDir, 'agent-output.md'), 'utf8');
    expect(content).toContain('# 编码');
    expect(content).toContain('Fake harness output');
  });
});

describe('AgentNodeExecutor', () => {
  it('completes the node through the runtime result and audits it', async () => {
    const runtime: AgentRuntime = {
      execute: vi.fn(async () => ({ ok: true as const, summary: 'done' })),
      shutdown: vi.fn(async () => {}),
    };
    const sink = {
      done: vi.fn(async () => {}),
      fail: vi.fn(async () => {}),
    };
    const audit = { record: vi.fn(async () => {}) };

    await new AgentNodeExecutor(runtime, sink, audit).run(execution());

    expect(runtime.execute).toHaveBeenCalledTimes(1);
    expect(sink.done).toHaveBeenCalledWith('run-1', 'node-1', 'done');
    expect(sink.fail).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      null,
      'agent.runtime.completed',
      'run-1',
      expect.objectContaining({ nodeId: 'node-1' }),
    );
  });

  it('fails the node with the runtime error and audits it', async () => {
    const runtime: AgentRuntime = {
      execute: vi.fn(async () => ({ ok: false as const, error: '容器启动失败：镜像不存在' })),
      shutdown: vi.fn(async () => {}),
    };
    const sink = {
      done: vi.fn(async () => {}),
      fail: vi.fn(async () => {}),
    };
    const audit = { record: vi.fn(async () => {}) };

    await new AgentNodeExecutor(runtime, sink, audit).run(execution());

    expect(sink.done).not.toHaveBeenCalled();
    expect(sink.fail).toHaveBeenCalledWith('run-1', 'node-1', '容器启动失败：镜像不存在');
    expect(audit.record).toHaveBeenCalledWith(
      null,
      'agent.runtime.failed',
      'run-1',
      expect.objectContaining({ nodeId: 'node-1', error: '容器启动失败：镜像不存在' }),
    );
  });

  it('turns a thrown runtime error into a readable node failure', async () => {
    const runtime: AgentRuntime = {
      execute: vi.fn(async () => {
        throw new Error('docker socket unavailable');
      }),
      shutdown: vi.fn(async () => {}),
    };
    const sink = {
      done: vi.fn(async () => {}),
      fail: vi.fn(async () => {}),
    };
    const audit = { record: vi.fn(async () => {}) };

    await new AgentNodeExecutor(runtime, sink, audit).run(execution());

    expect(sink.fail).toHaveBeenCalledWith('run-1', 'node-1', 'docker socket unavailable');
    expect(audit.record).toHaveBeenCalledWith(
      null,
      'agent.runtime.failed',
      'run-1',
      expect.objectContaining({ error: 'docker socket unavailable' }),
    );
  });

  it('attempts node.fail when the done transition is rejected', async () => {
    const runtime: AgentRuntime = {
      execute: vi.fn(async () => ({ ok: true as const, summary: 'done' })),
      shutdown: vi.fn(async () => {}),
    };
    const sink = {
      done: vi.fn(async () => {
        throw new Error('node is cancelled');
      }),
      fail: vi.fn(async () => {}),
    };
    const audit = { record: vi.fn(async () => {}) };

    await new AgentNodeExecutor(runtime, sink, audit).run(execution());

    expect(sink.fail).toHaveBeenCalledWith(
      'run-1',
      'node-1',
      expect.stringContaining('完成事件写入失败：node is cancelled'),
    );
    expect(audit.record).not.toHaveBeenCalledWith(
      null,
      'agent.runtime.completed',
      expect.anything(),
      expect.anything(),
    );
  });

  it('still fails the node when writing the audit record fails', async () => {    const runtime: AgentRuntime = {
      execute: vi.fn(async () => ({ ok: false as const, error: 'harness crashed' })),
      shutdown: vi.fn(async () => {}),
    };
    const sink = {
      done: vi.fn(async () => {}),
      fail: vi.fn(async () => {}),
    };
    const audit = {
      record: vi.fn(async () => {
        throw new Error('audit unavailable');
      }),
    };

    await new AgentNodeExecutor(runtime, sink, audit).run(execution());

    expect(sink.fail).toHaveBeenCalledWith('run-1', 'node-1', 'harness crashed');
  });
});

describe('ContainerAgentRuntime', () => {
  it('starts a labeled harness container with the node rw and upstream ro', async () => {
    const runner = new FakeContainerRunner();
    const runtime = new ContainerAgentRuntime({
      runner,
      image: 'cowoker/harness-pi:1.9.0',
    });
    const input = execution({
      upstream: [{ nodeId: 'draft', dir: '/data/projects/p1/nodes/draft' }],
    });

    const outcome = await runtime.execute(input);

    expect(outcome.ok).toBe(true);
    const spec = runner.specs[0];
    expect(spec.image).toBe('cowoker/harness-pi:1.9.0');
    expect(spec.labels).toMatchObject({
      'cowoker.managed': 'true',
      'cowoker.run': 'run-1',
      'cowoker.project': 'project-1',
      'cowoker.node': 'node-1',
      'cowoker.kind': 'harness',
    });
    expect(spec.mounts).toEqual([
      { source: input.nodeDir, target: '/work' },
      { source: '/data/projects/p1/nodes/draft', target: '/upstream/draft', readOnly: true },
    ]);
    expect(spec.workingDir).toBe('/work');
    expect(JSON.parse(spec.env?.COWOKER_EXECUTION ?? '')).toEqual({
      runId: 'run-1',
      projectId: 'project-1',
      nodeId: 'node-1',
      nodeName: '编码',
      round: 1,
      attempt: 1,
      upstream: [{ nodeId: 'draft', path: '/upstream/draft' }],
    });
    expect(runner.removed).toEqual(['c1']);
  });

  it('maps node directories to the Docker host data path', async () => {
    const runner = new FakeContainerRunner();
    const runtime = new ContainerAgentRuntime({
      runner,
      image: 'img',
      dataDir: '/data',
      hostDataDir: '/var/lib/docker/volumes/cowoker-data/_data',
    });
    const input = execution({
      nodeDir: '/data/projects/p1/nodes/node-1',
      upstream: [{ nodeId: 'draft', dir: '/data/projects/p1/nodes/draft' }],
    });

    await runtime.execute(input);

    expect(runner.specs[0].mounts).toEqual([
      {
        source: '/var/lib/docker/volumes/cowoker-data/_data/projects/p1/nodes/node-1',
        target: '/work',
      },
      {
        source: '/var/lib/docker/volumes/cowoker-data/_data/projects/p1/nodes/draft',
        target: '/upstream/draft',
        readOnly: true,
      },
    ]);
  });

  it('turns a container start failure into a readable outcome', async () => {
    const runner = new FakeContainerRunner();
    runner.startError = new Error('镜像不存在：cowoker/harness-pi:1.9.0');
    const runtime = new ContainerAgentRuntime({ runner, image: 'cowoker/harness-pi:1.9.0' });

    const outcome = await runtime.execute(execution());

    expect(outcome).toEqual({
      ok: false,
      error: '镜像不存在：cowoker/harness-pi:1.9.0',
    });
    expect(runner.removed).toEqual([]);
  });

  it('reports a non-zero harness exit with the logs tail', async () => {
    const runner = new FakeContainerRunner();
    runner.exitCode = 2;
    runner.logsText = 'starting pi\nTool failed: missing output\n';
    const runtime = new ContainerAgentRuntime({ runner, image: 'img' });

    const outcome = await runtime.execute(execution());

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toContain('退出码 2');
      expect(outcome.error).toContain('Tool failed: missing output');
    }
    expect(runner.removed).toEqual(['c1']);
  });

  it('audits a stop timeout when shutting down a running harness', async () => {
    const runner = new FakeContainerRunner();
    let release!: (value: { exitCode: number }) => void;
    runner.waitImpl = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    runner.stopError = new ContainerStopTimeoutError('容器停止超时：c1 在 3 秒内未停止');
    const audit = { record: vi.fn(async () => {}) };
    const runtime = new ContainerAgentRuntime({
      runner,
      image: 'img',
      audit,
      stopGraceSeconds: 3,
    });

    const running = runtime.execute(execution());
    await vi.waitFor(() => expect(runner.specs).toHaveLength(1));
    await new Promise((resolve) => setImmediate(resolve));
    await runtime.shutdown();

    expect(runner.stopped[0]).toEqual({ id: 'c1', options: { graceSeconds: 3 } });
    expect(audit.record).toHaveBeenCalledWith(
      null,
      'container.stopTimeout',
      'c1',
      expect.objectContaining({ error: expect.stringContaining('容器停止超时') }),
    );

    release({ exitCode: 0 });
    await running;
  });
});

describe('runtime selection', () => {
  it('defaults to the container runtime', async () => {
    expect(resolveAgentRuntimeMode({})).toBe('container');
    const runtime = createAgentRuntime({
      env: {},
      runner: new FakeContainerRunner(),
    });

    expect(runtime).toBeInstanceOf(ContainerAgentRuntime);
  });

  it('uses the fake runtime only when AGENT_RUNTIME=fake is explicit', async () => {
    expect(resolveAgentRuntimeMode({ AGENT_RUNTIME: 'fake' })).toBe('fake');
    const runtime = createAgentRuntime({
      env: { AGENT_RUNTIME: 'fake' },
      runner: new FakeContainerRunner(),
    });

    expect(runtime).toBeInstanceOf(FakeAgentRuntime);
  });

  it('rejects an unknown runtime mode with a readable error', () => {
    expect(() => resolveAgentRuntimeMode({ AGENT_RUNTIME: 'auto' })).toThrow(
      /未知 AGENT_RUNTIME：auto/,
    );
  });

  it('requires DATA_HOST_DIR for container mode in production', () => {
    expect(() =>
      createAgentRuntime({
        env: { AGENT_RUNTIME: 'container', NODE_ENV: 'production' },
        runner: new FakeContainerRunner(),
      }),
    ).toThrow(/DATA_HOST_DIR/);

    const runtime = createAgentRuntime({
      env: {
        AGENT_RUNTIME: 'container',
        NODE_ENV: 'production',
        DATA_HOST_DIR: '/var/lib/docker/volumes/cowoker-data/_data',
      },
      runner: new FakeContainerRunner(),
    });
    expect(runtime).toBeInstanceOf(ContainerAgentRuntime);
  });
});
