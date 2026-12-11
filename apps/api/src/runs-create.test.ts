import { ConflictException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { Graph } from './projects';
import { RunService } from './runs';

const account = {
  id: 'account-1',
  username: 'owner',
  displayName: '项目负责人',
  isAdmin: false,
} as any;

const graphA: Graph = {
  nodes: [{ id: 'A', type: 'agent', deps: [], branches: [] }],
};

/** A graph whose tool node binds an operation; installed-ness is the test's concern. */
const toolGraph: Graph = {
  nodes: [
    {
      id: 'T',
      type: 'tool',
      deps: [],
      pluginId: 'test.tools',
      operationId: 'run',
    } as any,
  ],
};

const graphB: Graph = {
  nodes: [
    { id: 'A', type: 'agent', deps: [], branches: [] },
    { id: 'B', type: 'agent', deps: ['A'], branches: [] },
  ],
};

interface VersionRow {
  id: string;
  project_id: string;
  version: number;
  graph: unknown;
  created_by: string;
}

interface RunRow {
  id: string;
  project_id: string;
  pipeline_version_id: string;
  status: string;
  version: number;
  state: any;
  pipeline: unknown;
  created_by: string;
  created_at: string;
}

interface Db {
  draftGraph: Graph;
  versions: VersionRow[];
  runs: RunRow[];
}

const ACTIVE = new Set(['running', 'paused', 'awaiting_decision']);

function sqlError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/**
 * In-memory Postgres stand-in for run creation. Writes stay staged until commit
 * (so concurrent transactions cannot see each other's uncommitted rows), and
 * the two unique constraints guard runs and pipeline versions at commit time.
 */
function makeService(db: Db, plugins?: { registry?: any }) {
  const transactions: Array<{ versions: VersionRow[]; runs: RunRow[] }> = [];
  const connect = async () => {
    const staged = { versions: [] as VersionRow[], runs: [] as RunRow[] };
    transactions.push(staged);
    const versions = () => [...db.versions, ...staged.versions];
    const runs = () => [...db.runs, ...staged.runs];

    const client = {
      query: async (sql: string, values?: unknown[]) => {
        if (sql === 'begin') return { rows: [], rowCount: 0 };

        if (sql === 'rollback') {
          staged.versions.length = 0;
          staged.runs.length = 0;
          return { rows: [], rowCount: 0 };
        }

        if (sql === 'commit') {
          for (const version of staged.versions) {
            if (
              db.versions.some(
                (row) =>
                  row.project_id === version.project_id && row.version === version.version,
              )
            ) {
              throw sqlError('23505', 'duplicate pipeline version');
            }
          }
          for (const run of staged.runs) {
            if (
              db.runs.some(
                (row) => row.project_id === run.project_id && ACTIVE.has(row.status),
              )
            ) {
              throw sqlError('23505', 'duplicate active run');
            }
          }
          db.versions.push(...staged.versions);
          db.runs.push(...staged.runs);
          staged.versions.length = 0;
          staged.runs.length = 0;
          return { rows: [], rowCount: 0 };
        }

        if (sql.includes('insert into pipeline_versions')) {
          const [id, projectId, version, graph, createdBy] = values as [
            string,
            string,
            number,
            string,
            string,
          ];
          if (
            versions().some(
              (row) => row.project_id === projectId && row.version === Number(version),
            )
          ) {
            throw sqlError('23505', 'duplicate pipeline version');
          }
          staged.versions.push({
            id,
            project_id: projectId,
            version: Number(version),
            graph: JSON.parse(graph),
            created_by: createdBy,
          });
          return { rows: [], rowCount: 1 };
        }

        if (sql.includes('insert into runs')) {
          const [id, projectId, versionId, status, state, pipeline, createdBy] = values as [
            string,
            string,
            string,
            string,
            string,
            string,
            string,
          ];
          if (runs().some((row) => row.project_id === projectId && ACTIVE.has(row.status))) {
            throw sqlError('23505', 'duplicate active run');
          }
          staged.runs.push({
            id,
            project_id: projectId,
            pipeline_version_id: versionId,
            status,
            version: 0,
            state: JSON.parse(state),
            pipeline: JSON.parse(pipeline),
            created_by: createdBy,
            created_at: '2026-12-10T00:00:00.000Z',
          });
          return { rows: [], rowCount: 1 };
        }

        if (sql.includes('from runs where project_id') && sql.includes('status in')) {
          const projectId = values?.[0];
          const rows = runs().filter(
            (row) => row.project_id === projectId && ACTIVE.has(row.status),
          );
          return { rows, rowCount: rows.length };
        }

        if (sql.includes('select id, version, graph from pipeline_versions')) {
          const projectId = values?.[0];
          const rows = versions()
            .filter((row) => row.project_id === projectId)
            .sort((a, b) => b.version - a.version)
            .slice(0, 1);
          return { rows, rowCount: rows.length };
        }

        if (sql.includes('select coalesce(max(version), 0) + 1')) {
          const projectId = values?.[0];
          const highest = versions()
            .filter((row) => row.project_id === projectId)
            .reduce((max, row) => Math.max(max, row.version), 0);
          return { rows: [{ version: highest + 1 }], rowCount: 1 };
        }

        return { rows: [], rowCount: 0 };
      },
      release: () => {},
    };
    return client;
  };

  const pool = {
    connect: vi.fn(connect),
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql.includes('from runs where id')) {
        const row = db.runs.find((candidate) => candidate.id === values?.[0]);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    }),
  };

  const projects = {
    access: vi.fn(async () => ({ draft_graph: structuredClone(db.draftGraph) })),
  };
  const audit = { record: vi.fn(async () => {}) };

  const service = new RunService(
    pool as any,
    projects as any,
    audit as any,
    undefined,
    undefined,
    undefined,
    plugins as any,
  );
  return { service, audit, pool, transactions };
}

function blankDb(graph: Graph = graphA): Db {
  return { draftGraph: structuredClone(graph), versions: [], runs: [] };
}

function finish(db: Db, runId: string): void {
  const run = db.runs.find((row) => row.id === runId)!;
  run.status = 'completed';
  run.state.status = 'completed';
}

/** Run once, complete it, then fire two creates at the same time. */
async function createThenRace(db: Db) {
  const { service } = makeService(db);
  const first = await service.create(account, 'p1');
  finish(db, first.id);
  const results = await Promise.allSettled([
    service.create(account, 'p1'),
    service.create(account, 'p1'),
  ]);
  return { first, results };
}

describe('RunService.create pipeline versions', () => {
  it('reuses the current version when a later run uses the same graph', async () => {
    const db = blankDb();
    const { service } = makeService(db);

    const first = await service.create(account, 'p1');
    finish(db, first.id);
    const second = await service.create(account, 'p1');

    expect(db.versions).toHaveLength(1);
    expect(second.pipelineVersionId).toBe(first.pipelineVersionId);
  });

  it('creates a new version when the graph changed, leaving old runs on the old version', async () => {
    const db = blankDb();
    const { service } = makeService(db);

    const first = await service.create(account, 'p1');
    finish(db, first.id);

    db.draftGraph = structuredClone(graphB);
    const second = await service.create(account, 'p1');

    expect(db.versions).toHaveLength(2);
    expect(second.pipelineVersionId).not.toBe(first.pipelineVersionId);
    expect(db.runs.find((row) => row.id === first.id)!.pipeline_version_id).toBe(
      first.pipelineVersionId,
    );
    expect(db.versions.map((row) => row.version).sort()).toEqual([1, 2]);
  });

  it('treats a graph with re-serialized keys as unchanged', async () => {
    const db = blankDb();
    const { service } = makeService(db);

    const first = await service.create(account, 'p1');
    finish(db, first.id);

    db.draftGraph = {
      nodes: [{ branches: [], type: 'agent', id: 'A', deps: [] }],
    };
    const second = await service.create(account, 'p1');

    expect(db.versions).toHaveLength(1);
    expect(second.pipelineVersionId).toBe(first.pipelineVersionId);
  });

  it('does not leave an orphan version when concurrent creates fail', async () => {
    const db = blankDb();
    const first = makeService(db);
    const second = makeService(db);

    const results = await Promise.allSettled([
      first.service.create(account, 'p1'),
      second.service.create(account, 'p1'),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ConflictException);

    expect(db.runs).toHaveLength(1);
    expect(db.versions).toHaveLength(1);
    for (const transaction of [...first.transactions, ...second.transactions]) {
      expect(transaction.versions).toHaveLength(0);
      expect(transaction.runs).toHaveLength(0);
    }
  });

  it('keeps a single version when concurrent creates reuse an unchanged graph', async () => {
    const db = blankDb();
    const { results } = await createThenRace(db);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(db.runs).toHaveLength(2);
    expect(db.versions).toHaveLength(1);
  });

  it('rolls the new version back when the run insert fails', async () => {
    // The changed-graph create stages its version, then its run insert fails.
    // Rollback must clear the staged version so no orphan reaches the database.
    const db = blankDb();
    const { service, pool, transactions } = makeService(db);
    const connect = pool.connect.getMockImplementation()!;
    let stagedVersionsBeforeFailure = 0;

    pool.connect.mockImplementationOnce(async () => {
      const client = await connect();
      const query = client.query;
      client.query = (async (sql: string, values?: unknown[]) => {
        if (sql.includes('insert into runs')) {
          stagedVersionsBeforeFailure = transactions[0].versions.length;
          throw sqlError('23505', 'duplicate active run');
        }
        return query(sql, values);
      }) as typeof client.query;
      return client;
    });

    await expect(service.create(account, 'p1')).rejects.toBeInstanceOf(ConflictException);

    expect(stagedVersionsBeforeFailure).toBe(1);
    expect(transactions[0].versions).toHaveLength(0);
    expect(db.versions).toHaveLength(0);
    expect(db.runs).toHaveLength(0);
  });
});

describe('RunService.create tool preflight', () => {
  it('rejects a run whose tool node binds an operation that is not installed', async () => {
    const db = blankDb(toolGraph);
    const { service } = makeService(db, {
      registry: {
        operation: () => {
          throw new Error('未找到插件：test.tools');
        },
      },
    });

    await expect(service.create(account, 'p1')).rejects.toThrow(/插件不可用/);
    expect(db.runs).toHaveLength(0);
  });

  it('rejects a run whose tool node input does not match the operation schema', async () => {
    const db = blankDb(toolGraph);
    const { service } = makeService(db, {
      registry: {
        operation: () => ({ operation: { inputSchema: { type: 'object', required: ['case'] } } }),
      },
    });

    await expect(service.create(account, 'p1')).rejects.toThrow(/\$\.case 缺少必填字段/);
    expect(db.runs).toHaveLength(0);
  });

  it('accepts a run whose tool node binds an installed operation', async () => {
    const db = blankDb(toolGraph);
    const { service } = makeService(db, { registry: { operation: () => ({}) } });

    const run = await service.create(account, 'p1');

    expect(run.status).toBe('running');
    expect(run.state.nodes.T.status).toBe('ready');
  });
});
