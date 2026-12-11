import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PathJailError,
  TimeoutError,
  runOperation,
  sha256,
} from './executors.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const operations = Object.fromEntries(manifest.operations.map((operation) => [operation.id, operation]));
const runnerPath = path.join(root, 'runner.mjs');

const SECRET = 'spike-secret-token';
const PORT = 19090;
const reportBody = JSON.stringify({ ok: true, message: 'from-http' });
const reportHash = sha256(Buffer.from(reportBody));

let fastPolls = 0;
let slowDeleted = false;
let authOk = false;

const server = http.createServer((request, response) => {
  const url = new URL(request.url, `http://127.0.0.1:${PORT}`);

  if (request.method === 'POST' && url.pathname === '/run') {
    if (request.headers.authorization !== `Bearer ${SECRET}`) {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    authOk = true;
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const input = JSON.parse(body || '{}');
      const jobId = input.slow ? 'slow' : input.escape ? 'escape' : 'fast';
      response.writeHead(202, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jobId }));
    });
    return;
  }

  if (request.method === 'DELETE' && url.pathname === '/jobs/slow') {
    slowDeleted = true;
    response.writeHead(204);
    response.end();
    return;
  }

  if (request.method === 'GET' && url.pathname.startsWith('/jobs/')) {
    const jobId = url.pathname.slice('/jobs/'.length);
    response.writeHead(200, { 'content-type': 'application/json' });

    if (jobId === 'slow') {
      response.end(JSON.stringify({ status: 'running' }));
      return;
    }

    if (jobId === 'fast') {
      fastPolls += 1;
      if (fastPolls === 1) {
        response.end(JSON.stringify({ status: 'running' }));
        return;
      }
      response.end(JSON.stringify({
        status: 'completed',
        result: { ok: true },
        artifacts: [{
          path: 'results/report.json',
          url: `http://127.0.0.1:${PORT}/artifacts/report.json`,
          sha256: reportHash,
          size: Buffer.byteLength(reportBody),
        }],
      }));
      return;
    }

    if (jobId === 'escape') {
      response.end(JSON.stringify({
        status: 'completed',
        result: { ok: true },
        artifacts: [{
          path: '../escape.txt',
          url: `http://127.0.0.1:${PORT}/artifacts/report.json`,
          sha256: reportHash,
        }],
      }));
      return;
    }

    response.end(JSON.stringify({ status: 'failed', error: 'unknown job' }));
    return;
  }

  if (request.method === 'GET' && url.pathname === '/artifacts/report.json') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(reportBody);
    return;
  }

  response.writeHead(404);
  response.end();
});

function freshWorkspace(name) {
  const workspace = path.join(root, 'workspace', name);
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.copyFileSync(runnerPath, path.join(workspace, 'runner.mjs'));
  return workspace;
}

const results = [];

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, pass: false, error: error.message });
    console.log(`FAIL ${name}: ${error.message}`);
  }
}

async function main() {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, '127.0.0.1', resolve);
  });
  console.log(`[server] http://127.0.0.1:${PORT}`);

  try {
    await test('subprocess:success', async () => {
      const workspace = freshWorkspace('subprocess-success');
      const output = await runOperation({
        operation: operations.subprocess,
        input: { message: 'hello' },
        workspace,
        secrets: { PLUGIN_TOKEN: SECRET },
        timeoutMs: 3000,
      });

      assert.equal(output.status, 'completed');
      assert.equal(output.result.ok, true);
      assert.equal(output.result.tokenSet, true);

      const file = path.join(workspace, 'results', 'summary.json');
      const summary = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(summary.tokenSet, true);
      assert.equal(output.artifacts.length, 1);
      assert.equal(output.artifacts[0].sha256, sha256(fs.readFileSync(file)));
    });

    await test('subprocess:timeout', async () => {
      const workspace = freshWorkspace('subprocess-timeout');
      const started = Date.now();
      await assert.rejects(
        () => runOperation({
          operation: operations.subprocess,
          input: { sleepMs: 5000 },
          workspace,
          secrets: { PLUGIN_TOKEN: SECRET },
          timeoutMs: 800,
        }),
        (error) => error instanceof TimeoutError,
      );
      assert.ok(Date.now() - started < 3000);
    });

    await test('subprocess:path-jail', async () => {
      const workspace = freshWorkspace('subprocess-escape');
      await assert.rejects(
        () => runOperation({
          operation: operations.subprocess,
          input: { escape: true },
          workspace,
          secrets: { PLUGIN_TOKEN: SECRET },
          timeoutMs: 3000,
        }),
        (error) => error instanceof PathJailError,
      );
      assert.equal(fs.existsSync(path.join(root, 'workspace', 'escape.txt')), false);
    });

    await test('http:success', async () => {
      const workspace = freshWorkspace('http-success');
      const output = await runOperation({
        operation: operations.http,
        input: { message: 'hello' },
        workspace,
        secrets: { PLUGIN_TOKEN: SECRET },
        timeoutMs: 3000,
      });

      assert.equal(output.status, 'completed');
      assert.equal(output.result.ok, true);
      assert.equal(authOk, true);

      const file = path.join(workspace, 'results', 'report.json');
      assert.equal(fs.readFileSync(file, 'utf8'), reportBody);
      assert.equal(output.artifacts.length, 1);
      assert.equal(output.artifacts[0].sha256, reportHash);
    });

    await test('http:timeout', async () => {
      const workspace = freshWorkspace('http-timeout');
      await assert.rejects(
        () => runOperation({
          operation: operations.http,
          input: { slow: true },
          workspace,
          secrets: { PLUGIN_TOKEN: SECRET },
          timeoutMs: 800,
        }),
        (error) => error instanceof TimeoutError,
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(slowDeleted, true);
    });

    await test('http:path-jail', async () => {
      const workspace = freshWorkspace('http-escape');
      await assert.rejects(
        () => runOperation({
          operation: operations.http,
          input: { escape: true },
          workspace,
          secrets: { PLUGIN_TOKEN: SECRET },
          timeoutMs: 3000,
        }),
        (error) => error instanceof PathJailError,
      );
      assert.equal(fs.existsSync(path.join(root, 'workspace', 'escape.txt')), false);
    });
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }

  const pass = results.every((result) => result.pass);
  console.log(`\n[summary] ${JSON.stringify({ pass, results }, null, 2)}`);
  process.exitCode = pass ? 0 : 1;
}

main().catch((error) => {
  console.error('[spike] failed:', error);
  process.exitCode = 1;
});
