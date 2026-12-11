import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { missingRequiredArtifacts, type OutputSpec } from './artifacts';
import type { PluginManifest, PluginOperation } from './plugins';

export class ExecutorError extends Error {}
export class PathJailError extends Error {}
export class TimeoutError extends Error {}

export interface ExecutorArtifact {
  path: string;
  sha256: string;
  size: number;
}

export type ExecutorResult =
  | { status: 'completed'; result: unknown; artifacts: ExecutorArtifact[] }
  | { status: 'accepted'; jobId: string };

export type PollResult = { status: 'running' } | Extract<ExecutorResult, { status: 'completed' }>;

export interface SubmitRequest {
  manifest: PluginManifest;
  operation: PluginOperation;
  input: unknown;
  workspace: string;
  secrets?: Record<string, string>;
  /** Non-secret environment for subprocess executors; ignored for http. */
  env?: Record<string, string>;
}

interface ReturnedArtifact {
  path: string;
  url?: string;
  sha256?: string;
}

/** An in-flight HTTP job the platform polls until `completed`. */
export interface HttpJob {
  jobId: string;
  manifest: PluginManifest;
  operation: PluginOperation;
  workspace: string;
  origin: string;
  deadline: number;
  secrets: Record<string, string>;
}

const OUTPUT_CAP = 1024 * 1024;
const DEFAULT_TIMEOUT_SECONDS = 30;

/**
 * Platform variables an untrusted subprocess needs to start and find its
 * toolchain. Everything else in the API environment (database credentials,
 * `COWOKER_SECRET_KEY`, admin password, …) stays out of the child process.
 */
const SUBPROCESS_ENV_ALLOWLIST = [
  'PATH',
  'PATHEXT',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'LANG',
  'LC_ALL',
  'TZ',
];

/**
 * Builds the subprocess environment from the allowlist only. Windows env names
 * are case-insensitive, so the actual host spelling is preserved there.
 */
function subprocessPlatformEnv(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const result: Record<string, string> = {};
  const caseInsensitive = process.platform === 'win32';
  for (const name of SUBPROCESS_ENV_ALLOWLIST) {
    const key = caseInsensitive
      ? Object.keys(source).find((candidate) => candidate.toLowerCase() === name.toLowerCase())
      : name;
    const value = key === undefined ? undefined : source[key];
    if (key !== undefined && value !== undefined) result[key] = value;
  }
  return result;
}

function artifactPath(input: string): string {
  return input.replace(/\\/g, '/');
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function insideWorkspace(root: string, input: string): string {
  const relativePath = input.replace(/\\/g, '/');
  if (!relativePath || path.isAbsolute(relativePath)) {
    throw new PathJailError(`产物路径非法：${input}`);
  }
  if (relativePath.split('/').includes('..')) {
    throw new PathJailError(`产物路径越界：${input}`);
  }
  const rootResolved = path.resolve(root);
  const destination = path.resolve(rootResolved, relativePath);
  const relative = path.relative(rootResolved, destination);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new PathJailError(`产物路径越界：${input}`);
  }
  return destination;
}

function parseArtifacts(input: unknown): ReturnedArtifact[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new ExecutorError('artifacts 必须是数组');
  return input.map((item, index) => {
    if (!item || typeof item !== 'object') {
      throw new ExecutorError(`第 ${index + 1} 个产物非法`);
    }
    const raw = item as Record<string, unknown>;
    if (typeof raw.path !== 'string' || !raw.path.trim()) {
      throw new ExecutorError(`第 ${index + 1} 个产物缺少 path`);
    }
    return {
      path: raw.path.trim(),
      url: typeof raw.url === 'string' ? raw.url : undefined,
      sha256: typeof raw.sha256 === 'string' ? raw.sha256 : undefined,
    };
  });
}

export class ToolExecutor {
  private readonly jobs = new Map<string, HttpJob>();

  async submit(request: SubmitRequest): Promise<ExecutorResult> {
    if (request.operation.executor.type === 'subprocess') {
      return this.runSubprocess(request);
    }
    if (request.operation.executor.type === 'http') {
      return this.startHttp(request);
    }
    throw new ExecutorError(`不支持的执行器类型：${String(request.operation.executor.type)}`);
  }

  async poll(jobId: string): Promise<PollResult> {
    const job = this.jobs.get(jobId);
    if (!job) throw new ExecutorError(`未知外部作业：${jobId}`);

    if (Date.now() >= job.deadline) {
      await this.deleteJob(job);
      this.jobs.delete(jobId);
      throw new TimeoutError(`外部作业超时：${jobId}`);
    }

    let response: Response;
    try {
      response = await fetch(`${job.origin}/jobs/${encodeURIComponent(jobId)}`, {
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error: any) {
      throw new ExecutorError(`轮询外部作业失败：${error?.message ?? error}`);
    }
    if (!response.ok) {
      throw new ExecutorError(`轮询外部作业失败：HTTP ${response.status}`);
    }
    const payload = (await response.json()) as Record<string, unknown>;
    if (payload.status === 'failed') {
      this.jobs.delete(jobId);
      throw new ExecutorError(
        typeof payload.error === 'string' ? payload.error : '外部作业失败',
      );
    }
    if (payload.status !== 'completed') return { status: 'running' };

    this.jobs.delete(jobId);
    return this.complete(job, payload);
  }

  async cancel(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) return;
    this.jobs.delete(jobId);
    await this.deleteJob(job);
  }

  /** Cancels by stored origin, for a job accepted before a restart. */
  async cancelAt(origin: string, jobId: string): Promise<void> {
    this.jobs.delete(jobId);
    await this.deleteJob({ origin, jobId } as HttpJob);
  }

  private async deleteJob(job: HttpJob): Promise<void> {
    try {
      await fetch(`${job.origin}/jobs/${encodeURIComponent(job.jobId)}`, {
        method: 'DELETE',
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      // Cancellation is best-effort; the platform already records the cancel.
    }
  }

  private timeoutMs(operation: PluginOperation): number {
    return (operation.executor.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
  }

  /** Only declared secrets are injected; a missing declaration is a hard error. */
  private resolveSecrets(
    operation: PluginOperation,
    provided: Record<string, string>,
  ): Record<string, string> {
    const resolved: Record<string, string> = {};
    for (const name of operation.secrets) {
      const value = provided[name];
      if (typeof value !== 'string' || !value) {
        throw new ExecutorError(`缺少插件密钥：${name}`);
      }
      resolved[name] = value;
    }
    return resolved;
  }

  private assertAllowed(manifest: PluginManifest, target: string): URL {
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      throw new ExecutorError(`外部地址非法：${target}`);
    }
    const allowed = manifest.permissions.network.map((host) => host.toLowerCase());
    if (!allowed.includes(url.hostname.toLowerCase())) {
      throw new ExecutorError(`目标 ${url.hostname} 不在插件网络白名单`);
    }
    return url;
  }

  private async runSubprocess(request: SubmitRequest): Promise<ExecutorResult> {
    const { operation, workspace, secrets = {}, env = {} } = request;
    const timeoutMs = this.timeoutMs(operation);
    const injected = this.resolveSecrets(operation, secrets);
    const command = operation.executor.command;
    if (!command) throw new ExecutorError('subprocess 插件缺少 command');

    const child = spawn(command, operation.executor.args ?? [], {
      cwd: workspace,
      env: { ...subprocessPlatformEnv(process.env), ...env, ...injected },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < OUTPUT_CAP) stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < OUTPUT_CAP) stderr += chunk.toString();
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify(request.input));

    type Outcome =
      | { kind: 'exit'; code: number | null; signal: NodeJS.Signals | null }
      | { kind: 'timeout' };
    let timer: NodeJS.Timeout | undefined;
    const closed = new Promise<Outcome>((resolve, reject) => {
      child.once('error', (error) =>
        reject(new ExecutorError(`子进程启动失败：${error.message}`)),
      );
      child.once('close', (code, signal) => resolve({ kind: 'exit', code, signal }));
    });
    const timedOut = new Promise<Outcome>((resolve) => {
      timer = setTimeout(() => {
        this.killTree(child);
        resolve({ kind: 'timeout' });
      }, timeoutMs);
    });

    let outcome: Outcome;
    try {
      outcome = await Promise.race([closed, timedOut]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    // The losing branch of the race must not surface as an unhandled rejection.
    closed.catch(() => {});

    if (outcome.kind === 'timeout') {
      // Wait for the killed process to release the workspace before reporting,
      // otherwise tests and archive/delete flows can race a live cwd handle.
      await Promise.race([
        closed.catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]);
      throw new TimeoutError(`子进程执行超时（${timeoutMs}ms）`);
    }
    if (outcome.code !== 0) {
      throw new ExecutorError(
        `子进程 exited ${outcome.code}${outcome.signal ? ` signal=${outcome.signal}` : ''}：${stderr.slice(0, 500)}`,
      );
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(stdout.trim()) as Record<string, unknown>;
    } catch {
      throw new ExecutorError(`子进程 stdout 不是单个 JSON：${stdout.slice(0, 200)}`);
    }

    const artifacts = await this.collectArtifacts(
      workspace,
      operation,
      parseArtifacts(payload.artifacts),
      null,
    );
    return { status: 'completed', result: payload.result ?? null, artifacts };  }

  /** The in-memory record of an accepted HTTP job, when this process has it. */
  state(jobId: string): HttpJob | undefined {
    const job = this.jobs.get(jobId);
    return job ? { ...job, secrets: { ...job.secrets } } : undefined;
  }

  /** Rebuilds an accepted job after a restart so polling can continue. */
  restore(job: HttpJob): void {
    if (!this.jobs.has(job.jobId)) this.jobs.set(job.jobId, { ...job, secrets: { ...job.secrets } });
  }

  private killTree(child: ChildProcess): void {
    if (!child.pid) return;
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.once('error', () => {
        try {
          child.kill('SIGKILL');
        } catch {}
      });
      return;
    }
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }

  private async startHttp(request: SubmitRequest): Promise<ExecutorResult> {
    const { manifest, operation, workspace, secrets = {} } = request;
    const endpoint = operation.executor.endpoint;
    if (!endpoint) throw new ExecutorError('http 插件缺少 endpoint');
    const url = this.assertAllowed(manifest, endpoint);
    const injected = this.resolveSecrets(operation, secrets);
    const timeoutMs = this.timeoutMs(operation);

    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const declaredHeaders = operation.executor.headers;
    if (declaredHeaders) {
      for (const [name, template] of Object.entries(declaredHeaders)) {
        headers[name] = template.replace(
          /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
          (_match, secretName: string) => {
            const value = injected[secretName];
            if (value === undefined) throw new ExecutorError(`缺少插件密钥：${secretName}`);
            return value;
          },
        );
      }
    } else if (injected.PLUGIN_TOKEN) {
      headers.authorization = `Bearer ${injected.PLUGIN_TOKEN}`;
    }

    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(request.input),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error: any) {
      if (error?.name === 'TimeoutError') {
        throw new TimeoutError(`HTTP 插件执行超时（${timeoutMs}ms）`);
      }
      throw new ExecutorError(`HTTP 插件请求失败：${error?.message ?? error}`);
    }

    if (response.status === 200) {
      const payload = (await response.json()) as Record<string, unknown>;
      return this.complete(
        { jobId: '', manifest, operation, workspace, origin: url.origin, deadline: 0, secrets: injected },
        payload,
      );
    }

    if (response.status === 202) {
      const payload = (await response.json()) as Record<string, unknown>;
      if (typeof payload.jobId !== 'string' || !payload.jobId) {
        throw new ExecutorError('202 响应缺少 jobId');
      }
      this.jobs.set(payload.jobId, {
        jobId: payload.jobId,
        manifest,
        operation,
        workspace,
        origin: url.origin,
        deadline: Date.now() + timeoutMs,
        secrets: injected,
      });
      return { status: 'accepted', jobId: payload.jobId };
    }

    const text = await response.text().catch(() => '');
    throw new ExecutorError(`插件的 HTTP 响应 ${response.status}：${text.slice(0, 200)}`);
  }

  private async complete(
    job: HttpJob,
    payload: Record<string, unknown>,
  ): Promise<Extract<ExecutorResult, { status: 'completed' }>> {
    const artifacts = await this.collectArtifacts(
      job.workspace,
      job.operation,
      parseArtifacts(payload.artifacts),
      { origin: job.origin, manifest: job.manifest },
    );
    return { status: 'completed', result: payload.result ?? null, artifacts };
  }

  private async collectArtifacts(
    workspace: string,
    operation: PluginOperation,
    returned: ReturnedArtifact[],
    http: { origin: string; manifest: PluginManifest } | null,
  ): Promise<ExecutorArtifact[]> {
    const collected: ExecutorArtifact[] = [];

    for (const artifact of returned) {
      const normalized = artifactPath(artifact.path);
      const destination = insideWorkspace(workspace, normalized);
      let data: Buffer;
      if (artifact.url) {
        if (!http) throw new ExecutorError(`subprocess 产物不能使用 url：${artifact.path}`);
        const target = this.assertAllowed(http.manifest, new URL(artifact.url, http.origin).href);
        let response: Response;
        try {
          response = await fetch(target, { signal: AbortSignal.timeout(10 * 60 * 1000) });
        } catch (error: any) {
          throw new ExecutorError(`产物下载失败：${error?.message ?? error}`);
        }
        if (!response.ok) {
          throw new ExecutorError(`产物下载失败：HTTP ${response.status}`);
        }
        data = Buffer.from(await response.arrayBuffer());
        const digest = sha256(data);
        if (artifact.sha256 && artifact.sha256 !== digest) {
          throw new ExecutorError(`产物 sha256 不一致：${artifact.path}`);
        }
        mkdirSync(path.dirname(destination), { recursive: true });
        writeFileSync(destination, data);
        collected.push({ path: normalized, sha256: digest, size: data.length });
      } else {
        try {
          data = readFileSync(destination);
        } catch {
          throw new ExecutorError(`产物不存在：${artifact.path}`);
        }
        const digest = sha256(data);
        if (artifact.sha256 && artifact.sha256 !== digest) {
          throw new ExecutorError(`产物 sha256 不一致：${artifact.path}`);
        }
        collected.push({ path: normalized, sha256: digest, size: data.length });
      }
    }

    const specs: OutputSpec[] = operation.artifacts.map((artifact) => ({
      name: artifact.name,
      glob: artifact.path,
      required: artifact.required,
    }));
    const missing = missingRequiredArtifacts(workspace, specs);
    if (missing.length) {
      throw new ExecutorError(
        `缺少必需产物：${missing.map((spec) => `${spec.name}（${spec.glob}）`).join('、')}`,
      );
    }
    return collected;
  }
}
