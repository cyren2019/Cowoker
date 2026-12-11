import { describe, expect, it } from 'vitest';
import {
  ContainerStopTimeoutError,
  DockerContainerRunner,
  DockerTransportError,
  demuxDockerLogs,
  type DockerRequest,
  type DockerResponse,
  type DockerTransport,
} from './container-runner';

class FakeTransport implements DockerTransport {
  readonly requests: DockerRequest[] = [];

  constructor(
    private readonly handler: (
      request: DockerRequest,
    ) => DockerResponse | Promise<DockerResponse>,
  ) {}

  async request(request: DockerRequest): Promise<DockerResponse> {
    this.requests.push(request);
    return this.handler(request);
  }
}

const json = (value: unknown, status = 200): DockerResponse => ({
  status,
  body: Buffer.from(JSON.stringify(value)),
});
const empty = (status = 204): DockerResponse => ({ status, body: Buffer.alloc(0) });

describe('DockerContainerRunner', () => {
  it('creates and starts a labeled container with mounts and env', async () => {
    const transport = new FakeTransport((request) =>
      request.path.startsWith('/containers/create')
        ? json({ Id: 'c1' }, 201)
        : empty(),
    );
    const runner = new DockerContainerRunner(transport);

    const handle = await runner.start({
      image: 'cowoker/harness-pi:1.9.0',
      name: 'cowoker-harness-run-1-node-1',
      env: { COWOKER_EXECUTION: '{"nodeId":"node-1"}' },
      labels: {
        'cowoker.managed': 'true',
        'cowoker.run': 'run-1',
        'cowoker.node': 'node-1',
      },
      mounts: [
        { source: '/data/node', target: '/work' },
        { source: '/data/upstream', target: '/upstream/a', readOnly: true },
      ],
      workingDir: '/work',
    });

    expect(handle).toEqual({ id: 'c1' });
    expect(transport.requests[0].method).toBe('POST');
    expect(transport.requests[0].path).toContain(
      '/containers/create?name=cowoker-harness-run-1-node-1',
    );
    expect(transport.requests[0].body).toMatchObject({
      Image: 'cowoker/harness-pi:1.9.0',
      Labels: { 'cowoker.managed': 'true', 'cowoker.run': 'run-1', 'cowoker.node': 'node-1' },
      WorkingDir: '/work',
      HostConfig: {
        Binds: ['/data/node:/work:rw', '/data/upstream:/upstream/a:ro'],
      },
    });
    expect((transport.requests[0].body as any).Env).toContain(
      'COWOKER_EXECUTION={"nodeId":"node-1"}',
    );
    expect(transport.requests[1].method).toBe('POST');
    expect(transport.requests[1].path).toBe('/containers/c1/start');
  });

  it('reports a missing harness image and does not start the container', async () => {
    const transport = new FakeTransport(() =>
      json({ message: 'No such image: cowoker/harness-pi:1.9.0' }, 404),
    );
    const runner = new DockerContainerRunner(transport);

    await expect(
      runner.start({ image: 'cowoker/harness-pi:1.9.0', labels: {} }),
    ).rejects.toThrow(/镜像不存在：cowoker\/harness-pi:1.9.0/);
    expect(transport.requests).toHaveLength(1);
  });

  it('reports a start failure with the Docker message and removes the container', async () => {
    const transport = new FakeTransport((request) => {
      if (request.path.startsWith('/containers/create')) return json({ Id: 'c2' }, 201);
      if (request.path === '/containers/c2/start') {
        return json({ message: 'port is already allocated' }, 500);
      }
      return empty();
    });
    const runner = new DockerContainerRunner(transport);

    await expect(runner.start({ image: 'img', labels: {} })).rejects.toThrow(
      /容器启动失败：port is already allocated/,
    );
    expect(transport.requests.at(-1)?.method).toBe('DELETE');
    expect(transport.requests.at(-1)?.path).toBe('/containers/c2?force=1&v=1');
  });

  it('stops a container with the requested grace period', async () => {
    const transport = new FakeTransport(() => empty());
    const runner = new DockerContainerRunner(transport);

    await runner.stop('c3', { graceSeconds: 7 });

    expect(transport.requests[0].method).toBe('POST');
    expect(transport.requests[0].path).toBe('/containers/c3/stop?t=7');
    expect(transport.requests[0].timeoutMs).toBeGreaterThan(7000);
  });

  it('maps a stop timeout to a readable error', async () => {
    const transport = new FakeTransport(() => {
      throw new DockerTransportError('socket timeout', 'ETIMEDOUT');
    });
    const runner = new DockerContainerRunner(transport);

    const failure = runner.stop('c4', { graceSeconds: 5 });

    await expect(failure).rejects.toBeInstanceOf(ContainerStopTimeoutError);
    await expect(failure).rejects.toThrow(/容器停止超时：c4 在 5 秒内未停止/);
  });

  it('lists containers by label filters', async () => {
    const transport = new FakeTransport(() =>
      json([
        {
          Id: 'c5',
          Names: ['/cowoker-harness-run-1-node-1'],
          Labels: { 'cowoker.run': 'run-1', 'cowoker.node': 'node-1' },
          State: 'running',
          Status: 'Up 2 seconds',
        },
      ]),
    );
    const runner = new DockerContainerRunner(transport);

    const containers = await runner.list(
      { 'cowoker.managed': 'true', 'cowoker.run': 'run-1' },
      { all: true },
    );

    const path = transport.requests[0].path;
    expect(path.startsWith('/containers/json?all=1&filters=')).toBe(true);
    const filters = JSON.parse(decodeURIComponent(path.split('filters=')[1]));
    expect(filters).toEqual({
      label: ['cowoker.managed=true', 'cowoker.run=run-1'],
    });
    expect(containers).toEqual([
      {
        id: 'c5',
        name: 'cowoker-harness-run-1-node-1',
        labels: { 'cowoker.run': 'run-1', 'cowoker.node': 'node-1' },
        state: 'running',
        running: true,
      },
    ]);
  });

  it('polls container state until it exits and returns the exit code', async () => {
    let calls = 0;
    const transport = new FakeTransport(() => {
      calls += 1;
      return calls === 1
        ? json({ State: { Running: true, ExitCode: 0 } })
        : json({ State: { Running: false, ExitCode: 3 } });
    });
    const runner = new DockerContainerRunner(transport);

    await expect(runner.wait('c6')).resolves.toEqual({ exitCode: 3 });
    expect(transport.requests.map((request) => request.path)).toEqual([
      '/containers/c6/json',
      '/containers/c6/json',
    ]);
    expect(transport.requests.every((request) => request.method === 'GET')).toBe(true);
  });

  it('reports a missing container while waiting', async () => {
    const transport = new FakeTransport(() =>
      json({ message: 'No such container' }, 404),
    );
    const runner = new DockerContainerRunner(transport);

    await expect(runner.wait('gone')).rejects.toThrow(/容器不存在/);
  });

  it('reads logs through the Docker multiplexed framing', async () => {
    const frame = (stream: number, text: string): Buffer => {
      const payload = Buffer.from(text, 'utf8');
      const header = Buffer.alloc(8);
      header[0] = stream;
      header.writeUInt32BE(payload.length, 4);
      return Buffer.concat([header, payload]);
    };
    const transport = new FakeTransport(() => ({
      status: 200,
      body: Buffer.concat([frame(1, 'stdout line\n'), frame(2, 'stderr line\n')]),
    }));
    const runner = new DockerContainerRunner(transport);

    const logs = await runner.logs('c7', { tail: 20 });

    expect(logs).toBe('stdout line\nstderr line\n');
    expect(transport.requests[0].path).toBe('/containers/c7/logs?stdout=1&stderr=1&tail=20');
  });

  it('ignores removing an already missing container', async () => {
    const transport = new FakeTransport(() => json({ message: 'No such container' }, 404));
    const runner = new DockerContainerRunner(transport);

    await expect(runner.remove('gone')).resolves.toBeUndefined();
  });
});

describe('demuxDockerLogs', () => {
  it('returns raw text when the payload is not framed', () => {
    expect(demuxDockerLogs(Buffer.from('plain output\n'))).toBe('plain output\n');
  });
});
