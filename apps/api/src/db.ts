import { Global, Inject, Injectable, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { Pool } from 'pg';

export const PG_POOL = 'PG_POOL';
const scryptAsync = promisify(scrypt);

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algorithm, salt, hash] = stored.split('$');
  if (algorithm !== 'scrypt' || !salt || !hash) return false;
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  const expected = Buffer.from(hash, 'hex');
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

const SCHEMA_SQL = `
create table if not exists accounts (
  id text primary key,
  username text not null unique,
  display_name text not null,
  password_hash text not null,
  is_admin boolean not null default false,
  status text not null default 'active',
  created_at timestamptz not null default now()
);

create table if not exists sessions (
  token_hash text primary key,
  account_id text not null references accounts(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table if not exists projects (
  id text primary key,
  name text not null,
  description text not null default '',
  owner_id text not null references accounts(id),
  status text not null default 'active',
  draft_graph jsonb not null default '{"nodes":[]}'::jsonb,
  created_at timestamptz not null default now()
);

-- #20: archived projects are retained for 30 days before hard deletion.
alter table projects
  add column if not exists archived_at timestamptz;

create table if not exists project_members (
  project_id text not null references projects(id) on delete cascade,
  account_id text not null references accounts(id) on delete cascade,
  role text not null default 'member',
  primary key (project_id, account_id)
);

create table if not exists role_cards (
  id text primary key,
  name text not null,
  current_version integer not null default 1,
  retired boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists role_card_versions (
  id text primary key,
  card_id text not null references role_cards(id) on delete cascade,
  version integer not null,
  goal text not null default '',
  process text not null default '',
  inputs text not null default '',
  outputs text not null default '',
  artifact_specs jsonb not null default '[]'::jsonb,
  agent_profile jsonb,
  created_at timestamptz not null default now(),
  unique (card_id, version)
);

-- #7: output declarations were added after the first M1 schema.
alter table role_card_versions
  add column if not exists artifact_specs jsonb not null default '[]'::jsonb;

create table if not exists role_grants (
  project_id text not null references projects(id) on delete cascade,
  account_id text not null references accounts(id) on delete cascade,
  card_id text not null references role_cards(id) on delete cascade,
  granted_by text not null references accounts(id),
  primary key (project_id, account_id, card_id)
);

create table if not exists pipeline_versions (
  id text primary key,
  project_id text not null references projects(id) on delete cascade,
  version integer not null,
  graph jsonb not null,
  created_by text not null references accounts(id),
  created_at timestamptz not null default now(),
  unique (project_id, version)
);

create table if not exists project_nodes (
  project_id text not null references projects(id) on delete cascade,
  node_id text not null,
  type text not null,
  name text not null,
  dir text not null,
  primary key (project_id, node_id)
);

-- #19: a node removed from the draft is archived, or deferred while an active
-- run still references its snapshot.
create table if not exists pending_node_archives (
  project_id text not null references projects(id) on delete cascade,
  node_id text not null,
  type text not null default '',
  name text not null default '',
  requested_by text references accounts(id),
  reason text not null default '',
  requested_at timestamptz not null default now(),
  primary key (project_id, node_id)
);

create table if not exists archived_nodes (
  project_id text not null references projects(id) on delete cascade,
  node_id text not null,
  type text not null default '',
  name text not null default '',
  dir text not null,
  archived_by text references accounts(id),
  archived_at timestamptz not null default now(),
  primary key (project_id, node_id)
);

create table if not exists project_credentials (
  project_id text not null references projects(id) on delete cascade,
  provider text not null,
  ciphertext text not null,
  key_version integer not null default 1,
  format text not null default 'api_key',
  updated_by text not null references accounts(id),
  updated_at timestamptz not null default now(),
  primary key (project_id, provider)
);

create table if not exists runs (
  id text primary key,
  project_id text not null references projects(id) on delete cascade,
  pipeline_version_id text not null references pipeline_versions(id),
  status text not null,
  version bigint not null default 0,
  state jsonb not null,
  pipeline jsonb not null,
  created_by text not null references accounts(id),
  created_at timestamptz not null default now()
);

create unique index if not exists runs_one_active_per_project
  on runs(project_id)
  where status in ('running', 'paused', 'awaiting_decision');

create table if not exists run_events (
  run_id text not null references runs(id) on delete cascade,
  event_id text not null,
  seq bigserial primary key,
  payload jsonb not null,
  created_at timestamptz not null default now(),
  unique (run_id, event_id)
);

create index if not exists run_events_run_seq on run_events(run_id, seq);

-- #13: accepted external tool jobs. Durable so polling resumes after a restart.
create table if not exists external_jobs (
  job_id text primary key,
  run_id text not null references runs(id) on delete cascade,
  node_id text not null,
  origin text not null,
  deadline timestamptz not null,
  plugin_id text not null,
  plugin_version text not null,
  operation_id text not null,
  status text not null default 'submitted',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists external_jobs_run_node
  on external_jobs(run_id, node_id, status);

create table if not exists usage_records (
  id bigserial primary key,
  run_id text not null references runs(id) on delete cascade,
  node_id text not null,
  round integer not null default 1,
  attempt integer not null default 1,
  session_id text,
  provider text,
  model text,
  tokens_used bigint,
  context_size bigint,
  cost_usd numeric(14,6),
  tool_calls integer,
  duration_ms integer,
  transcript_path text,
  created_at timestamptz not null default now()
);

create index if not exists usage_records_run_node
  on usage_records(run_id, node_id, created_at);

-- #16: one row per returned round. "package" is the return package (from/to,
-- finished round, per-node artifact manifests and target memory).
create table if not exists run_rounds (
  run_id text not null references runs(id) on delete cascade,
  round integer not null,
  finished_round integer not null,
  from_node text not null,
  to_node text not null,
  reason text not null default '',
  package jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  primary key (run_id, round)
);

create index if not exists run_rounds_run on run_rounds(run_id, round);

create table if not exists audit_records (
  id bigserial primary key,
  actor_id text,
  actor_label text not null default 'system',
  action text not null,
  target text not null,
  detail jsonb,
  created_at timestamptz not null default now()
);
`;

const SEED_ROLES_SQL = `
insert into role_cards (id, name, current_version) values
  ('role-dev', '研发工程师', 1),
  ('role-test', '测试工程师', 1),
  ('role-pm', '项目经理', 1),
  ('role-sim', '仿真工程师', 1)
on conflict (id) do nothing;

insert into role_card_versions (id, card_id, version, goal, process, inputs, outputs, agent_profile) values
  ('role-dev-v1', 'role-dev', 1,
    '形成可审阅、可复现的研发成果',
    '合理引用输入版本并发布可交接的成果。',
    '需求说明、研发基线',
    '代码或设计成果、验证说明',
    '{"harness":"pi","model":"deepseek/deepseek-flash","prompt":"根据任务输入完成实现，记录假设、产物与验证结果。"}'::jsonb),
  ('role-test-v1', 'role-test', 1,
    '独立验证交付物与验收条件',
    '核对版本，执行测试并记录未通过的场景。',
    '工况清单、验收标准',
    '测试报告、失败记录',
    null),
  ('role-pm-v1', 'role-pm', 1,
    '明确交付并处理项目阻塞',
    '组织评审，跟踪交付和延期。',
    '交付物、风险和决策',
    '评审结论、待处理事项',
    null),
  ('role-sim-v1', 'role-sim', 1,
    '按确认的模型、参数与工况完成计算',
    '核对输入版本，在外部系统提交算例，登记作业编号并交付结果。',
    '风机模型、控制器参数、工况清单',
    '仿真结果、异常清单',
    null)
on conflict (id) do nothing;

-- #3: the seeded developer card must use pi's provider/model format so the
-- real harness can resolve a project credential. Only migrate the old default.
update role_card_versions
   set agent_profile = '{"harness":"pi","model":"deepseek/deepseek-flash","prompt":"根据任务输入完成实现，记录假设、产物与验证结果。"}'::jsonb
 where id = 'role-dev-v1'
   and (agent_profile is null or agent_profile->>'model' = 'deepseek-v4-flash');
`;

async function seedAdmin(pool: Pool): Promise<void> {
  const password = process.env.ADMIN_PASSWORD;
  if (!password || password.length < 8) {
    throw new Error(
      'ADMIN_PASSWORD 未设置或少于 8 位。Cowoker 不再提供默认管理员密码，请在环境变量或 infra/.env 中设置。',
    );
  }
  const hash = await hashPassword(password);
  const { rows } = await pool.query<{ id: string }>(
    'select id from accounts where username = $1',
    ['admin'],
  );
  if (rows[0]) {
    await pool.query(
      "update accounts set password_hash = $2, is_admin = true, status = 'active' where id = $1",
      [rows[0].id, hash],
    );
    console.log('[db] admin password synced from ADMIN_PASSWORD');
    return;
  }
  await pool.query(
    'insert into accounts (id, username, display_name, password_hash, is_admin) values ($1,$2,$3,$4,true)',
    [randomUUID(), 'admin', '系统管理员', hash],
  );
  console.log('[db] seeded admin account (username: admin)');
}

export async function migrate(pool: Pool): Promise<void> {
  await pool.query(SCHEMA_SQL);
  await pool.query(SEED_ROLES_SQL);
  await seedAdmin(pool);
}

@Injectable()
export class DatabaseLifecycle implements OnModuleInit, OnModuleDestroy {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async onModuleInit(): Promise<void> {
    await migrate(this.pool);
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}

@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      useFactory: () => {
        const pool = new Pool({
          connectionString:
            process.env.DATABASE_URL ?? 'postgres://cowoker:cowoker@127.0.0.1:5433/cowoker',
        });
        pool.on('error', (error) => {
          console.error('[db] idle client error:', error.message);
        });
        return pool;
      },
    },
    DatabaseLifecycle,
  ],
  exports: [PG_POOL],
})
export class DatabaseModule {}
