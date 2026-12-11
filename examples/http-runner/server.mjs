#!/usr/bin/env node
/**
 * 外部 HTTP runner 示例 —— 实现 Cowoker 工具插件 manifest 的 HTTP 执行器契约。
 *
 * 平台契约（见 docs/product/v1-spec.md §5.8、§10.2 与 apps/api/src/executors.ts）：
 *   POST   {endpoint}              → 200 {result, artifacts} 或 202 {jobId}
 *   GET    /jobs/{jobId}           → {status:"running"} 或 {status:"completed", ...}
 *   DELETE /jobs/{jobId}           → 取消作业
 *   GET    {artifact.url}          → 产物字节（平台校验 sha256 后落盘）
 *
 * 零外部依赖，只用 Node 内置模块。
 */
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

export const DEFAULT_PORT = 19090;
export const DEFAULT_ASYNC_DELAY_MS = 1000;
export const DEFAULT_JOB_TIMEOUT_MS = 120_000;
export const DEFAULT_JOB_TTL_MS = 10 * 60_000;
export const MAX_DELAY_MS = 60_000;
export const ARTIFACT_PATH = 'results/report.json';

export class RunnerConfigError extends Error {}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function sendJson(response, status, body, extraHeaders = {}) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  response.end(JSON.stringify(body));
}

function authorizationToken(request, url) {
  const header = request.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    return header.slice('Bearer '.length).trim();
  }
  // 平台下载产物时不会带 Authorization（见 executors.ts collectArtifacts），
  // 因此示例产物 URL 携带签名查询参数；生产应换成短时效签名 URL。
  return url.searchParams.get('token') ?? '';
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(new Error('请求体过大（上限 1 MiB）'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

/** 示例作业的输出只由输入决定，便于断言与复现。 */
function generateReport(input, jobId) {
  return {
    ok: true,
    label: input.label,
    mode: input.mode,
    delayMs: input.delayMs,
    jobId,
    runner: 'cowoker-http-runner-example/1.0.0',
  };
}

function parseInput(raw, defaultAsyncDelayMs) {
  if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('输入必须是 JSON 对象');
  }
  const input = {
    label: raw.label ?? '示例作业',
    mode: raw.mode ?? 'sync',
    delayMs: raw.delayMs ?? defaultAsyncDelayMs,
    fail: raw.fail ?? false,
  };
  if (typeof input.label !== 'string' || input.label.length < 1 || input.label.length > 128) {
    throw new Error('label 必须是 1–128 个字符的字符串');
  }
  if (input.mode !== 'sync' && input.mode !== 'async') {
    throw new Error('mode 只能是 sync 或 async');
  }
  if (!Number.isInteger(input.delayMs) || input.delayMs < 0 || input.delayMs > MAX_DELAY_MS) {
    throw new Error(`delayMs 必须是 0–${MAX_DELAY_MS} 的整数`);
  }
  if (typeof input.fail !== 'boolean') {
    throw new Error('fail 必须是布尔值');
  }
  return input;
}

/**
 * 创建一个 runner 服务器。测试通过 `listen()` 使用临时端口；CLI 使用
 * HTTP_RUNNER_PORT。`token` 是 manifest 声明的 PLUGIN_TOKEN。
 */
export function createRunnerServer(options = {}) {
  const token = options.token ?? process.env.PLUGIN_TOKEN ?? process.env.HTTP_RUNNER_TOKEN;
  if (typeof token !== 'string' || !token) {
    throw new RunnerConfigError(
      '缺少 runner token：请设置 PLUGIN_TOKEN（或 HTTP_RUNNER_TOKEN）环境变量',
    );
  }
  const log = options.log ?? ((message) => console.log(message));
  const jobTimeoutMs = options.jobTimeoutMs
    ?? Number(process.env.HTTP_RUNNER_JOB_TIMEOUT_MS ?? DEFAULT_JOB_TIMEOUT_MS);
  if (!Number.isFinite(jobTimeoutMs) || jobTimeoutMs <= 0) {
    throw new RunnerConfigError('HTTP_RUNNER_JOB_TIMEOUT_MS 必须是正数');
  }
  const defaultAsyncDelayMs = options.asyncDelayMs
    ?? Number(process.env.HTTP_RUNNER_ASYNC_DELAY_MS ?? DEFAULT_ASYNC_DELAY_MS);
  if (!Number.isFinite(defaultAsyncDelayMs) || defaultAsyncDelayMs < 0) {
    throw new RunnerConfigError('HTTP_RUNNER_ASYNC_DELAY_MS 必须是非负数');
  }
  const jobTtlMs = options.jobTtlMs ?? DEFAULT_JOB_TTL_MS;

  /** @type {Map<string, any>} */
  const jobs = new Map();

  function store(job) {
    jobs.set(job.jobId, job);
    const timer = setTimeout(() => {
      if (jobs.get(job.jobId) === job) jobs.delete(job.jobId);
    }, jobTtlMs);
    timer.unref?.();
    return job;
  }

  function artifactPayload(job) {
    return {
      path: ARTIFACT_PATH,
      url: `/artifacts/${encodeURIComponent(job.jobId)}/report.json?token=${encodeURIComponent(token)}`,
      sha256: job.artifactSha256,
      size: job.artifactBytes.length,
    };
  }

  function completeJob(job) {
    if (job.status !== 'running' && job.status !== 'queued') return;
    const result = generateReport(job.input, job.jobId);
    job.artifactBytes = Buffer.from(JSON.stringify(result, null, 2));
    job.artifactSha256 = sha256(job.artifactBytes);
    job.status = 'completed';
    job.result = result;
    log(`[runner] job ${job.jobId} completed`);
  }

  function failJob(job, error) {
    if (job.status !== 'running' && job.status !== 'queued') return;
    if (job.timer) clearTimeout(job.timer);
    job.status = 'failed';
    job.error = error;
    log(`[runner] job ${job.jobId} failed: ${error}`);
  }

  function startJob(input, mode) {
    const jobId = mode === 'sync' ? `sync-${randomUUID()}` : `job-${randomUUID()}`;
    const job = {
      jobId,
      input,
      status: 'queued',
      createdAt: Date.now(),
      deadline: Date.now() + jobTimeoutMs,
    };
    if (mode === 'sync') {
      completeJob(job);
      return { job, asynchronous: false };
    }
    job.status = 'running';
    job.timer = setTimeout(() => {
      if (job.status !== 'running') return;
      if (input.fail) failJob(job, '模拟作业失败：输入 fail=true');
      else completeJob(job);
    }, input.delayMs);
    job.timer.unref?.();
    return { job, asynchronous: true };
  }

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const route = `${request.method} ${url.pathname}`;

    // 健康检查：方便 Windows 上确认 runner 已启动。
    if (request.method === 'GET' && url.pathname === '/health') {
      sendJson(response, 200, { ok: true, jobs: jobs.size });
      log('[runner] GET /health 200');
      return;
    }

    if (request.method === 'POST' && url.pathname === '/operations/report') {
      void (async () => {
        if (authorizationToken(request, url) !== token) {
          sendJson(response, 401, { error: '未授权：缺少或错误的 Bearer token' });
          log(`[runner] ${route} 401 未授权`);
          return;
        }
        let input;
        try {
          input = parseInput(JSON.parse((await readBody(request)) || '{}'), defaultAsyncDelayMs);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          sendJson(response, 400, { error: `请求无效：${message}` });
          log(`[runner] ${route} 400 ${message}`);
          return;
        }
        if (input.fail && input.mode === 'sync') {
          sendJson(response, 500, { error: '模拟作业失败：输入 fail=true' });
          log(`[runner] ${route} 500 模拟失败`);
          return;
        }
        const { job, asynchronous } = startJob(input, input.mode);
        store(job);
        if (asynchronous) {
          sendJson(response, 202, { jobId: job.jobId });
          log(`[runner] ${route} 202 job=${job.jobId}`);
          return;
        }
        sendJson(response, 200, {
          result: job.result,
          artifacts: [artifactPayload(job)],
        });
        log(`[runner] ${route} 200 job=${job.jobId}`);
      })().catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        if (!response.headersSent) sendJson(response, 500, { error: message });
        log(`[runner] ${route} 500 ${message}`);
      });
      return;
    }

    if (request.method === 'GET' && url.pathname.startsWith('/jobs/')) {
      const jobId = decodeURIComponent(url.pathname.slice('/jobs/'.length));
      const job = jobs.get(jobId);
      if (!job) {
        sendJson(response, 404, { error: `未知作业：${jobId}` });
        log(`[runner] ${route} 404`);
        return;
      }
      if (job.status === 'running' && Date.now() >= job.deadline) {
        if (job.timer) clearTimeout(job.timer);
        failJob(job, `作业超时（超过 ${jobTimeoutMs}ms）`);
      }
      if (job.status === 'completed') {
        sendJson(response, 200, {
          status: 'completed',
          result: job.result,
          artifacts: [artifactPayload(job)],
        });
      } else if (job.status === 'failed' || job.status === 'cancelled') {
        sendJson(response, 200, { status: 'failed', error: job.error });
      } else {
        sendJson(response, 200, { status: 'running', jobId });
      }
      log(`[runner] ${route} 200 ${job.status === 'cancelled' ? 'failed（已取消）' : job.status}`);
      return;
    }

    if (request.method === 'DELETE' && url.pathname.startsWith('/jobs/')) {
      const jobId = decodeURIComponent(url.pathname.slice('/jobs/'.length));
      const job = jobs.get(jobId);
      if (!job) {
        sendJson(response, 404, { error: `未知作业：${jobId}` });
        log(`[runner] ${route} 404`);
        return;
      }
      if (job.timer) clearTimeout(job.timer);
      if (job.status === 'running' || job.status === 'queued') {
        job.status = 'cancelled';
        job.error = '作业已取消';
        log(`[runner] ${route} 204 已取消 job=${jobId}`);
      } else {
        log(`[runner] ${route} 204 幂等 job=${jobId}（${job.status}）`);
      }
      response.writeHead(204, { 'cache-control': 'no-store' });
      response.end();
      return;
    }

    if (request.method === 'GET' && url.pathname.startsWith('/artifacts/')) {
      const match = /^\/artifacts\/([^/]+)\/report\.json(\.sha256)?$/.exec(url.pathname);
      if (authorizationToken(request, url) !== token) {
        sendJson(response, 401, { error: '未授权：产物 URL 缺少或带有错误 token' });
        log(`[runner] ${route} 401 未授权`);
        return;
      }
      const jobId = match ? decodeURIComponent(match[1]) : '';
      const job = jobs.get(jobId);
      if (!match || !job || !job.artifactBytes) {
        sendJson(response, 404, { error: '产物不存在或已过期' });
        log(`[runner] ${route} 404`);
        return;
      }
      if (match[2]) {
        response.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'content-length': Buffer.byteLength(`${job.artifactSha256}\n`),
          'x-artifact-sha256': job.artifactSha256,
          'cache-control': 'no-store',
        });
        response.end(`${job.artifactSha256}\n`);
        log(`[runner] ${route} 200 sidecar sha256=${job.artifactSha256}`);
        return;
      }
      response.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': job.artifactBytes.length,
        'x-artifact-sha256': job.artifactSha256,
        'x-artifact-path': ARTIFACT_PATH,
        'cache-control': 'no-store',
      });
      response.end(job.artifactBytes);
      log(`[runner] ${route} 200 sha256=${job.artifactSha256}`);
      return;
    }

    sendJson(response, 404, { error: `未知路由：${route}` });
    log(`[runner] ${route} 404`);
  });

  return {
    server,
    jobs,
    async listen(port = 0, host = '127.0.0.1') {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('无法获取 runner 端口');
      return { port: address.port, url: `http://${host}:${address.port}` };
    },
    async close() {
      for (const job of jobs.values()) if (job.timer) clearTimeout(job.timer);
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function main() {
  const port = Number(process.env.HTTP_RUNNER_PORT ?? process.env.RUNNER_PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('HTTP_RUNNER_PORT 必须是 0–65535 的整数');
    process.exit(1);
  }
  let runner;
  try {
    runner = createRunnerServer();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  const { url } = await runner.listen(port);
  console.log(`[runner] 已启动：${url}`);
  console.log(`[runner] 提交：POST ${url}/operations/report`);
  console.log(`[runner] 轮询：GET  ${url}/jobs/<jobId>`);
  console.log(`[runner] 取消：DELETE ${url}/jobs/<jobId>`);
  console.log('[runner] 按 Ctrl+C 退出');
  const shutdown = () => {
    console.log('[runner] 正在关闭…');
    runner.close().then(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('[runner] 启动失败：', error);
    process.exit(1);
  });
}