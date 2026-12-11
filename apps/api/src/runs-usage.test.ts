import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DATA_DIR } from './paths';
import { RunService } from './runs';

const run = {
  id: 'run-1',
  project_id: 'project-1',
  pipeline_version_id: 'version-1',
  status: 'running',
  version: 1,
  state: { status: 'running', round: 1, nodes: {} },
  pipeline: { nodes: [] },
  created_by: 'account-1',
  created_at: '2026-12-10T00:00:00.000Z',
};

function serviceWith(query: (sql: string, values?: unknown[]) => unknown) {
  const pool = { query: vi.fn(query) };
  const projects = { access: vi.fn(async () => ({})) };
  const audit = { record: vi.fn(async () => {}) };
  const service = new RunService(pool as any, projects as any, audit as any, undefined, undefined, undefined, {} as any);
  return { service, pool, projects };
}

const account = {
  id: 'account-1',
  username: 'admin',
  displayName: '系统管理员',
  isAdmin: true,
} as any;

const tempRoots: string[] = [];
function tempUnderData(): string {
  mkdirSync(DATA_DIR, { recursive: true });
  const dir = mkdtempSync(path.join(DATA_DIR, 'usage-test-'));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('RunService usage', () => {
  it('records one session summary, keeping the transcript path portable', async () => {
    const { service, pool } = serviceWith(() => ({ rows: [] }));

    await service.recordUsage({
      runId: 'run-1',
      nodeId: 'node-1',
      round: 2,
      attempt: 1,
      sessionId: 'session-1',
      provider: 'deepseek',
      model: 'deepseek/deepseek-flash',
      tokensUsed: 1540,
      contextSize: 128000,
      costUsd: 0.002,
      toolCalls: 2,
      durationMs: 1600,
      transcriptPath: 'sessions\\run-1\\node-1\\session-1\\control\\transcript.jsonl',
    });

    expect(pool.query).toHaveBeenCalledTimes(1);
    const [sql, values] = pool.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('insert into usage_records');
    expect(values).toEqual([
      'run-1',
      'node-1',
      2,
      1,
      'session-1',
      'deepseek',
      'deepseek/deepseek-flash',
      1540,
      128000,
      0.002,
      2,
      1600,
      'sessions/run-1/node-1/session-1/control/transcript.jsonl',
    ]);
  });

  it('returns per-run records and totals', async () => {
    const usageRow = {
      id: '1',
      run_id: 'run-1',
      node_id: 'node-1',
      round: 1,
      attempt: 1,
      session_id: 'session-1',
      provider: 'deepseek',
      model: 'deepseek/deepseek-flash',
      tokens_used: '1540',
      context_size: '128000',
      cost_usd: '0.002000',
      tool_calls: 2,
      duration_ms: 1600,
      transcript_path: 'sessions/run-1/node-1/session-1/control/transcript.jsonl',
      created_at: '2026-12-10T00:00:00.000Z',
    };
    const { service, projects } = serviceWith((sql) =>
      sql.includes('from runs where id') ? { rows: [run] } : { rows: [usageRow] },
    );

    const result = await service.usage(account, 'run-1');

    expect(projects.access).toHaveBeenCalledWith(account, 'project-1');
    expect(result).toMatchObject({
      runId: 'run-1',
      nodeId: null,
      totals: { sessions: 1, tokensUsed: 1540, costUsd: 0.002 },
      records: [
        expect.objectContaining({
          nodeId: 'node-1',
          sessionId: 'session-1',
          tokensUsed: 1540,
          contextSize: 128000,
          costUsd: 0.002,
        }),
      ],
    });
  });

  it('filters by node when a node id is given', async () => {
    const { service, pool } = serviceWith((sql) =>
      sql.includes('from runs where id') ? { rows: [run] } : { rows: [] },
    );

    await service.usage(account, 'run-1', 'node-1');

    const [sql, values] = pool.query.mock.calls[1] as [string, unknown[]];
    expect(sql).toContain('and node_id = $2');
    expect(values).toEqual(['run-1', 'node-1']);
  });
});

describe('RunService transcript', () => {
  it('reads the latest transcript stored under the data directory', async () => {
    const dir = tempUnderData();
    const file = path.join(dir, 'transcript.jsonl');
    writeFileSync(file, '{"type":"session.start"}\n', 'utf8');
    const relative = path.relative(DATA_DIR, file).split(path.sep).join('/');
    const { service } = serviceWith((sql) =>
      sql.includes('from runs where id')
        ? { rows: [run] }
        : { rows: [{ transcript_path: relative }] },
    );

    const result = await service.transcript(account, 'run-1', 'node-1');

    expect(result.path).toBe(relative);
    expect(result.content).toContain('session.start');
  });

  it('rejects a transcript path outside the data directory', async () => {
    const { service } = serviceWith((sql) =>
      sql.includes('from runs where id')
        ? { rows: [run] }
        : { rows: [{ transcript_path: '../secrets.txt' }] },
    );

    await expect(service.transcript(account, 'run-1', 'node-1')).rejects.toThrow(
      /路径非法/,
    );
  });

  it('reports a missing transcript', async () => {
    const { service } = serviceWith((sql) =>
      sql.includes('from runs where id') ? { rows: [run] } : { rows: [] },
    );

    await expect(service.transcript(account, 'run-1', 'node-1')).rejects.toThrow(
      /还没有会话 transcript/,
    );
  });
});
