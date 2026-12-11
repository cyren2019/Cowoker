import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class ExecutorError extends Error {}
export class PathJailError extends Error {}
export class TimeoutError extends Error {}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function assertInside(workspace, relativePath) {
  if (!relativePath || path.isAbsolute(relativePath)) {
    throw new PathJailError(`absolute or empty path: ${relativePath}`);
  }
  const root = path.resolve(workspace);
  const destination = path.resolve(root, relativePath);
  const relative = path.relative(root, destination);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new PathJailError(`outside workspace: ${relativePath}`);
  }
  return destination;
}

async function collectArtifacts(workspace, declared, returned) {
  const collected = [];

  for (const artifact of returned) {
    const destination = assertInside(workspace, artifact.path);
    let data;
    if (artifact.url) {
      const response = await fetch(artifact.url);
      if (!response.ok) throw new ExecutorError(`artifact download failed: HTTP ${response.status}`);
      data = Buffer.from(await response.arrayBuffer());
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, data);
    } else {
      data = fs.readFileSync(destination);
    }

    const digest = sha256(data);
    if (artifact.sha256 && artifact.sha256 !== digest) {
      throw new ExecutorError(`sha256 mismatch for ${artifact.path}`);
    }
    collected.push({ path: artifact.path, sha256: digest, size: data.length });
  }

  for (const requirement of declared || []) {
    if (!requirement.required) continue;
    const hit = collected.find((artifact) => artifact.path === requirement.path);
    if (!hit) throw new ExecutorError(`required artifact missing: ${requirement.path}`);
  }

  return collected;
}

export async function runSubprocess({ operation, input, workspace, secrets, timeoutMs }) {
  const executor = operation.executor;
  const child = spawn(executor.command, executor.args || [], {
    cwd: workspace,
    env: { ...process.env, ...secrets },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stdout = '';
  let stderr = '';
  const cap = 1024 * 1024;
  child.stdout.on('data', (chunk) => { if (stdout.length < cap) stdout += chunk; });
  child.stderr.on('data', (chunk) => { if (stderr.length < cap) stderr += chunk; });
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify(input));

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      child.kill();
      reject(new TimeoutError(`subprocess timeout after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });

  let exit;
  try {
    exit = await Promise.race([closed, timeout]);
  } finally {
    clearTimeout(timer);
  }

  if (exit.code !== 0) {
    throw new ExecutorError(`subprocess exited ${exit.code}${exit.signal ? ` signal=${exit.signal}` : ''}: ${stderr.slice(0, 500)}`);
  }

  let payload;
  try {
    payload = JSON.parse(stdout.trim());
  } catch {
    throw new ExecutorError(`invalid stdout JSON: ${stdout.slice(0, 200)}`);
  }

  const artifacts = await collectArtifacts(workspace, operation.artifacts, payload.artifacts || []);
  return { status: 'completed', result: payload.result ?? null, artifacts };
}

export async function runHttp({ operation, input, workspace, secrets, timeoutMs }) {
  const executor = operation.executor;
  const origin = new URL(executor.endpoint).origin;
  const headers = { 'content-type': 'application/json' };
  if ((operation.secrets || []).includes('PLUGIN_TOKEN')) {
    headers.authorization = `Bearer ${secrets.PLUGIN_TOKEN}`;
  }

  const started = Date.now();
  const response = await fetch(executor.endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(timeoutMs),
  });

  let payload;
  if (response.status === 200) {
    payload = await response.json();
  } else if (response.status === 202) {
    const { jobId } = await response.json();
    if (!jobId) throw new ExecutorError('202 accepted without jobId');

    const deadline = started + timeoutMs;
    let completed = null;
    while (Date.now() < deadline) {
      const wait = Math.min(executor.pollIntervalMs || 200, Math.max(0, deadline - Date.now()));
      await sleep(wait);
      if (Date.now() >= deadline) break;

      const poll = await fetch(`${origin}/jobs/${jobId}`, {
        signal: AbortSignal.timeout(1000),
      });
      const job = await poll.json();
      if (job.status === 'completed') {
        completed = job;
        break;
      }
      if (job.status === 'failed') {
        throw new ExecutorError(job.error || 'job failed');
      }
    }

    if (!completed) {
      await fetch(`${origin}/jobs/${jobId}`, { method: 'DELETE' }).catch(() => {});
      throw new TimeoutError(`http job timeout after ${timeoutMs}ms`);
    }
    payload = completed;
  } else {
    const text = await response.text();
    throw new ExecutorError(`unexpected HTTP ${response.status}: ${text.slice(0, 200)}`);
  }

  const artifacts = await collectArtifacts(workspace, operation.artifacts, payload.artifacts || []);
  return { status: 'completed', result: payload.result ?? null, artifacts };
}

export async function runOperation({ operation, input, workspace, secrets = {}, timeoutMs }) {
  const manifestTimeout = (operation.executor.timeoutSeconds || 30) * 1000;
  const effectiveTimeout = Math.min(timeoutMs ?? manifestTimeout, manifestTimeout);

  if (operation.executor.type === 'subprocess') {
    return runSubprocess({ operation, input, workspace, secrets, timeoutMs: effectiveTimeout });
  }
  if (operation.executor.type === 'http') {
    return runHttp({ operation, input, workspace, secrets, timeoutMs: effectiveTimeout });
  }
  throw new ExecutorError(`unknown executor type: ${operation.executor.type}`);
}
