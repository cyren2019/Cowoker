import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentNodeExecutor,
  ContainerAgentRuntime,
  FakeAgentRuntime,
  createAgentRuntime,
  resolveAgentRuntimeMode,
  type AgentExecution,
  type AgentRuntime,
  type AgentUsage,
  type CredentialResolver,
} from './agent-runtime';
import type {
  ContainerInfo,
  ContainerRunner,
  ContainerSpec,
  StopContainerOptions,
} from './container-runner';
import { ContainerStopTimeoutError } from './container-runner';

const dirs: string[] = [];
let dataRoot = '';

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cowoker-agent-'));
  dirs.push(dir);
  return dir;
}

beforeEach(() => {
  dataRoot = tempDir();
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const roleCard = {
  versionId: 'role-dev-v1',
  name: '研发工程师',
  version: 1,
  goal: '形成可审阅、可复现的研发成果',
  process: '合理引用输入版本并发布可交接的成果。',
  inputs: '需求说明、研发基线',
  outputs: '代码或设计成果、验证说明',
  artifactSpecs: [],
  agentProfile: { model: 'deepseek/deepseek-flash', prompt: '实现功能并记录假设。' },
};

const execution = (overrides: Partial<AgentExecution> = {}): AgentExecution => ({
  runId: 'run-1',
  projectId: 'project-1',
  nodeId: 'node-1',
  nodeName: '编码',
  round: 1,
  attempt: 1,
  nodeDir: path.join(dataRoot, 'projects/p1/nodes/node-1'),
  upstream: [],
  projectSharedDir: path.join(dataRoot, 'projects/p1/shared'),
  roleCard,
  model: 'deepseek/deepseek-flash',
  prompt: '实现功能并记录假设。',
  outputs: '实现说明.md',
  artifactSpecs: [],
  ...overrides,
});

const credentialResolver = (
  result: Awaited<ReturnType<CredentialResolver['resolve']>> = {
    provider: 'deepseek',
    format: 'api_key',
    secret: 'sk-test-key',
  },
): CredentialResolver => ({ resolve: vi.fn(async () => result) });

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

  specFor(id: string): ContainerSpec {
    return this.specs[Number(id.replace('c', '')) - 1];
  }

  mountSource(spec: ContainerSpec, target: string): string {
    const mount = spec.mounts?.find((item) => item.target === target);
    if (!mount) throw new Error(`mount not found: ${target}`);
    return mount.source;
  }

  writeResult(id: string, result: unknown): string {
    const control = this.mountSource(this.specFor(id), '/control');
    mkdirSync(control, { recursive: true });
    writeFileSync(path.join(control, 'result.json'), JSON.stringify(result), 'utf8');
    return control;
  }
}

function runtimeWith(
  runner: FakeContainerRunner,
  overrides: Partial<ConstructorParameters<typeof ContainerAgentRuntime>[0]> = {},
): ContainerAgentRuntime {
  return new ContainerAgentRuntime({
    runner,
    image: 'cowoker/harness-pi:1.9.0',
    dataDir: dataRoot,
    credentials: credentialResolver(),
    ...overrides,
  });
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

  it('stops a delayed fake session when cancelled', async () => {
    const runtime = new FakeAgentRuntime({ delayMs: 30_000 });
    const input = execution();

    const running = runtime.execute(input);
    await runtime.cancel?.({ runId: 'run-1', nodeId: 'node-1' });
    const outcome = await running;

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.cancelled).toBe(true);
    expect(existsSync(path.join(input.nodeDir, 'agent-output.md'))).toBe(false);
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
      usage: vi.fn(async () => {}),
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

  it('completes when every required artifact exists', async () => {
    const runtime: AgentRuntime = {
      execute: vi.fn(async () => ({ ok: true as const, summary: 'done' })),
      shutdown: vi.fn(async () => {}),
    };
    const sink = {
      done: vi.fn(async () => {}),
      fail: vi.fn(async () => {}),
      usage: vi.fn(async () => {}),
    };
    const audit = { record: vi.fn(async () => {}) };
    const input = execution({
      artifactSpecs: [{ name: '实现说明', glob: '*.md', required: true }],
    });
    mkdirSync(input.nodeDir, { recursive: true });
    writeFileSync(path.join(input.nodeDir, 'agent-output.md'), 'done');

    await new AgentNodeExecutor(runtime, sink, audit).run(input);

    expect(sink.done).toHaveBeenCalledWith('run-1', 'node-1', 'done');
    expect(sink.fail).not.toHaveBeenCalled();
  });

  it('fails the node when a required artifact is missing', async () => {
    const runtime: AgentRuntime = {
      execute: vi.fn(async () => ({ ok: true as const, summary: 'done' })),
      shutdown: vi.fn(async () => {}),
    };
    const sink = {
      done: vi.fn(async () => {}),
      fail: vi.fn(async () => {}),
      usage: vi.fn(async () => {}),
    };
    const audit = { record: vi.fn(async () => {}) };
    const input = execution({
      artifactSpecs: [{ name: '实现说明', glob: '*.md', required: true }],
    });
    mkdirSync(input.nodeDir, { recursive: true });

    await new AgentNodeExecutor(runtime, sink, audit).run(input);

    expect(sink.done).not.toHaveBeenCalled();
    expect(sink.fail).toHaveBeenCalledWith(
      'run-1',
      'node-1',
      '缺少必需输出：实现说明（*.md）',
      { retryable: false },
    );
    expect(audit.record).toHaveBeenCalledWith(
      null,
      'agent.artifacts.missing',
      'run-1',
      expect.objectContaining({ missing: [{ name: '实现说明', glob: '*.md' }] }),
    );
  });

  it('records one usage summary and one audit row for the session', async () => {
    const usage: AgentUsage = {
      sessionId: 'session-1',
      provider: 'deepseek',
      model: 'deepseek/deepseek-flash',
      tokensUsed: 1540,
      contextSize: 128000,
      costUsd: 0.01,
      toolCalls: 2,
      durationMs: 1600,
      transcriptPath: 'sessions/run-1/node-1/session-1/control/transcript.jsonl',
    };
    const runtime: AgentRuntime = {
      execute: vi.fn(async () => ({ ok: true as const, summary: 'done', usage })),
      shutdown: vi.fn(async () => {}),
    };
    const sink = {
      done: vi.fn(async () => {}),
      fail: vi.fn(async () => {}),
      usage: vi.fn(async () => {}),
    };
    const audit = { record: vi.fn(async () => {}) };

    await new AgentNodeExecutor(runtime, sink, audit).run(execution());

    expect(sink.usage).toHaveBeenCalledTimes(1);
    expect(sink.usage).toHaveBeenCalledWith({
      runId: 'run-1',
      nodeId: 'node-1',
      round: 1,
      attempt: 1,
      ...usage,
    });
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(
      null,
      'agent.runtime.completed',
      'run-1',
      expect.objectContaining({
        sessionId: 'session-1',
        tokensUsed: 1540,
        toolCalls: 2,
        transcriptPath: usage.transcriptPath,
      }),
    );
  });

  it('does not fail the node when usage recording fails', async () => {
    const runtime: AgentRuntime = {
      execute: vi.fn(async () => ({
        ok: true as const,
        summary: 'done',
        usage: { tokensUsed: 10 },
      })),
      shutdown: vi.fn(async () => {}),
    };
    const sink = {
      done: vi.fn(async () => {}),
      fail: vi.fn(async () => {}),
      usage: vi.fn(async () => {
        throw new Error('usage store unavailable');
      }),
    };
    const audit = { record: vi.fn(async () => {}) };

    await new AgentNodeExecutor(runtime, sink, audit).run(execution());

    expect(sink.done).toHaveBeenCalled();
    expect(sink.fail).not.toHaveBeenCalled();
  });

  it('marks preflight and auth failures retryable', async () => {
    const runtime: AgentRuntime = {
      execute: vi.fn(async () => ({
        ok: false as const,
        error: '项目未配置模型凭据',
        retryable: true,
      })),
      shutdown: vi.fn(async () => {}),
    };
    const sink = {
      done: vi.fn(async () => {}),
      fail: vi.fn(async () => {}),
      usage: vi.fn(async () => {}),
    };
    const audit = { record: vi.fn(async () => {}) };

    await new AgentNodeExecutor(runtime, sink, audit).run(execution());

    expect(sink.fail).toHaveBeenCalledWith('run-1', 'node-1', '项目未配置模型凭据', {
      retryable: true,
    });
  });

  it('audits a cancelled runtime without touching node state again', async () => {
    const runtime: AgentRuntime = {
      execute: vi.fn(async () => ({
        ok: false as const,
        cancelled: true,
        error: 'harness 会话被取消',
      })),
      shutdown: vi.fn(async () => {}),
    };
    const sink = {
      done: vi.fn(async () => {}),
      fail: vi.fn(async () => {}),
      usage: vi.fn(async () => {}),
    };
    const audit = { record: vi.fn(async () => {}) };

    await new AgentNodeExecutor(runtime, sink, audit).run(execution());

    expect(sink.done).not.toHaveBeenCalled();
    expect(sink.fail).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      null,
      'agent.runtime.cancelled',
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
      usage: vi.fn(async () => {}),
    };
    const audit = { record: vi.fn(async () => {}) };

    await new AgentNodeExecutor(runtime, sink, audit).run(execution());

    expect(sink.done).not.toHaveBeenCalled();
    expect(sink.fail).toHaveBeenCalledWith('run-1', 'node-1', '容器启动失败：镜像不存在', {
      retryable: false,
    });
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
      usage: vi.fn(async () => {}),
    };
    const audit = { record: vi.fn(async () => {}) };

    await new AgentNodeExecutor(runtime, sink, audit).run(execution());

    expect(sink.fail).toHaveBeenCalledWith('run-1', 'node-1', 'docker socket unavailable', {
      retryable: false,
    });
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
      usage: vi.fn(async () => {}),
    };
    const audit = { record: vi.fn(async () => {}) };

    await new AgentNodeExecutor(runtime, sink, audit).run(execution());

    expect(sink.fail).toHaveBeenCalledWith(
      'run-1',
      'node-1',
      expect.stringContaining('完成事件写入失败：node is cancelled'),
      { retryable: false },
    );
    expect(audit.record).not.toHaveBeenCalledWith(
      null,
      'agent.runtime.completed',
      expect.anything(),
      expect.anything(),
    );
  });

  it('still fails the node when writing the audit record fails', async () => {
    const runtime: AgentRuntime = {
      execute: vi.fn(async () => ({ ok: false as const, error: 'harness crashed' })),
      shutdown: vi.fn(async () => {}),
    };
    const sink = {
      done: vi.fn(async () => {}),
      fail: vi.fn(async () => {}),
      usage: vi.fn(async () => {}),
    };
    const audit = {
      record: vi.fn(async () => {
        throw new Error('audit unavailable');
      }),
    };

    await new AgentNodeExecutor(runtime, sink, audit).run(execution());

    expect(sink.fail).toHaveBeenCalledWith('run-1', 'node-1', 'harness crashed', {
      retryable: false,
    });
  });
});

describe('ContainerAgentRuntime', () => {
  it('starts a labeled harness container with the sandbox mounts and pi environment', async () => {
    const runner = new FakeContainerRunner();
    runner.waitImpl = async (id) => {
      runner.writeResult(id, { ok: true, stopReason: 'end_turn', sessionId: 'session-1' });
      return { exitCode: 0 };
    };
    const runtime = runtimeWith(runner);
    const input = execution({
      upstream: [
        { nodeId: 'draft', dir: path.join(dataRoot, 'projects/p1/nodes/draft') },
      ],
    });
    mkdirSync(path.join(input.nodeDir, '.pi'), { recursive: true });
    for (const name of [
      'AGENTS.override.md',
      'AGENTS.md',
      'AGENTS.MD',
      'CLAUDE.md',
      'CLAUDE.MD',
    ]) {
      writeFileSync(path.join(input.nodeDir, name), 'project context', 'utf8');
    }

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
    expect(spec.workingDir).toBe('/work');

    const byTarget = Object.fromEntries(
      (spec.mounts ?? []).map((mount) => [mount.target, mount]),
    );
    expect(byTarget['/work']).toEqual({ source: input.nodeDir, target: '/work' });
    expect(byTarget['/upstream/draft']).toEqual({
      source: path.join(dataRoot, 'projects/p1/nodes/draft'),
      target: '/upstream/draft',
      readOnly: true,
    });
    expect(byTarget['/shared']).toEqual({
      source: input.projectSharedDir,
      target: '/shared',
      readOnly: true,
    });
    expect(byTarget['/agent']).toMatchObject({ target: '/agent' });
    expect(byTarget['/control']).toMatchObject({ target: '/control' });
    expect(byTarget['/work/.pi']).toMatchObject({ target: '/work/.pi', readOnly: true });
    for (const file of [
      '/work/AGENTS.override.md',
      '/work/AGENTS.md',
      '/work/AGENTS.MD',
      '/work/CLAUDE.md',
      '/work/CLAUDE.MD',
    ]) {
      expect(byTarget[file]).toMatchObject({ target: file, readOnly: true });
    }

    expect(spec.env).toMatchObject({
      PI_CODING_AGENT_DIR: '/agent',
      PI_ACP_PI_COMMAND: '/app/bin/pi-cowoker',
      COWOKER_SESSION_DIR: '/control',
      COWOKER_RUN_ID: 'run-1',
      COWOKER_NODE_ID: 'node-1',
      PI_SKIP_VERSION_CHECK: '1',
    });
    expect(runner.removed).toEqual(['c1']);
  });

  it('mounts the project shared directory read-only for agent nodes', async () => {
    const runner = new FakeContainerRunner();
    runner.waitImpl = async (id) => {
      runner.writeResult(id, { ok: true, stopReason: 'end_turn', sessionId: 'session-1' });
      return { exitCode: 0 };
    };
    const runtime = runtimeWith(runner);
    const input = execution();

    await runtime.execute(input);

    const shared = (runner.specs[0].mounts ?? []).find((mount) => mount.target === '/shared');
    expect(shared).toEqual({
      source: input.projectSharedDir,
      target: '/shared',
      readOnly: true,
    });
  });

  it('does not create placeholder context files when the node has no project config', async () => {
    const runner = new FakeContainerRunner();
    runner.waitImpl = async (id) => {
      runner.writeResult(id, { ok: true, stopReason: 'end_turn', sessionId: 'session-1' });
      return { exitCode: 0 };
    };
    const runtime = runtimeWith(runner);
    const input = execution();

    const outcome = await runtime.execute(input);

    expect(outcome.ok).toBe(true);
    for (const name of [
      '.pi',
      'AGENTS.override.md',
      'AGENTS.md',
      'AGENTS.MD',
      'CLAUDE.md',
      'CLAUDE.MD',
    ]) {
      expect(readdirSync(input.nodeDir)).not.toContain(name);
    }
    const targets = (runner.specs[0].mounts ?? []).map((mount) => mount.target);
    expect(targets).not.toContain('/work/.pi');
    expect(targets).not.toContain('/work/AGENTS.md');
  });

  it('writes the pi config and the session brief into the mounted directories', async () => {
    const runner = new FakeContainerRunner();
    const upstream = path.join(dataRoot, 'projects/p1/nodes/draft');
    mkdirSync(upstream, { recursive: true });
    writeFileSync(path.join(upstream, 'spec.md'), '需求', 'utf8');
    const captured: Record<string, string> = {};
    runner.waitImpl = async (id) => {
      const spec = runner.specFor(id);
      captured.settings = readFileSync(
        path.join(runner.mountSource(spec, '/agent'), 'settings.json'),
        'utf8',
      );
      captured.models = readFileSync(
        path.join(runner.mountSource(spec, '/agent'), 'models.json'),
        'utf8',
      );
      captured.execution = readFileSync(
        path.join(runner.mountSource(spec, '/control'), 'execution.json'),
        'utf8',
      );
      runner.writeResult(id, { ok: true, stopReason: 'end_turn', sessionId: 'session-1' });
      return { exitCode: 0 };
    };
    const runtime = runtimeWith(runner);

    const outcome = await runtime.execute(
      execution({ upstream: [{ nodeId: 'draft', dir: upstream }] }),
    );

    if (!outcome.ok) throw new Error(outcome.error);
    expect(JSON.parse(captured.settings)).toEqual({
      quietStartup: true,
      defaultProjectTrust: 'never',
    });
    expect(JSON.parse(captured.models)).toMatchObject({
      providers: {
        deepseek: { apiKey: 'sk-test-key', models: [{ id: 'deepseek-flash' }] },
      },
    });

    const sent = JSON.parse(captured.execution);
    expect(sent.model).toBe('deepseek/deepseek-flash');
    expect(sent.cwd).toBe('/work');
    expect(sent.brief).toMatchObject({
      runId: 'run-1',
      projectId: 'project-1',
      nodeId: 'node-1',
      nodeName: '编码',
      round: 1,
      attempt: 1,
      roleCard: { versionId: 'role-dev-v1', name: '研发工程师' },
      outputs: '实现说明.md',
      upstream: [
        {
          nodeId: 'draft',
          path: '/upstream/draft',
          files: [{ path: 'spec.md', size: Buffer.byteLength('需求') }],
        },
      ],
    });
    expect(sent.prompt).toContain('实现功能并记录假设。');
    expect(sent.prompt).toContain('上游产物');
    expect(sent.prompt).toContain('沙箱策略');

    const control = runner.mountSource(runner.specs[0], '/control');
    expect(existsSync(path.join(control, 'execution.json'))).toBe(true);
    expect(existsSync(path.join(runner.mountSource(runner.specs[0], '/agent')))).toBe(false);
  });

  it('writes an imported pi models.json credential for a custom provider', async () => {
    const runner = new FakeContainerRunner();
    const models = {
      providers: {
        tokenplus: {
          baseUrl: 'https://gateway.example.test/v1',
          api: 'openai-completions',
          apiKey: 'sk-test-key',
          authHeader: true,
          models: [{ id: 'hy4.1-flash', name: 'hy4.1-flash' }],
        },
      },
    };
    let writtenModels = '';
    let wroteAuth = true;
    runner.waitImpl = async (id) => {
      const agentDir = runner.mountSource(runner.specFor(id), '/agent');
      writtenModels = readFileSync(path.join(agentDir, 'models.json'), 'utf8');
      wroteAuth = existsSync(path.join(agentDir, 'auth.json'));
      runner.writeResult(id, { ok: true, stopReason: 'end_turn', sessionId: 'session-custom' });
      return { exitCode: 0 };
    };
    const runtime = runtimeWith(runner, {
      credentials: credentialResolver({
        provider: 'tokenplus',
        format: 'auth_json',
        secret: JSON.stringify(models),
      }),
    });

    const outcome = await runtime.execute(
      execution({
        model: 'tokenplus/hy4.1-flash',
        roleCard: {
          ...roleCard,
          agentProfile: { ...roleCard.agentProfile, model: 'tokenplus/hy4.1-flash' },
        },
      }),
    );

    if (!outcome.ok) throw new Error(outcome.error);
    expect(JSON.parse(writtenModels)).toEqual(models);
    expect(wroteAuth).toBe(false);
  });

  it('reports a missing model credential before starting a container', async () => {
    const runner = new FakeContainerRunner();
    const runtime = runtimeWith(runner, { credentials: credentialResolver(null) });

    const outcome = await runtime.execute(execution());

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.retryable).toBe(true);
      expect(outcome.error).toContain('deepseek');
      expect(outcome.error).toContain('凭据');
    }
    expect(runner.specs).toHaveLength(0);
  });

  it('reports a role-card lookup failure instead of claiming the node is unbound', async () => {
    const runner = new FakeContainerRunner();
    const runtime = runtimeWith(runner);

    const outcome = await runtime.execute(
      execution({ roleCardError: 'connection refused', roleCard: null, model: null }),
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toContain('无法读取节点绑定的角色卡');
      expect(outcome.error).toContain('connection refused');
    }
    expect(runner.specs).toHaveLength(0);
  });

  it('reports a missing role card before starting a container', async () => {
    const runner = new FakeContainerRunner();
    const runtime = runtimeWith(runner);

    const outcome = await runtime.execute(execution({ roleCard: null, model: null }));

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain('角色卡');
    expect(runner.specs).toHaveLength(0);
  });

  it('reports a malformed model reference before starting a container', async () => {
    const runner = new FakeContainerRunner();
    const runtime = runtimeWith(runner);

    const outcome = await runtime.execute(execution({ model: 'deepseek-flash' }));

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain('provider/model');
    expect(runner.specs).toHaveLength(0);
  });

  it('reports an unsupported role-card harness before starting a container', async () => {
    const runner = new FakeContainerRunner();
    const runtime = runtimeWith(runner);

    const outcome = await runtime.execute(
      execution({
        roleCard: {
          ...roleCard,
          agentProfile: { ...roleCard.agentProfile, harness: 'claude' },
        },
      }),
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain('harness「claude」');
    expect(runner.specs).toHaveLength(0);
  });

  it('maps a successful session result to usage and keeps the transcript', async () => {
    const runner = new FakeContainerRunner();
    let control = '';
    let transcriptPath = '';
    runner.waitImpl = async (id) => {
      control = runner.writeResult(id, {
        ok: true,
        summary: 'pi 会话完成：end_turn',
        stopReason: 'end_turn',
        sessionId: 'session-1',
        model: 'deepseek/deepseek-flash',
        usage: { tokensUsed: 1540, contextSize: 128000, costUsd: 0.002 },
        toolCalls: 2,
        durationMs: 1600,
      });
      transcriptPath = path.join(control, 'transcript.jsonl');
      writeFileSync(transcriptPath, '{"type":"session.start"}\n', 'utf8');
      return { exitCode: 0 };
    };
    const runtime = runtimeWith(runner);

    const outcome = await runtime.execute(execution());

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.summary).toBe('pi 会话完成：end_turn');
    expect(outcome.usage).toMatchObject({
      sessionId: 'session-1',
      provider: 'deepseek',
      model: 'deepseek/deepseek-flash',
      tokensUsed: 1540,
      contextSize: 128000,
      costUsd: 0.002,
      toolCalls: 2,
      durationMs: 1600,
    });
    expect(outcome.usage?.transcriptPath?.replace(/\\/g, '/')).toMatch(
      /^harness-sessions\/run-1\/node-1\/.+\/control\/transcript\.jsonl$/,
    );
    expect(
      existsSync(path.join(dataRoot, outcome.usage!.transcriptPath!)),
    ).toBe(true);
  });

  it('maps a failed session result to a readable error with usage', async () => {
    const runner = new FakeContainerRunner();
    runner.waitImpl = async (id) => {
      runner.writeResult(id, {
        ok: false,
        error: 'DeepSeek 返回 401：API key 无效',
        stopReason: 'error',
        sessionId: 'session-1',
        usage: { tokensUsed: 42, contextSize: 128000 },
        toolCalls: 0,
        durationMs: 900,
      });
      return { exitCode: 1 };
    };
    const runtime = runtimeWith(runner);

    const outcome = await runtime.execute(execution());

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toContain('DeepSeek 返回 401');
    expect(outcome.retryable).toBe(true);
    expect(outcome.usage).toMatchObject({ sessionId: 'session-1', tokensUsed: 42 });
  });

  it('treats an untracked cancelled session as a harness failure', async () => {
    const runner = new FakeContainerRunner();
    runner.waitImpl = async (id) => {
      runner.writeResult(id, {
        ok: true,
        stopReason: 'cancelled',
        sessionId: 'session-1',
        usage: { tokensUsed: 10, contextSize: 128000 },
      });
      return { exitCode: 0 };
    };
    const runtime = runtimeWith(runner);

    const outcome = await runtime.execute(execution());

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.cancelled).toBeUndefined();
      expect(outcome.error).toContain('未被平台取消');
    }
  });

  it('does not start a container when cancellation arrived first', async () => {
    const runner = new FakeContainerRunner();
    const runtime = runtimeWith(runner);

    await runtime.cancel({ runId: 'run-1', nodeId: 'node-1' });
    const outcome = await runtime.execute(execution());

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.cancelled).toBe(true);
    expect(runner.specs).toHaveLength(0);
  });

  it('cancels a running harness with a five-second grace period', async () => {
    const runner = new FakeContainerRunner();
    let release!: (value: { exitCode: number }) => void;
    runner.waitImpl = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const audit = { record: vi.fn(async () => {}) };
    const runtime = runtimeWith(runner, { audit });
    const running = runtime.execute(execution());

    await vi.waitFor(() => expect(runner.specs).toHaveLength(1));
    await runtime.cancel({ runId: 'run-1', nodeId: 'node-1' });

    expect(runner.stopped).toEqual([
      { id: 'c1', options: { graceSeconds: 5 } },
    ]);
    expect(audit.record).toHaveBeenCalledWith(
      null,
      'agent.cancel.requested',
      'run-1/node-1',
      expect.objectContaining({ containerId: 'c1', graceSeconds: 5 }),
    );

    release({ exitCode: 0 });
    const outcome = await running;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.cancelled).toBe(true);
    expect(runner.removed).toEqual(['c1']);
  });

  it('fails when the harness exits successfully without a result file', async () => {
    const runner = new FakeContainerRunner();
    runner.waitImpl = async () => ({ exitCode: 0 });
    const runtime = runtimeWith(runner);

    const outcome = await runtime.execute(execution());

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain('result.json');
  });

  it('maps node directories to the Docker host data path', async () => {
    const runner = new FakeContainerRunner();
    const runtime = runtimeWith(runner, {
      hostDataDir: '/var/lib/docker/volumes/cowoker-data/_data',
    });
    const input = execution({
      upstream: [
        { nodeId: 'draft', dir: path.join(dataRoot, 'projects/p1/nodes/draft') },
      ],
    });

    await runtime.execute(input);

    const hostData = '/var/lib/docker/volumes/cowoker-data/_data';
    const byTarget = Object.fromEntries(
      (runner.specs[0].mounts ?? []).map((mount) => [mount.target, mount.source]),
    );
    expect(byTarget['/work']).toBe(`${hostData}/projects/p1/nodes/node-1`);
    expect(byTarget['/upstream/draft']).toBe(`${hostData}/projects/p1/nodes/draft`);
    expect(byTarget['/shared']).toBe(`${hostData}/projects/p1/shared`);
  });

  it('turns a container start failure into a readable outcome', async () => {
    const runner = new FakeContainerRunner();
    runner.startError = new Error('镜像不存在：cowoker/harness-pi:1.9.0');
    const runtime = runtimeWith(runner);

    const outcome = await runtime.execute(execution());

    expect(outcome).toEqual({
      ok: false,
      error: '镜像不存在：cowoker/harness-pi:1.9.0',
      retryable: true,
    });
    expect(runner.removed).toEqual([]);
  });

  it('reports a non-zero harness exit with the logs tail', async () => {
    const runner = new FakeContainerRunner();
    runner.exitCode = 2;
    runner.logsText = 'starting pi\nTool failed: missing output\n';
    const runtime = runtimeWith(runner);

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
    const runtime = runtimeWith(runner, { audit, stopGraceSeconds: 3 });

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

  it('rejects the fake runtime in production', () => {
    expect(() =>
      resolveAgentRuntimeMode({ AGENT_RUNTIME: 'fake', NODE_ENV: 'production' }),
    ).toThrow(/生产/);
    expect(() =>
      createAgentRuntime({
        env: { AGENT_RUNTIME: 'fake', NODE_ENV: 'production' },
        runner: new FakeContainerRunner(),
      }),
    ).toThrow(/AGENT_RUNTIME=fake/);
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
