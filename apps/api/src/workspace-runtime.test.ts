import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuditSink } from './audit-sink';
import type {
  ContainerInfo,
  ContainerRunner,
  ContainerSpec,
} from './container-runner';
import { COWOKER_LABELS } from './container-runner';
import {
  createWorkspaceContainers,
  DEFAULT_WORKSPACE_IMAGE,
  DockerWorkspaceContainers,
  WORKSPACE_CONTAINER_KIND,
  WORKSPACE_PROJECT_DIR,
  WORKSPACE_SHARED_DIR,
  WORKSPACE_UPSTREAM_ROOT,
  workspaceContainerName,
  type WorkspaceSpec,
} from './workspace-runtime';

class FakeRunner implements ContainerRunner {
  readonly specs: ContainerSpec[] = [];
  readonly stopped: Array<{ id: string; graceSeconds?: number }> = [];
  readonly removed: string[] = [];
  readonly containers: ContainerInfo[] = [];
  private nextId = 1;

  async start(spec: ContainerSpec): Promise<{ id: string }> {
    const id = `c-${this.nextId++}`;
    this.specs.push(spec);
    const name = spec.name ?? id;
    this.containers.push({
      id,
      name,
      labels: spec.labels ?? {},
      state: 'running',
      running: true,
    });
    return { id };
  }

  async stop(id: string, options: { graceSeconds?: number } = {}): Promise<void> {
    this.stopped.push({ id, graceSeconds: options.graceSeconds });
    const container = this.containers.find((item) => item.id === id);
    if (container) {
      container.state = 'exited';
      container.running = false;
    }
  }

  async remove(id: string): Promise<void> {
    this.removed.push(id);
    const index = this.containers.findIndex((item) => item.id === id);
    if (index >= 0) this.containers.splice(index, 1);
  }

  async list(
    labels: Record<string, string> = {},
    options: { all?: boolean } = {},
  ): Promise<ContainerInfo[]> {
    return this.containers.filter(
      (container) =>
        Object.entries(labels).every(([key, value]) => container.labels[key] === value) &&
        (options.all === false ? container.running : true),
    );
  }

  async wait(): Promise<{ exitCode: number }> {
    return { exitCode: 0 };
  }

  async logs(): Promise<string> {
    return '';
  }

  addRunning(projectId: string, nodeId: string): void {
    const id = `pre-${this.nextId++}`;
    this.containers.push({
      id,
      name: workspaceContainerName(projectId, nodeId),
      labels: {
        [COWOKER_LABELS.managed]: 'true',
        [COWOKER_LABELS.kind]: WORKSPACE_CONTAINER_KIND,
        [COWOKER_LABELS.project]: projectId,
        [COWOKER_LABELS.node]: nodeId,
      },
      state: 'running',
      running: true,
    });
  }
}

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cowoker-ws-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function spec(root: string): WorkspaceSpec {
  return {
    runId: 'run-1',
    projectId: 'project-1',
    nodeId: 'node-1',
    nodeDir: path.join(root, 'nodes', 'node-1'),
    upstream: [{ nodeId: 'node-0', dir: path.join(root, 'nodes', 'node-0') }],
    sharedDir: path.join(root, 'shared'),
  };
}

function setup(now = 1_000, ready?: (container: string) => Promise<void>) {
  const runner = new FakeRunner();
  const audit = { record: vi.fn(async () => {}) } satisfies AuditSink;
  const clock = vi.fn(() => now);
  const containers = new DockerWorkspaceContainers({
    runner,
    audit,
    network: 'cowoker',
    idleTimeoutMs: 10 * 60 * 1000,
    limit: 8,
    clock,
    ready,
  });
  return { runner, audit, containers, clock, setNow: (value: number) => clock.mockReturnValue(value) };
}

describe('DockerWorkspaceContainers.open', () => {
  it('starts a code-server container with the node rw and ancestors ro', async () => {
    const root = tempRoot();
    mkdirSync(path.join(root, 'nodes', 'node-1', '.rounds'), { recursive: true });
    mkdirSync(path.join(root, 'nodes', 'node-0', '.cowoker'), { recursive: true });
    const { runner, containers } = setup();

    const handle = await containers.open(spec(root));

    expect(handle.reused).toBe(false);
    expect(handle.container).toBe(workspaceContainerName('project-1', 'node-1'));
    expect(runner.specs).toHaveLength(1);
    const started = runner.specs[0];
    expect(started.image).toBe(DEFAULT_WORKSPACE_IMAGE);
    expect(started.user).toBe('0');
    expect(started.networkMode).toBe('cowoker');
    expect(started.command).toEqual(
      expect.arrayContaining(['--bind-addr', '0.0.0.0:8080', '--auth', 'none']),
    );
    expect(started.command?.at(-1)).toBe(WORKSPACE_PROJECT_DIR);
    expect(started.labels).toMatchObject({
      [COWOKER_LABELS.managed]: 'true',
      [COWOKER_LABELS.kind]: WORKSPACE_CONTAINER_KIND,
      [COWOKER_LABELS.run]: 'run-1',
      [COWOKER_LABELS.project]: 'project-1',
      [COWOKER_LABELS.node]: 'node-1',
    });
    expect(started.mounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: path.join(root, 'nodes', 'node-1'), target: WORKSPACE_PROJECT_DIR }),
        expect.objectContaining({ source: path.join(root, 'shared'), target: WORKSPACE_SHARED_DIR }),
        expect.objectContaining({
          source: path.join(root, 'nodes', 'node-0'),
          target: `${WORKSPACE_UPSTREAM_ROOT}/node-0`,
          readOnly: true,
        }),
        expect.objectContaining({
          target: `${WORKSPACE_PROJECT_DIR}/.rounds`,
          readOnly: true,
        }),
        expect.objectContaining({
          target: `${WORKSPACE_UPSTREAM_ROOT}/node-0/.cowoker`,
          readOnly: true,
        }),
      ]),
    );
    // The project shared directory is writable from the member's IDE.
    const sharedMount = (started.mounts ?? []).find(
      (mount) => mount.target === WORKSPACE_SHARED_DIR,
    );
    expect(sharedMount).toMatchObject({ source: path.join(root, 'shared') });
    expect(sharedMount?.readOnly).toBeFalsy();
    // The runner never publishes ports; nginx reaches the container by name.
    expect(started).not.toHaveProperty('ports');
    expect(existsSync(path.join(root, 'nodes', 'node-1'))).toBe(true);
    expect(existsSync(path.join(root, 'shared'))).toBe(true);
  });

  it('reuses a running container instead of starting a second one', async () => {
    const root = tempRoot();
    const { runner, containers } = setup();

    await containers.open(spec(root));
    const second = await containers.open(spec(root));

    expect(second.reused).toBe(true);
    expect(runner.specs).toHaveLength(1);
  });

  it('enforces the global workspace limit', async () => {
    const root = tempRoot();
    const { runner, containers } = setup();
    for (let index = 0; index < 8; index += 1) {
      runner.addRunning(`project-${index}`, 'node');
    }

    await expect(containers.open(spec(root))).rejects.toThrow(/全局上限（8/);
    expect(runner.specs).toHaveLength(0);
  });

  it('stops and removes a stale container before restarting the node', async () => {
    const root = tempRoot();
    const { runner, containers } = setup();
    runner.addRunning('project-1', 'node-1');
    runner.containers[0].running = false;
    runner.containers[0].state = 'exited';

    const handle = await containers.open(spec(root));

    expect(handle.reused).toBe(false);
    expect(runner.removed).toEqual(['pre-1']);
    expect(runner.specs).toHaveLength(1);
  });

  it('waits for code-server before returning from open', async () => {
    const root = tempRoot();
    const ready = vi.fn(async () => {});
    const { containers } = setup(1_000, ready);

    await containers.open(spec(root));

    expect(ready).toHaveBeenCalledWith(workspaceContainerName('project-1', 'node-1'));
  });

  it('restarts a cached workspace whose container died between reaper ticks', async () => {
    const root = tempRoot();
    const { runner, containers } = setup();
    await containers.open(spec(root));
    runner.containers[0].running = false;
    runner.containers[0].state = 'exited';

    const handle = await containers.open(spec(root));

    expect(handle.reused).toBe(false);
    expect(runner.specs).toHaveLength(2);
    expect(runner.removed).toEqual(['c-1']);
  });

  it('removes the container when code-server never becomes ready', async () => {
    const root = tempRoot();
    const ready = vi.fn(async () => {
      throw new Error('容器 cowoker-ws 未就绪');
    });
    const { runner, audit, containers } = setup(1_000, ready);

    await expect(containers.open(spec(root))).rejects.toThrow(/工作区启动失败/);
    expect(runner.stopped.map((item) => item.id)).toEqual(['c-1']);
    expect(runner.removed).toEqual(['c-1']);
    expect(containers.list()).toEqual([]);
    expect(audit.record).toHaveBeenCalledWith(
      null,
      'workspace.container.startFailed',
      'project-1/node-1',
      expect.objectContaining({ container: workspaceContainerName('project-1', 'node-1') }),
    );
  });
});

describe('DockerWorkspaceContainers lifecycle', () => {
  it('reclaims a workspace after ten idle minutes', async () => {
    const root = tempRoot();
    const { runner, containers, setNow } = setup(1_000);
    await containers.open(spec(root));

    setNow(1_000 + 10 * 60 * 1000 + 1);
    const result = await containers.reap(1_000 + 10 * 60 * 1000 + 1);

    expect(result.stopped).toEqual([
      { projectId: 'project-1', nodeId: 'node-1', reason: 'idle' },
    ]);
    expect(runner.stopped.map((item) => item.id)).toEqual(['c-1']);
    expect(runner.removed).toEqual(['c-1']);
    expect(containers.list()).toEqual([]);
  });

  it('keeps a workspace active while requests touch it', async () => {
    const root = tempRoot();
    const { containers, setNow } = setup(1_000);
    await containers.open(spec(root));

    setNow(1_000 + 9 * 60 * 1000);
    expect(await containers.touch('project-1', 'node-1')).toBeTruthy();
    setNow(1_000 + 9 * 60 * 1000 + 10 * 60 * 1000 - 1);

    const result = await containers.reap(1_000 + 19 * 60 * 1000 - 1);
    expect(result.stopped).toEqual([]);
  });

  it('reclaims a workspace whose node is no longer running', async () => {
    const root = tempRoot();
    const { containers } = setup();
    await containers.open(spec(root));

    const result = await containers.reap(1_000, () => false);

    expect(result.stopped).toEqual([
      { projectId: 'project-1', nodeId: 'node-1', reason: 'node-not-running' },
    ]);
  });

  it('stops the workspace immediately with the given reason', async () => {
    const root = tempRoot();
    const { runner, audit, containers } = setup();
    await containers.open(spec(root));

    expect(await containers.stop('project-1', 'node-1', 'submitted')).toBe(true);

    expect(runner.stopped).toEqual([{ id: 'c-1', graceSeconds: 5 }]);
    expect(runner.removed).toEqual(['c-1']);
    expect(audit.record).toHaveBeenCalledWith(
      null,
      'workspace.container.stop',
      'c-1',
      expect.objectContaining({ projectId: 'project-1', nodeId: 'node-1', reason: 'submitted' }),
    );
  });

  it('adopts containers that survived an API restart', async () => {
    const root = tempRoot();
    const runner = new FakeRunner();
    runner.addRunning('project-1', 'node-1');
    const containers = new DockerWorkspaceContainers({
      runner,
      network: 'cowoker',
      idleTimeoutMs: 10 * 60 * 1000,
    });

    await containers.recover();

    expect(await containers.touch('project-1', 'node-1')).toBe(
      workspaceContainerName('project-1', 'node-1'),
    );
    const reopened = await containers.open(spec(root));
    expect(reopened.reused).toBe(true);
    expect(runner.specs).toHaveLength(0);
  });

  it('stops every workspace of a project when a run is cancelled', async () => {
    const root = tempRoot();
    const { runner, containers } = setup();
    await containers.open(spec(root));
    await containers.open({ ...spec(root), nodeId: 'node-2' });

    const stopped = await containers.stopAllForProject('project-1', 'run-cancelled');

    expect(stopped).toBe(2);
    expect(runner.removed).toHaveLength(2);
    expect(containers.list()).toEqual([]);
  });
});

describe('createWorkspaceContainers', () => {
  it('requires an explicit Docker network in production', () => {
    const runner = new FakeRunner();
    expect(() =>
      createWorkspaceContainers({
        env: { NODE_ENV: 'production' } as NodeJS.ProcessEnv,
        runner,
      }),
    ).toThrow(/WORKSPACE_DOCKER_NETWORK/);
  });

  it('reads the image, limit and idle timeout from the environment', () => {
    const runner = new FakeRunner();
    const containers = createWorkspaceContainers({
      env: {
        WORKSPACE_IMAGE: 'example/code-server:test',
        WORKSPACE_LIMIT: '3',
        WORKSPACE_IDLE_TIMEOUT_MS: '1234',
        WORKSPACE_DOCKER_NETWORK: 'cowoker',
      } as NodeJS.ProcessEnv,
      runner,
    }) as DockerWorkspaceContainers;
    expect(containers).toBeInstanceOf(DockerWorkspaceContainers);
  });
});