import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { TimeoutError, ToolExecutor } from './executors';
import { PluginRegistry, type PluginOperation } from './plugins';
// @ts-expect-error 示例 runner 是纯 JS，类型检查不含测试文件。
import { createRunnerServer } from '../../../examples/http-runner/server.mjs';

/**
 * 平台侧契约测试：用真实的 ToolExecutor 驱动 examples/http-runner，
 * manifest 也取自示例文件，证明示例不是“只对自己测试通过”。
 */

const EXAMPLE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../examples/http-runner/plugins',
);
const TOKEN = 'platform-contract-token';
const runners: Array<Awaited<ReturnType<typeof startRunner>>> = [];
const workspaces: string[] = [];

async function startRunner() {
  const runner = createRunnerServer({ token: TOKEN, log: () => {} });
  const address = await runner.listen();
  runners.push(runner);
  return { runner, ...address };
}

function exampleOperation(baseUrl: string, overrides: Partial<PluginOperation> = {}): {
  manifest: ReturnType<PluginRegistry['get']>;
  operation: PluginOperation;
} {
  const registry = PluginRegistry.load(EXAMPLE_DIR);
  const { manifest, operation } = registry.operation('example.http-runner', 'report', '1.0.0');
  const { executor: executorOverride, ...rest } = overrides;
  return {
    manifest,
    operation: {
      ...operation,
      ...rest,
      executor: {
        ...operation.executor,
        endpoint: `${baseUrl}/operations/report`,
        timeoutSeconds: 5,
        pollIntervalMs: 20,
        ...executorOverride,
      },
    },
  };
}

function workspace(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cowoker-example-runner-'));
  workspaces.push(root);
  return root;
}

async function waitForCompletion(
  executor: ToolExecutor,
  jobId: string,
  timeoutMs = 5000,
): Promise<Awaited<ReturnType<ToolExecutor['poll']>>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 30));
    const result = await executor.poll(jobId);
    if (result.status === 'completed') return result;
  }
  throw new Error('作业未在预期时间内完成');
}

afterEach(async () => {
  while (runners.length) {
    await runners.pop()!.close();
  }
  while (workspaces.length) {
    rmSync(workspaces.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('示例 HTTP runner 与平台执行器契约', () => {
  it('示例 manifest 可被平台加载，且只放行 runner 主机', () => {
    const registry = PluginRegistry.load(EXAMPLE_DIR);
    const { manifest, operation } = registry.operation('example.http-runner', 'report', '1.0.0');
    expect(manifest.permissions.network).toEqual(['127.0.0.1']);
    expect(operation.executor.type).toBe('http');
    expect(operation.executor.timeoutSeconds).toBe(30);
    expect(operation.artifacts).toEqual([
      { name: 'report', path: 'results/report.json', required: true },
    ]);
    expect(operation.secrets).toEqual(['PLUGIN_TOKEN']);
  });

  it('同步完成：平台校验 SHA-256 后落盘', async () => {
    const { url } = await startRunner();
    const { manifest, operation } = exampleOperation(url);
    const root = workspace();
    const executor = new ToolExecutor();

    const result = await executor.submit({
      manifest,
      operation,
      input: { label: '平台同步', mode: 'sync' },
      workspace: root,
      secrets: { PLUGIN_TOKEN: TOKEN },
    });

    expect(result.status).toBe('completed');
    if (result.status !== 'completed') return;
    expect(result.result).toMatchObject({ ok: true, label: '平台同步', mode: 'sync' });
    expect(result.artifacts).toHaveLength(1);
    expect(result.artifacts[0].path).toBe('results/report.json');
    expect(result.artifacts[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    const saved = readFileSync(path.join(root, 'results/report.json'), 'utf8');
    expect(JSON.parse(saved)).toEqual(result.result);
  });

  it('202 + 轮询完成：平台下载产物并落盘', async () => {
    const { url } = await startRunner();
    const { manifest, operation } = exampleOperation(url);
    const root = workspace();
    const executor = new ToolExecutor();

    const accepted = await executor.submit({
      manifest,
      operation,
      input: { label: '平台异步', mode: 'async', delayMs: 100 },
      workspace: root,
      secrets: { PLUGIN_TOKEN: TOKEN },
    });
    expect(accepted.status).toBe('accepted');
    if (accepted.status !== 'accepted') return;

    const result = await waitForCompletion(executor, accepted.jobId);
    expect(result.status).toBe('completed');
    if (result.status !== 'completed') return;
    expect(result.result).toMatchObject({ ok: true, label: '平台异步', jobId: accepted.jobId });
    const saved = JSON.parse(readFileSync(path.join(root, 'results/report.json'), 'utf8'));
    expect(saved.jobId).toBe(accepted.jobId);
  });

  it('平台超时后取消 runner 作业', async () => {
    const { url, runner } = await startRunner();
    const { manifest, operation } = exampleOperation(url, {
      executor: {
        type: 'http',
        endpoint: `${url}/operations/report`,
        timeoutSeconds: 0.2,
        pollIntervalMs: 20,
      },
    });
    const root = workspace();
    const executor = new ToolExecutor();

    const accepted = await executor.submit({
      manifest,
      operation,
      input: { label: '平台超时', mode: 'async', delayMs: 5000 },
      workspace: root,
      secrets: { PLUGIN_TOKEN: TOKEN },
    });
    expect(accepted.status).toBe('accepted');
    if (accepted.status !== 'accepted') return;

    let error: unknown;
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      try {
        const result = await executor.poll(accepted.jobId);
        if (result.status === 'completed') break;
      } catch (failure) {
        error = failure;
        break;
      }
    }
    expect(error).toBeInstanceOf(TimeoutError);

    // 平台发过 DELETE：示例 runner 的作业应已取消。
    const job = (await (await fetch(`${url}/jobs/${accepted.jobId}`)).json()) as {
      status: string;
      error?: string;
    };
    expect(job.status).toBe('failed');
    expect(job.error).toMatch(/取消/);
    expect(runner.jobs.size).toBeGreaterThan(0);
  });
});