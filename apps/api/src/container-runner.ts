import http from 'node:http';
import { errorMessage } from './errors';

/** Labels every platform-managed container carries (ADR-0005). */
export const COWOKER_LABELS = {
  managed: 'cowoker.managed',
  run: 'cowoker.run',
  project: 'cowoker.project',
  node: 'cowoker.node',
  kind: 'cowoker.kind',
} as const;

export const HARNESS_CONTAINER_KIND = 'harness';

/** How often `wait` inspects a running container; the socket call itself is short. */
const WAIT_POLL_MS = 500;

export interface ContainerMount {
  /** Host path. */
  source: string;
  /** Path inside the container. */
  target: string;
  readOnly?: boolean;
}

export interface ContainerSpec {
  image: string;
  name?: string;
  /** Overrides the image CMD; the image ENTRYPOINT is kept. */
  command?: string[];
  env?: Record<string, string>;
  labels?: Record<string, string>;
  mounts?: ContainerMount[];
  workingDir?: string;
  /** Docker network to join, so nginx can resolve the container by name. */
  networkMode?: string;
  /** Container user, e.g. `0` to write bind mounts created by the API. */
  user?: string;
}

export interface ContainerHandle {
  id: string;
}

export interface ContainerInfo {
  id: string;
  name: string;
  labels: Record<string, string>;
  state: string;
  running: boolean;
}

export interface StopContainerOptions {
  graceSeconds?: number;
}

export interface ListContainerOptions {
  all?: boolean;
}

export interface LogContainerOptions {
  tail?: number;
}

/**
 * Container lifecycle boundary (ADR-0005). Everything the platform starts is
 * labeled with cowoker.managed / run / project / node / kind so restart
 * recovery can find orphans without guessing container names.
 */
export interface ContainerRunner {
  start(spec: ContainerSpec): Promise<ContainerHandle>;
  stop(id: string, options?: StopContainerOptions): Promise<void>;
  remove(id: string): Promise<void>;
  list(labels?: Record<string, string>, options?: ListContainerOptions): Promise<ContainerInfo[]>;
  wait(id: string): Promise<{ exitCode: number }>;
  logs(id: string, options?: LogContainerOptions): Promise<string>;
}

export class ContainerRunnerError extends Error {}

export class ContainerStopTimeoutError extends ContainerRunnerError {}

/** Audit action for a failed stop; shared by shutdown and startup cleanup. */
export function stopFailureAction(error: unknown): 'container.stopTimeout' | 'container.stopFailed' {
  return error instanceof ContainerStopTimeoutError
    ? 'container.stopTimeout'
    : 'container.stopFailed';
}

export interface DockerRequest {
  method: string;
  path: string;
  body?: unknown;
  /** 0 or omitted means no client-side timeout. */
  timeoutMs?: number;
}

export interface DockerResponse {
  status: number;
  body: Buffer;
}

export interface DockerTransport {
  request(request: DockerRequest): Promise<DockerResponse>;
}

export class DockerTransportError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'DockerTransportError';
  }
}

function isTimeout(error: unknown): boolean {
  if (error instanceof DockerTransportError && error.code === 'ETIMEDOUT') return true;
  return /timed? ?out/i.test(errorMessage(error));
}

function dockerMessage(response: DockerResponse): string {
  const text = response.body.toString('utf8').trim();
  if (text) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed?.message === 'string' && parsed.message) return parsed.message;
    } catch {
      // Not JSON; fall through to the raw body.
    }
  }
  return text || `HTTP ${response.status}`;
}

function parseJson(response: DockerResponse): any {
  const text = response.body.toString('utf8');
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new ContainerRunnerError(`Docker 返回了无法解析的响应：${text.slice(0, 200)}`);
  }
}

function containerName(names: string[] | undefined): string {
  return (names?.[0] ?? '').replace(/^\//, '');
}

function toContainerInfo(raw: any): ContainerInfo {
  const state = String(raw?.State ?? 'unknown');
  return {
    id: String(raw?.Id ?? ''),
    name: containerName(raw?.Names),
    labels: (raw?.Labels ?? {}) as Record<string, string>,
    state,
    running: state === 'running',
  };
}

export class DockerContainerRunner implements ContainerRunner {
  constructor(
    private readonly transport: DockerTransport,
    private readonly defaults: { createTimeoutMs?: number; startTimeoutMs?: number } = {},
  ) {}

  async start(spec: ContainerSpec): Promise<ContainerHandle> {
    const query = spec.name ? `?name=${encodeURIComponent(spec.name)}` : '';
    const body = {
      Image: spec.image,
      ...(spec.command ? { Cmd: spec.command } : {}),
      ...(spec.user ? { User: spec.user } : {}),
      Env: Object.entries(spec.env ?? {}).map(([key, value]) => `${key}=${value}`),
      Labels: spec.labels ?? {},
      ...(spec.workingDir ? { WorkingDir: spec.workingDir } : {}),
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      HostConfig: {
        Binds: (spec.mounts ?? []).map(
          (mount) => `${mount.source}:${mount.target}:${mount.readOnly ? 'ro' : 'rw'}`,
        ),
        ...(spec.networkMode ? { NetworkMode: spec.networkMode } : {}),
      },
    };

    const created = await this.transport.request({
      method: 'POST',
      path: `/containers/create${query}`,
      body,
      timeoutMs: this.defaults.createTimeoutMs ?? 30_000,
    });

    if (created.status === 404) {
      throw new ContainerRunnerError(
        `镜像不存在：${spec.image}。请先构建或拉取该镜像。`,
      );
    }
    if (created.status === 409) {
      throw new ContainerRunnerError(`容器名冲突：${spec.name ?? spec.image}`);
    }
    if (created.status >= 400) {
      throw new ContainerRunnerError(
        `容器创建失败（HTTP ${created.status}）：${dockerMessage(created)}`,
      );
    }

    const id = parseJson(created)?.Id as string | undefined;
    if (!id) throw new ContainerRunnerError('容器创建失败：Docker 未返回容器 id');

    try {
      const started = await this.transport.request({
        method: 'POST',
        path: `/containers/${id}/start`,
        timeoutMs: this.defaults.startTimeoutMs ?? 60_000,
      });
      if (started.status >= 400) {
        throw new ContainerRunnerError(`容器启动失败：${dockerMessage(started)}`);
      }
    } catch (error) {
      await this.remove(id).catch(() => {});
      if (error instanceof ContainerRunnerError) throw error;
      throw new ContainerRunnerError(`容器启动失败：${errorMessage(error)}`);
    }

    return { id };
  }

  async stop(id: string, options: StopContainerOptions = {}): Promise<void> {
    const grace = Math.max(0, Math.floor(options.graceSeconds ?? 10));
    try {
      const response = await this.transport.request({
        method: 'POST',
        path: `/containers/${id}/stop?t=${grace}`,
        timeoutMs: (grace + 5) * 1000,
      });
      if (response.status === 404 || response.status === 304 || response.status < 400) return;
      const message = dockerMessage(response);
      if (/did not stop|timed? ?out/i.test(message)) {
        throw new ContainerStopTimeoutError(
          `容器停止超时：${id} 在 ${grace} 秒内未停止（${message}）`,
        );
      }
      throw new ContainerRunnerError(
        `容器停止失败（HTTP ${response.status}）：${message}`,
      );
    } catch (error) {
      if (error instanceof ContainerRunnerError) throw error;
      if (isTimeout(error)) {
        throw new ContainerStopTimeoutError(
          `容器停止超时：${id} 在 ${grace} 秒内未停止`,
        );
      }
      throw new ContainerRunnerError(`容器停止失败：${errorMessage(error)}`);
    }
  }

  async remove(id: string): Promise<void> {
    const response = await this.transport.request({
      method: 'DELETE',
      path: `/containers/${id}?force=1&v=1`,
      timeoutMs: 30_000,
    });
    if (response.status === 404 || response.status < 400) return;
    throw new ContainerRunnerError(
      `容器删除失败（HTTP ${response.status}）：${dockerMessage(response)}`,
    );
  }

  async list(
    labels: Record<string, string> = {},
    options: ListContainerOptions = {},
  ): Promise<ContainerInfo[]> {
    const filters = {
      label: Object.entries(labels).map(([key, value]) => `${key}=${value}`),
    };
    const response = await this.transport.request({
      method: 'GET',
      path: `/containers/json?all=${options.all === false ? 0 : 1}&filters=${encodeURIComponent(
        JSON.stringify(filters),
      )}`,
      timeoutMs: 30_000,
    });
    if (response.status >= 400) {
      throw new ContainerRunnerError(
        `容器列表获取失败（HTTP ${response.status}）：${dockerMessage(response)}`,
      );
    }
    const rows = parseJson(response);
    if (!Array.isArray(rows)) throw new ContainerRunnerError('容器列表响应格式不合法');
    return rows.map(toContainerInfo).filter((container) => container.id);
  }

  /**
   * Docker Desktop drops long-lived `/wait` requests on the socket after a few
   * seconds, which used to fail a still-running harness. Poll the container
   * state with short requests instead; each one is safe to retry on its own.
   */
  async wait(id: string): Promise<{ exitCode: number }> {
    for (;;) {
      const response = await this.transport.request({
        method: 'GET',
        path: `/containers/${id}/json`,
        timeoutMs: 30_000,
      });
      if (response.status === 404) throw new ContainerRunnerError(`容器不存在：${id}`);
      if (response.status >= 400) {
        throw new ContainerRunnerError(
          `等待容器结束失败（HTTP ${response.status}）：${dockerMessage(response)}`,
        );
      }
      const state = parseJson(response)?.State;
      if (!state || typeof state.Running !== 'boolean') {
        throw new ContainerRunnerError('等待容器结束失败：Docker 未返回容器状态');
      }
      if (!state.Running) {
        if (typeof state.ExitCode !== 'number') {
          throw new ContainerRunnerError('等待容器结束失败：Docker 未返回退出码');
        }
        return { exitCode: state.ExitCode };
      }
      await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS));
    }
  }

  async logs(id: string, options: LogContainerOptions = {}): Promise<string> {
    const tail = Math.max(0, Math.floor(options.tail ?? 100));
    const response = await this.transport.request({
      method: 'GET',
      path: `/containers/${id}/logs?stdout=1&stderr=1&tail=${tail}`,
      timeoutMs: 30_000,
    });
    if (response.status === 404) return '';
    if (response.status >= 400) {
      throw new ContainerRunnerError(
        `容器日志获取失败（HTTP ${response.status}）：${dockerMessage(response)}`,
      );
    }
    return demuxDockerLogs(response.body);
  }
}

/**
 * Docker multiplexes stdout/stderr as 8-byte header frames when TTY is off.
 * Falls back to raw text for responses that are not framed.
 */
export function demuxDockerLogs(payload: Buffer): string {
  const chunks: string[] = [];
  let offset = 0;

  while (offset + 8 <= payload.length) {
    const stream = payload[offset];
    if (stream !== 0 && stream !== 1 && stream !== 2) {
      return payload.toString('utf8');
    }
    const size = payload.readUInt32BE(offset + 4);
    if (size > payload.length - offset - 8) return payload.toString('utf8');
    chunks.push(payload.subarray(offset + 8, offset + 8 + size).toString('utf8'));
    offset += 8 + size;
  }

  return chunks.length ? chunks.join('') : payload.toString('utf8');
}

/** Resolves the Docker Engine socket from the environment. */
export function resolveDockerSocket(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DOCKER_SOCKET) return env.DOCKER_SOCKET;
  const host = env.DOCKER_HOST?.trim();
  if (host) {
    if (host.startsWith('unix://')) return host.slice('unix://'.length);
    if (host.startsWith('npipe://')) return host.slice('npipe://'.length);
    throw new ContainerRunnerError(
      `不支持的 DOCKER_HOST：${host}。M1 只支持 unix/npipe socket。`,
    );
  }
  return process.platform === 'win32' ? '//./pipe/docker_engine' : '/var/run/docker.sock';
}

export class HttpDockerTransport implements DockerTransport {
  constructor(
    private readonly socketPath: string,
    private readonly defaultTimeoutMs = 30_000,
  ) {}

  request({ method, path, body, timeoutMs }: DockerRequest): Promise<DockerResponse> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const headers: Record<string, string> = { Host: 'docker' };
      if (payload) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = String(payload.length);
      }

      const timeout = timeoutMs ?? this.defaultTimeoutMs;
      const request = http.request(
        {
          socketPath: this.socketPath,
          path,
          method,
          headers,
          ...(timeout > 0 ? { timeout } : {}),
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          response.on('end', () =>
            resolve({
              status: response.statusCode ?? 0,
              body: Buffer.concat(chunks),
            }),
          );
          response.on('error', (error) =>
            reject(
              new DockerTransportError(
                `Docker 响应读取失败：${error.message}`,
                (error as NodeJS.ErrnoException).code,
              ),
            ),
          );
        },
      );

      request.on('timeout', () => {
        request.destroy(
          new DockerTransportError(`Docker 请求超时：${method} ${path}`, 'ETIMEDOUT'),
        );
      });
      request.on('error', (error) => {
        const code = (error as NodeJS.ErrnoException).code;
        if (error instanceof DockerTransportError) {
          reject(error);
          return;
        }
        const suffix =
          code === 'ENOENT' || code === 'ECONNREFUSED'
            ? `（无法连接 Docker socket：${this.socketPath}）`
            : '';
        reject(
          new DockerTransportError(
            `Docker 请求失败：${method} ${path}：${error.message}${suffix}`,
            code,
          ),
        );
      });

      if (payload) request.write(payload);
      request.end();
    });
  }
}

export function createDockerRunner(
  env: NodeJS.ProcessEnv = process.env,
  transport?: DockerTransport,
): DockerContainerRunner {
  return new DockerContainerRunner(
    transport ?? new HttpDockerTransport(resolveDockerSocket(env)),
  );
}
