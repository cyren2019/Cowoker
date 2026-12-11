import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ExecutorError, PathJailError, TimeoutError, ToolExecutor } from './executors';
import type { PluginManifest, PluginOperation } from './plugins';

const roots: string[] = [];
const servers: Server[] = [];

function tempDir(prefix = 'cowoker-exec-'): string {
  const root = mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

function workspaceWith(scripts: Record<string, string> = {}): string {
  const root = tempDir();
  for (const [name, content] of Object.entries(scripts)) {
    writeFileSync(path.join(root, name), content, 'utf8');
  }
  return root;
}

function manifest(permissions: string[] = ['127.0.0.1']): PluginManifest {
  return {
    id: 'test.plugin',
    version: '1.0.0',
    operations: [],
    permissions: { network: permissions, filesystem: ['node'] },
  };
}

function subprocessOperation(
  overrides: Partial<PluginOperation> & { args?: string[]; timeoutSeconds?: number } = {},
): PluginOperation {
  const { args, timeoutSeconds, ...rest } = overrides;
  return {
    id: 'run',
    executor: {
      type: 'subprocess',
      command: process.execPath,
      args: args ?? [],
      timeoutSeconds: timeoutSeconds ?? 5,
    },
    artifacts: [],
    secrets: [],
    ...rest,
  };
}

function httpOperation(endpoint: string, overrides: Partial<PluginOperation> = {}): PluginOperation {
  return {
    id: 'run',
    executor: { type: 'http', endpoint, timeoutSeconds: 5, pollIntervalMs: 10 },
    artifacts: [],
    secrets: [],
    ...overrides,
  };
}

async function listen(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ endpoint: string; server: Server; requests: string[] }> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    handler(request, response);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return { endpoint: `http://127.0.0.1:${address.port}`, server, requests };
}

afterEach(async () => {
  while (servers.length) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (roots.length) {
    rmSync(roots.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('ToolExecutor subprocess', () => {
  it('runs a program, injects declared secrets and collects artifacts', async () => {
    const workspace = workspaceWith({
      'ok.mjs': `
        import fs from 'node:fs';
        const input = JSON.parse(fs.readFileSync(0, 'utf8'));
        fs.mkdirSync('notes', { recursive: true });
        fs.writeFileSync('notes/plan.md', '# plan');
        process.stdout.write(JSON.stringify({
          result: { token: process.env.PLUGIN_TOKEN, echo: input.value },
          artifacts: [{ path: 'notes/plan.md' }],
        }));
      `,
    });
    const executor = new ToolExecutor();
    const result = await executor.submit({
      manifest: manifest(),
      operation: subprocessOperation({
        args: [path.join(workspace, 'ok.mjs')],
        secrets: ['PLUGIN_TOKEN'],
        artifacts: [{ name: 'plan', path: 'notes/*.md', required: true }],
      }),
      input: { value: 42 },
      workspace,
      secrets: { PLUGIN_TOKEN: 's3cret' },
    });

    expect(result.status).toBe('completed');
    if (result.status !== 'completed') return;
    expect(result.result).toEqual({ token: 's3cret', echo: 42 });
    expect(result.artifacts).toHaveLength(1);
    expect(result.artifacts[0].path).toBe('notes/plan.md');
    expect(readFileSync(path.join(workspace, 'notes/plan.md'), 'utf8')).toBe('# plan');
    expect(result.artifacts[0].sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('does not leak platform secrets but still injects declared plugin secrets', async () => {
    const planted = ['COWOKER_SECRET_KEY', 'DATABASE_URL', 'ADMIN_PASSWORD'];
    const saved = planted.map((name) => process.env[name]);
    planted.forEach((name, index) => {
      process.env[name] = `planted-${index}`;
    });
    try {
      const workspace = workspaceWith({
        'env.mjs': `
          const leaked = Object.keys(process.env).filter((name) =>
            name === 'COWOKER_SECRET_KEY' || name === 'DATABASE_URL' || name === 'ADMIN_PASSWORD'
          );
          process.stdout.write(JSON.stringify({
            result: {
              leaked,
              token: process.env.PLUGIN_TOKEN ?? null,
              path: Boolean(process.env.PATH || process.env.Path),
            },
            artifacts: [],
          }));
        `,
      });
      const executor = new ToolExecutor();
      const result = await executor.submit({
        manifest: manifest(),
        operation: subprocessOperation({
          args: [path.join(workspace, 'env.mjs')],
          secrets: ['PLUGIN_TOKEN'],
        }),
        input: {},
        workspace,
        secrets: { PLUGIN_TOKEN: 's3cret' },
      });

      expect(result.status).toBe('completed');
      if (result.status !== 'completed') return;
      expect(result.result).toEqual({ leaked: [], token: 's3cret', path: true });
    } finally {
      planted.forEach((name, index) => {
        if (saved[index] === undefined) delete process.env[name];
        else process.env[name] = saved[index];
      });
    }
  });

  it('normalizes artifact paths returned with backslashes to forward slashes', async () => {
    const workspace = workspaceWith({
      'win.mjs': `
        import fs from 'node:fs';
        fs.mkdirSync('results', { recursive: true });
        fs.writeFileSync('results/report.json', '{}');
        process.stdout.write(JSON.stringify({
          result: null,
          artifacts: [{ path: 'results\\\\report.json' }],
        }));
      `,
    });
    const executor = new ToolExecutor();
    const result = await executor.submit({
      manifest: manifest(),
      operation: subprocessOperation({ args: [path.join(workspace, 'win.mjs')] }),
      input: {},
      workspace,
    });

    expect(result.status).toBe('completed');
    if (result.status !== 'completed') return;
    expect(result.artifacts.map((artifact) => artifact.path)).toEqual([
      'results/report.json',
    ]);
  });

  it('fails when a required declared artifact is missing', async () => {
    const workspace = workspaceWith({
      'ok.mjs': `process.stdout.write(JSON.stringify({ result: null, artifacts: [] }));`,
    });
    const executor = new ToolExecutor();

    await expect(
      executor.submit({
        manifest: manifest(),
        operation: subprocessOperation({
          args: [path.join(workspace, 'ok.mjs')],
          artifacts: [{ name: 'plan', path: 'notes/*.md', required: true }],
        }),
        input: {},
        workspace,
      }),
    ).rejects.toThrow(/必需产物/);
  });

  it('rejects artifact paths that escape the workspace', async () => {
    const workspace = workspaceWith({
      'escape.mjs': `process.stdout.write(JSON.stringify({ artifacts: [{ path: '../escape.txt' }] }));`,
    });
    const executor = new ToolExecutor();

    await expect(
      executor.submit({
        manifest: manifest(),
        operation: subprocessOperation({ args: [path.join(workspace, 'escape.mjs')] }),
        input: {},
        workspace,
      }),
    ).rejects.toBeInstanceOf(PathJailError);
    expect(existsSync(path.join(path.dirname(workspace), 'escape.txt'))).toBe(false);
  });

  it('kills the process tree on timeout', async () => {
    const workspace = workspaceWith({
      'slow.mjs': `setInterval(() => {}, 1000);`,
    });
    const executor = new ToolExecutor();

    await expect(
      executor.submit({
        manifest: manifest(),
        operation: subprocessOperation({
          args: [path.join(workspace, 'slow.mjs')],
          timeoutSeconds: 0.3,
        }),
        input: {},
        workspace,
      }),
    ).rejects.toBeInstanceOf(TimeoutError);
  });

  it('reports a non-zero exit with stderr', async () => {
    const workspace = workspaceWith({
      'fail.mjs': `console.error('boom'); process.exit(2);`,
    });
    const executor = new ToolExecutor();

    await expect(
      executor.submit({
        manifest: manifest(),
        operation: subprocessOperation({ args: [path.join(workspace, 'fail.mjs')] }),
        input: {},
        workspace,
      }),
    ).rejects.toThrow(/exited 2[\s\S]*boom/);
  });
});

describe('ToolExecutor http', () => {
  it('completes synchronously and downloads artifacts', async () => {
    const { endpoint } = await listen((request, response) => {
      if (request.url === '/run') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            result: { ok: true },
            artifacts: [{ path: 'out/result.json', url: '/artifact/result.json' }],
          }),
        );
        return;
      }
      if (request.url === '/artifact/result.json') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"value":1}');
        return;
      }
      response.writeHead(404).end();
    });
    const workspace = workspaceWith();
    const executor = new ToolExecutor();

    const result = await executor.submit({
      manifest: manifest(),
      operation: httpOperation(`${endpoint}/run`, {
        artifacts: [{ name: 'result', path: 'out/*.json', required: true }],
      }),
      input: { case: 'A' },
      workspace,
    });

    expect(result.status).toBe('completed');
    if (result.status !== 'completed') return;
    expect(result.result).toEqual({ ok: true });
    expect(readFileSync(path.join(workspace, 'out/result.json'), 'utf8')).toBe('{"value":1}');
  });

  it('accepts a job, polls until completion and downloads the artifact', async () => {
    let polls = 0;
    const { endpoint } = await listen((request, response) => {
      if (request.method === 'POST' && request.url === '/run') {
        response.writeHead(202, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ jobId: 'job-1' }));
        return;
      }
      if (request.method === 'GET' && request.url === '/jobs/job-1') {
        polls += 1;
        response.writeHead(200, { 'content-type': 'application/json' });
        if (polls < 3) {
          response.end(JSON.stringify({ status: 'running' }));
        } else {
          response.end(
            JSON.stringify({
              status: 'completed',
              result: { done: true },
              artifacts: [{ path: 'out.txt', url: '/artifact/out.txt' }],
            }),
          );
        }
        return;
      }
      if (request.url === '/artifact/out.txt') {
        response.writeHead(200);
        response.end('done');
        return;
      }
      response.writeHead(404).end();
    });
    const workspace = workspaceWith();
    const executor = new ToolExecutor();

    const accepted = await executor.submit({
      manifest: manifest(),
      operation: httpOperation(`${endpoint}/run`, {
        artifacts: [{ name: 'out', path: 'out.txt', required: true }],
      }),
      input: {},
      workspace,
    });
    expect(accepted.status).toBe('accepted');
    if (accepted.status !== 'accepted') return;

    let polled = await executor.poll(accepted.jobId);
    const deadline = Date.now() + 3000;
    while (polled.status === 'running' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      polled = await executor.poll(accepted.jobId);
    }

    expect(polled.status).toBe('completed');
    expect(polls).toBeGreaterThanOrEqual(3);
    expect(readFileSync(path.join(workspace, 'out.txt'), 'utf8')).toBe('done');
  });

  it('times out an async job and cancels it', async () => {
    const { endpoint, requests } = await listen((request, response) => {
      if (request.method === 'POST' && request.url === '/run') {
        response.writeHead(202, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ jobId: 'job-slow' }));
        return;
      }
      if (request.method === 'GET' && request.url === '/jobs/job-slow') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ status: 'running' }));
        return;
      }
      if (request.method === 'DELETE' && request.url === '/jobs/job-slow') {
        response.writeHead(204).end();
        return;
      }
      response.writeHead(404).end();
    });
    const workspace = workspaceWith();
    const executor = new ToolExecutor();

    const accepted = await executor.submit({
      manifest: manifest(),
      operation: httpOperation(`${endpoint}/run`, {
        executor: { type: 'http', endpoint: `${endpoint}/run`, timeoutSeconds: 0.25, pollIntervalMs: 10 },
      }),
      input: {},
      workspace,
    });
    expect(accepted.status).toBe('accepted');
    if (accepted.status !== 'accepted') return;

    const deadline = Date.now() + 3000;
    let outcome: unknown = null;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      try {
        const polled = await executor.poll(accepted.jobId);
        if (polled.status === 'completed') break;
      } catch (error) {
        outcome = error;
        break;
      }
    }

    expect(outcome).toBeInstanceOf(TimeoutError);
    expect(requests).toContain('DELETE /jobs/job-slow');
  });

  it('refuses an endpoint outside the plugin network allowlist', async () => {
    const { endpoint, requests } = await listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ result: null, artifacts: [] }));
    });
    const executor = new ToolExecutor();
    const workspace = workspaceWith();

    await expect(
      executor.submit({
        manifest: manifest(['other.example']),
        operation: httpOperation(`${endpoint}/run`),
        input: {},
        workspace,
      }),
    ).rejects.toThrow(/白名单/);
    expect(requests).toHaveLength(0);
  });

  it('rejects a downloaded artifact whose hash does not match', async () => {
    const { endpoint } = await listen((request, response) => {
      if (request.url === '/run') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            artifacts: [{ path: 'out.txt', url: '/artifact/out.txt', sha256: '0'.repeat(64) }],
          }),
        );
        return;
      }
      if (request.url === '/artifact/out.txt') {
        response.writeHead(200);
        response.end('real-content');
        return;
      }
      response.writeHead(404).end();
    });
    const executor = new ToolExecutor();
    const workspace = workspaceWith();

    await expect(
      executor.submit({
        manifest: manifest(),
        operation: httpOperation(`${endpoint}/run`),
        input: {},
        workspace,
      }),
    ).rejects.toThrow(/sha256/);
    expect(existsSync(path.join(workspace, 'out.txt'))).toBe(false);
  });

  it('cancels an accepted job', async () => {
    const { endpoint, requests } = await listen((request, response) => {
      if (request.method === 'POST' && request.url === '/run') {
        response.writeHead(202, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ jobId: 'job-cancel' }));
        return;
      }
      if (request.method === 'DELETE' && request.url === '/jobs/job-cancel') {
        response.writeHead(204).end();
        return;
      }
      response.writeHead(404).end();
    });
    const executor = new ToolExecutor();
    const workspace = workspaceWith();

    const accepted = await executor.submit({
      manifest: manifest(),
      operation: httpOperation(`${endpoint}/run`),
      input: {},
      workspace,
    });
    expect(accepted.status).toBe('accepted');
    if (accepted.status !== 'accepted') return;

    await executor.cancel(accepted.jobId);
    expect(requests).toContain('DELETE /jobs/job-cancel');
  });
});
