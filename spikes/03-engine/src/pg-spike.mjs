import assert from 'node:assert/strict';
import pg from 'pg';
import { applyEvent, createRun } from './engine.mjs';

const { Pool } = pg;
const connectionString = process.env.DATABASE_URL
  || 'postgres://postgres:spike@127.0.0.1:15432/cowoker';
const pool = new Pool({ connectionString });
pool.on('error', (error) => {
  console.error('[pool] idle client error:', error.message);
});

const pipeline = {
  nodes: [
    { id: 'A', type: 'agent', deps: [] },
    { id: 'B', type: 'agent', deps: [] },
  ],
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// appliedEvents 的顺序取决于提交顺序；事件日志重放按 seq。比较状态时排序。
const normalize = (state) => ({
  ...state,
  appliedEvents: [...state.appliedEvents].sort(),
});

async function resetSchema() {
  await pool.query(`
    drop table if exists run_events;
    drop table if exists runs;
    create table runs (
      id text primary key,
      project_id text not null,
      status text not null,
      version bigint not null default 0,
      state jsonb not null,
      pipeline jsonb not null,
      created_at timestamptz not null default now()
    );
    create unique index runs_one_active_per_project
      on runs(project_id)
      where status in ('running', 'paused', 'awaiting_decision');
    create table run_events (
      run_id text not null references runs(id) on delete cascade,
      event_id text not null,
      seq bigserial primary key,
      payload jsonb not null,
      created_at timestamptz not null default now(),
      unique (run_id, event_id)
    );
  `);
}

async function insertRun(runId, projectId, state, pipelineDef = pipeline) {
  await pool.query(
    'insert into runs(id, project_id, status, state, pipeline) values($1,$2,$3,$4,$5)',
    [runId, projectId, state.status, JSON.stringify(state), JSON.stringify(pipelineDef)],
  );
}

async function loadRun(client, runId) {
  const { rows } = await client.query('select state, version, pipeline from runs where id=$1', [runId]);
  assert.equal(rows.length, 1, `run ${runId} missing`);
  return rows[0];
}

async function applyWithRetry(clientPool, runId, event, attempts = 6) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const client = await clientPool.connect();
    try {
      const run = await loadRun(client, runId);
      if (run.state.appliedEvents.includes(event.id)) {
        return { applied: false, version: Number(run.version) };
      }

      const next = applyEvent(run.state, event);
      await client.query('begin');
      const inserted = await client.query(
        'insert into run_events(run_id, event_id, payload) values($1,$2,$3) on conflict do nothing returning seq',
        [runId, event.id, JSON.stringify(event)],
      );
      if (inserted.rowCount === 0) {
        await client.query('rollback');
        continue;
      }

      const updated = await client.query(
        'update runs set state=$1, status=$2, version=version+1 where id=$3 and version=$4',
        [JSON.stringify(next), next.status, runId, Number(run.version)],
      );
      if (updated.rowCount === 0) {
        await client.query('rollback');
        continue;
      }

      await client.query('commit');
      return { applied: true, version: Number(run.version) + 1 };
    } catch (error) {
      try { await client.query('rollback'); } catch {}
      throw error;
    } finally {
      client.release();
    }
  }
  throw new Error(`too many retries for ${event.id}`);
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
  await resetSchema();

  await test('one active run per project (partial unique index)', async () => {
    await pool.query('delete from run_events; delete from runs');
    await pool.query(
      'insert into runs(id,project_id,status,state,pipeline) values($1,$2,$3,$4,$5)',
      ['a1', 'p1', 'running', '{}', '{}'],
    );
    await assert.rejects(
      () => pool.query(
        'insert into runs(id,project_id,status,state,pipeline) values($1,$2,$3,$4,$5)',
        ['a2', 'p1', 'running', '{}', '{}'],
      ),
      (error) => error.code === '23505',
    );
    await pool.query('update runs set status=$1 where id=$2', ['cancelled', 'a1']);
    await pool.query(
      'insert into runs(id,project_id,status,state,pipeline) values($1,$2,$3,$4,$5)',
      ['a2', 'p1', 'running', '{}', '{}'],
    );
    const { rows } = await pool.query(
      'select count(*)::int as n from runs where project_id=$1 and status=$2',
      ['p1', 'running'],
    );
    assert.equal(rows[0].n, 1);
  });

  await test('optimistic concurrency: two events, one retry, no lost update', async () => {
    await pool.query('delete from run_events; delete from runs');
    const initial = createRun({ runId: 'r1', projectId: 'p1', pipeline });
    await insertRun('r1', 'p1', initial);

    await Promise.all([
      applyWithRetry(pool, 'r1', { id: 'e1', type: 'node.start', nodeId: 'A' }),
      applyWithRetry(pool, 'r1', { id: 'e2', type: 'node.start', nodeId: 'B' }),
    ]);

    const { rows } = await pool.query('select state, version from runs where id=$1', ['r1']);
    assert.equal(Number(rows[0].version), 2);
    assert.equal(rows[0].state.nodes.A.status, 'running');
    assert.equal(rows[0].state.nodes.B.status, 'running');
    const events = await pool.query('select count(*)::int as n from run_events where run_id=$1', ['r1']);
    assert.equal(events.rows[0].n, 2);
  });

  await test('idempotent event: duplicate event is rejected and state applies once', async () => {
    const first = await applyWithRetry(pool, 'r1', { id: 'e1', type: 'node.start', nodeId: 'A' });
    const second = await applyWithRetry(pool, 'r1', { id: 'e1', type: 'node.start', nodeId: 'A' });
    assert.equal(second.applied, false);

    await assert.rejects(
      () => pool.query(
        'insert into run_events(run_id,event_id,payload) values($1,$2,$3)',
        ['r1', 'e1', JSON.stringify({ id: 'e1', type: 'node.start', nodeId: 'A' })],
      ),
      (error) => error.code === '23505',
    );

    const events = await pool.query(
      'select count(*)::int as n from run_events where run_id=$1 and event_id=$2',
      ['r1', 'e1'],
    );
    assert.equal(events.rows[0].n, 1);
    // first is expected to be false here because e1 was committed by the concurrency test;
    // the assertion above is the real idempotency check.
    assert.equal(first.applied, false);
  });

  await test('replay: event log rebuilds the stored state', async () => {
    const run = await pool.query('select state, pipeline from runs where id=$1', ['r1']);
    const events = await pool.query(
      'select payload from run_events where run_id=$1 order by seq',
      ['r1'],
    );
    let replayed = createRun({ runId: 'r1', projectId: 'p1', pipeline: run.rows[0].pipeline });
    for (const row of events.rows) replayed = applyEvent(replayed, row.payload);
    assert.deepEqual(normalize(replayed), normalize(run.rows[0].state));
  });

  await test('crash: killed transaction rolls back, retry applies once', async () => {
    const initial = createRun({ runId: 'r2', projectId: 'p2', pipeline });
    await insertRun('r2', 'p2', initial);
    const next = applyEvent(initial, { id: 'crash', type: 'node.start', nodeId: 'A' });

    const c1 = await pool.connect();
    try {
      await c1.query('begin');
      await c1.query(
        'insert into run_events(run_id,event_id,payload) values($1,$2,$3)',
        ['r2', 'crash', JSON.stringify({ id: 'crash', type: 'node.start', nodeId: 'A' })],
      );
      await c1.query(
        'update runs set state=$1, status=$2, version=version+1 where id=$3',
        [JSON.stringify(next), next.status, 'r2'],
      );
      const pid = (await c1.query('select pg_backend_pid() as pid')).rows[0].pid;
      const c2 = await pool.connect();
      await c2.query('select pg_terminate_backend($1)', [pid]);
      c2.release();
      try { await c1.query('commit'); } catch { /* expected: backend was terminated */ }
    } finally {
      try { c1.release(); } catch {}
    }

    await sleep(150);
    const run = await pool.query('select state, version from runs where id=$1', ['r2']);
    assert.equal(Number(run.rows[0].version), 0);
    assert.equal(run.rows[0].state.nodes.A.status, 'ready');
    const events = await pool.query('select count(*)::int as n from run_events where run_id=$1', ['r2']);
    assert.equal(events.rows[0].n, 0);

    const retried = await applyWithRetry(pool, 'r2', { id: 'crash', type: 'node.start', nodeId: 'A' });
    assert.equal(retried.applied, true);
    const after = await pool.query('select state, version from runs where id=$1', ['r2']);
    assert.equal(Number(after.rows[0].version), 1);
    assert.equal(after.rows[0].state.nodes.A.status, 'running');
  });

  const pass = results.every((result) => result.pass);
  console.log(`\n[summary] ${JSON.stringify({ pass, results }, null, 2)}`);
  await pool.end();
  process.exitCode = pass ? 0 : 1;
}

main().catch(async (error) => {
  console.error('[pg-spike] failed:', error);
  try { await pool.end(); } catch {}
  process.exitCode = 1;
});
