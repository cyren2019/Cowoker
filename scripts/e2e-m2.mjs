#!/usr/bin/env node
/**
 * M2 出口验收（v1 验收脚本 §11 第 4–8 步 + 外部作业跨重启收敛）。
 *
 * 本脚本自带编排：
 *   1. 在临时目录准备 DATA_DIR 与 PLUGINS_DIR（复制示例 HTTP runner manifest）；
 *   2. 以 NODE_ENV=development、AGENT_RUNTIME=fake 启动 API，并启动示例 runner；
 *   3. 用 SQL 预置两个成员账号与角色授予（账号管理 UI 在 M3），用 API 预置
 *      四张角色卡（使用数据库种子）与项目凭据 http_runner；
 *   4. 跑流水线：准备（agent）→ 仿真（人工）→ 汇总（agent）→ 评审（人工），
 *      另并行核对工况（人工）与外部工具节点；
 *   5. 在工具节点等待外部作业时重启 API，验证作业恢复轮询并收敛；
 *   6. 评审退回仿真，核对轮次 2、独立分支保持、轮次历史与退回包。
 *
 * 必需环境：
 *   DATABASE_URL     已可连接的 Postgres（脚本不负责启动数据库）
 *   ADMIN_PASSWORD   与 API 一致的管理员密码
 * 可选环境：
 *   COWOKER_SECRET_KEY  缺失时生成一个临时 32 字节 hex 主密钥
 *   E2E_M2_PORT         API 端口，默认 3102；被占用时自动改用空闲端口
 *   E2E_M2_RUNNER_PORT  示例 runner 端口，默认 19090；被占用时自动改用空闲端口
 *   E2E_M2_KEEP=1      或 --keep：保留临时 DATA_DIR/PLUGINS_DIR（不删除）
 *
 * 脚本不打印任何密钥、token 或密码。
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { createApiClient, createChecker, isOk, sleep, waitForRun } from './lib/api.mjs';
import { hashPassword } from './lib/password.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUNNER_MANIFEST = path.join(ROOT, 'examples', 'http-runner', 'plugins', 'manifest.yaml');
const RUNNER_SERVER = path.join(ROOT, 'examples', 'http-runner', 'server.mjs');

const DATABASE_URL = process.env.DATABASE_URL;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const KEEP = process.env.E2E_M2_KEEP === '1' || process.argv.includes('--keep');
const IS_WINDOWS = process.platform === 'win32';

const checker = createChecker();
const { check } = checker;

/** Shared process handles so `finally` can always stop what this script started. */
const started = { api: null, runner: null };
const apiLines = [];
const runnerLines = [];

function recordLine(lines, prefix, chunk) {
  for (const line of chunk.toString().split(/\r?\n/)) {
    if (!line) continue;
    lines.push(line);
    console.log(`${prefix} ${line}`);
  }
}

function spawnProcess(label, command, args, options, lines, { shell = false } = {}) {
  // On Windows `shell: true` concatenates arguments without escaping, which
  // breaks paths containing spaces (this repository often lives under one).
  // Only the npm launcher needs a shell; Node scripts are spawned directly.
  const child =
    IS_WINDOWS && shell
      ? spawn(command, args, { ...options, shell: true, windowsHide: true })
      : spawn(command, args, { ...options, windowsHide: true, detached: !IS_WINDOWS });
  child.stdout?.on('data', (chunk) => recordLine(lines, `[${label}]`, chunk));
  child.stderr?.on('data', (chunk) => recordLine(lines, `[${label}]`, chunk));
  child.once('exit', (code, signal) => {
    if (child.__stopping) return;
    if (code !== 0 && code !== null) {
      console.log(`[${label}] 退出码 ${code}${signal ? `（${signal}）` : ''}`);
    }
  });
  return child;
}

function killTree(child) {
  if (!child || !child.pid || child.exitCode !== null) return;
  if (IS_WINDOWS) {
    try {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      // Already exited.
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {}
  }
}

async function stopProcess(child, timeoutMs = 8000) {
  if (!child) return;
  child.__stopping = true;
  const exited = new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', resolve);
  });
  killTree(child);
  await Promise.race([exited, sleep(timeoutMs)]);
}

function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, host);
  });
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.once('listening', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
    probe.listen(0, '127.0.0.1');
  });
}

/** Preferred port when free; otherwise a free port. Explicit env values must be free. */
async function pickPort(value, label, envKey) {
  const preferred = Number(value);
  if (Number.isInteger(preferred) && preferred > 0 && preferred < 65536) {
    if (await isPortFree(preferred)) return preferred;
    if (process.env[envKey] !== undefined) {
      throw new Error(`${label}端口 ${preferred} 已被占用（通过 ${envKey} 显式指定）。`);
    }
    const fallback = await freePort();
    console.log(`[e2e] ${label}端口 ${preferred} 被占用，改用 ${fallback}`);
    return fallback;
  }
  return freePort();
}

async function waitForHttp(url, { attempts = 120, interval = 500 } = {}) {
  let lastError = '';
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      const text = await response.text();
      if (response.ok) return { ok: true, text };
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(interval);
  }
  return { ok: false, error: lastError };
}

async function waitForHealthDown(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (!response.ok) return true;
    } catch {
      return true;
    }
    await sleep(250);
  }
  return false;
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function rmRetry(target) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      return;
    } catch (error) {
      if (attempt === 9) throw error;
    }
  }
}

function nodeState(run, nodeId) {
  return run?.state?.nodes?.[nodeId] ?? null;
}

function statusOf(run, nodeId) {
  return nodeState(run, nodeId)?.status;
}

async function waitForNodeStatus(client, runId, nodeId, statuses, options = {}) {
  const wanted = Array.isArray(statuses) ? statuses : [statuses];
  return waitForRun(
    client,
    runId,
    (payload) => wanted.includes(statusOf(payload, nodeId)),
    { attempts: options.attempts ?? 120, interval: options.interval ?? 500 },
  );
}

async function login(base, username, password) {
  const client = createApiClient(base);
  const response = await client.request(
    'POST',
    '/auth/login',
    { username, password },
    { auth: false },
  );
  return { client, response };
}

async function ensureMemberAccount(pool, username, password, displayName) {
  const hash = await hashPassword(password);
  const existing = await pool.query('select id from accounts where username = $1', [username]);
  if (existing.rows[0]) {
    await pool.query(
      "update accounts set password_hash = $2, display_name = $3, is_admin = false, status = 'active' where id = $1",
      [existing.rows[0].id, hash, displayName],
    );
    return existing.rows[0].id;
  }
  const id = randomUUID();
  await pool.query(
    `insert into accounts (id, username, display_name, password_hash, is_admin)
     values ($1,$2,$3,$4,false)`,
    [id, username, displayName, hash],
  );
  return id;
}

async function loadRoleCards(pool) {
  const { rows } = await pool.query(
    `select c.id as card_id, c.name, v.id as version_id
       from role_cards c
       join role_card_versions v on v.card_id = c.id and v.version = c.current_version
      where c.id = any($1::text[])`,
    [['role-dev', 'role-test', 'role-pm', 'role-sim']],
  );
  return new Map(rows.map((row) => [row.card_id, row]));
}

async function grantCards(pool, projectId, accountId, cardIds, grantedBy) {
  for (const cardId of cardIds) {
    await pool.query(
      `insert into role_grants (project_id, account_id, card_id, granted_by)
       values ($1,$2,$3,$4)
       on conflict do nothing`,
      [projectId, accountId, cardId, grantedBy],
    );
  }
}

function buildGraph({ simId, reviewId, cards }) {
  return {
    nodes: [
      {
        id: 'prepare',
        type: 'agent',
        name: '准备仿真输入',
        deps: [],
        roleCardVersionId: cards.get('role-dev').version_id,
        position: { x: 0, y: 0 },
        outputs: [
          { name: '准备结果', glob: 'agent-output.md', required: true },
          { name: '用例矩阵', glob: 'case-matrix.yaml', required: true },
        ],
      },
      {
        id: 'simulate',
        type: 'human',
        name: '执行载荷仿真',
        deps: ['prepare'],
        assigneeId: simId,
        roleCardVersionId: cards.get('role-sim').version_id,
        position: { x: 0, y: 140 },
        outputs: [{ name: '仿真结果', glob: 'simulation/*.md', required: true }],
      },
      {
        id: 'check',
        type: 'human',
        name: '核对工况',
        deps: ['prepare'],
        assigneeId: reviewId,
        roleCardVersionId: cards.get('role-test').version_id,
        position: { x: 280, y: 140 },
        outputs: [{ name: '核对记录', glob: 'check/*.md', required: true }],
      },
      {
        id: 'report',
        type: 'tool',
        name: '生成报告',
        deps: ['prepare'],
        position: { x: 560, y: 140 },
        pluginId: 'example.http-runner',
        pluginVersion: '1.0.0',
        operationId: 'report',
        inputs: { label: 'M2 验收外部作业', mode: 'async', delayMs: 20000 },
        secrets: { PLUGIN_TOKEN: 'http_runner' },
        timeoutSeconds: 120,
        outputs: [{ name: 'report', glob: 'results/report.json', required: true }],
      },
      {
        id: 'summary',
        type: 'agent',
        name: '汇总载荷结果',
        deps: ['simulate'],
        roleCardVersionId: cards.get('role-dev').version_id,
        position: { x: 280, y: 280 },
        outputs: [{ name: '分析摘要', glob: 'agent-output.md', required: true }],
      },
      {
        id: 'review',
        type: 'human',
        name: '工程评审',
        deps: ['summary'],
        assigneeId: reviewId,
        roleCardVersionId: cards.get('role-pm').version_id,
        position: { x: 280, y: 420 },
        outputs: [{ name: '评审结论', glob: 'review/*.md', required: true }],
      },
    ],
  };
}

async function runHumanStep(client, { projectId, runId, nodeId, filePath, content, note, returnRequest }) {
  const startedResponse = await client.request('POST', `/runs/${runId}/nodes/${nodeId}/start`);
  check(
    statusOf(startedResponse.data, nodeId) === 'running',
    `人工节点 ${nodeId} 开始处理（${startedResponse.status}）`,
  );
  const wrote = await client.request('PUT', `/projects/${projectId}/nodes/${nodeId}/file`, {
    path: filePath,
    content,
  });
  check(isOk(wrote.status), `人工节点 ${nodeId} 写入 ${filePath}（${wrote.status}）`);
  const body = { note };
  if (returnRequest) body.return = returnRequest;
  const submitted = await client.request('POST', `/runs/${runId}/nodes/${nodeId}/submit`, body);
  return submitted;
}

async function main() {
  if (!DATABASE_URL) {
    console.error('请设置 DATABASE_URL（指向可用的 Postgres）。');
    process.exit(2);
  }
  if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 8) {
    console.error('请设置 ADMIN_PASSWORD（至少 8 位，且与 API 一致）。');
    process.exit(2);
  }

  const pool = new pg.Pool({ connectionString: DATABASE_URL });
  let tempRoot;
  let apiChild = null;
  const apiBasePort = await pickPort(process.env.E2E_M2_PORT ?? '3102', 'API', 'E2E_M2_PORT');
  const runnerPort = await pickPort(
    process.env.E2E_M2_RUNNER_PORT ?? '19090',
    'runner',
    'E2E_M2_RUNNER_PORT',
  );
  const apiBase = `http://127.0.0.1:${apiBasePort}/api`;
  const runnerBase = `http://127.0.0.1:${runnerPort}`;
  const secretKey = process.env.COWOKER_SECRET_KEY ?? randomBytes(32).toString('hex');
  const runnerToken = randomBytes(24).toString('hex');
  const simPassword = randomBytes(18).toString('base64url');
  const reviewPassword = randomBytes(18).toString('base64url');
  const simUsername = 'e2e-m2-sim';
  const reviewUsername = 'e2e-m2-review';

  const apiEnv = {
    ...process.env,
    PORT: String(apiBasePort),
    DATABASE_URL,
    ADMIN_PASSWORD,
    COWOKER_SECRET_KEY: secretKey,
    NODE_ENV: 'development',
    AGENT_RUNTIME: 'fake',
    DATA_DIR: '',
    PLUGINS_DIR: '',
  };

  try {
    await pool.query('select 1');
    console.log('[e2e] 数据库可达');

    tempRoot = mkdtempSync(path.join(os.tmpdir(), 'cowoker-e2e-m2-'));
    const dataDir = path.join(tempRoot, 'data');
    const pluginsDir = path.join(tempRoot, 'plugins');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(pluginsDir, { recursive: true });

    const manifest = readFileSync(RUNNER_MANIFEST, 'utf8').replace(
      /http:\/\/127\.0\.0\.1:\d+/g,
      `http://127.0.0.1:${runnerPort}`,
    );
    writeFileSync(path.join(pluginsDir, 'example-http-runner.yaml'), manifest, 'utf8');
    apiEnv.DATA_DIR = dataDir;
    apiEnv.PLUGINS_DIR = pluginsDir;
    console.log(`[e2e] 临时目录：${tempRoot}`);

    console.log(`\n== 启动示例 HTTP runner（127.0.0.1:${runnerPort}）==`);
    started.runner = spawnProcess(
      'runner',
      process.execPath,
      [RUNNER_SERVER],
      {
        cwd: ROOT,
        env: { ...process.env, PLUGIN_TOKEN: runnerToken, HTTP_RUNNER_PORT: String(runnerPort) },
      },
      runnerLines,
    );
    const runnerHealth = await waitForHttp(`${runnerBase}/health`, { attempts: 40, interval: 250 });
    if (!check(runnerHealth.ok, `runner 健康检查（${runnerHealth.text ?? runnerHealth.error}）`)) {
      throw new Error('runner 未能启动');
    }

    console.log(`\n== 启动 API（127.0.0.1:${apiBasePort}，fake harness）==`);
    apiChild = spawnProcess(
      'api',
      'npm',
      ['--workspace', '@cowoker/api', 'run', 'dev'],
      { cwd: ROOT, env: apiEnv },
      apiLines,
      { shell: true },
    );
    started.api = apiChild;
    const health = await waitForHttp(`${apiBase}/health`, { attempts: 240, interval: 500 });
    if (!check(health.ok, `API 健康检查（${health.ok ? 'ok' : health.error}）`)) {
      throw new Error('API 未能启动');
    }

    console.log('\n== 预置：角色卡、成员、角色授予、项目凭据 ==');
    const adminLogin = await login(apiBase, 'admin', ADMIN_PASSWORD);
    if (!check(isOk(adminLogin.response.status), `管理员登录（${adminLogin.response.status}）`)) {
      throw new Error('管理员登录失败');
    }
    const admin = adminLogin.client;
    const adminId = adminLogin.response.data?.id;

    const cards = await loadRoleCards(pool);
    for (const cardId of ['role-dev', 'role-test', 'role-pm', 'role-sim']) {
      check(cards.has(cardId), `使用种子角色卡 ${cardId}（${cards.get(cardId)?.name ?? '缺失'}）`);
    }

    const simId = await ensureMemberAccount(pool, simUsername, simPassword, 'M2 验收仿真成员');
    const reviewId = await ensureMemberAccount(pool, reviewUsername, reviewPassword, 'M2 验收评审成员');
    check(Boolean(simId) && Boolean(reviewId), '两个成员账号已写入数据库');

    const project = await admin.request('POST', '/projects', {
      name: `M2 验收 ${new Date().toISOString()}`,
      description: 'M2 出口验收：轮次、退回、外部作业跨重启',
    });
    if (!check(project.status === 201 && Boolean(project.data?.id), `创建项目（${project.status}）`)) {
      throw new Error('创建项目失败');
    }
    const projectId = project.data.id;

    for (const username of [simUsername, reviewUsername]) {
      const added = await admin.request('POST', `/projects/${projectId}/members`, { username });
      check(isOk(added.status), `加入项目成员 ${username}（${added.status}）`);
    }

    await grantCards(pool, projectId, simId, ['role-sim'], adminId);
    await grantCards(pool, projectId, reviewId, ['role-pm', 'role-test'], adminId);
    const detail = await admin.request('GET', `/projects/${projectId}`);
    const simMember = (detail.data?.members ?? []).find((member) => member.username === simUsername);
    const reviewMember = (detail.data?.members ?? []).find((member) => member.username === reviewUsername);
    check(
      simMember?.roleCardIds?.includes('role-sim') === true,
      '仿真成员持有 role-sim 授予',
    );
    check(
      reviewMember?.roleCardIds?.includes('role-pm') === true &&
        reviewMember?.roleCardIds?.includes('role-test') === true,
      '评审成员持有 role-pm/role-test 授予',
    );

    const credential = await admin.request(
      'PUT',
      `/projects/${projectId}/credentials/http_runner`,
      { secret: runnerToken, format: 'api_key' },
    );
    check(isOk(credential.status), `预置项目凭据 http_runner（${credential.status}）`);
    check(
      !JSON.stringify(credential.data ?? {}).includes(runnerToken),
      '凭据响应不含明文 token',
    );

    console.log('\n== 保存流水线与创建运行 ==');
    const graph = buildGraph({ simId, reviewId, cards });
    const saved = await admin.request('PUT', `/projects/${projectId}/pipeline`, { graph });
    if (!check(saved.status === 200, `保存流水线（${saved.status}）`)) {
      throw new Error('保存流水线失败');
    }
    const created = await admin.request('POST', `/projects/${projectId}/runs`);
    if (!check(isOk(created.status) && Boolean(created.data?.id), `创建运行（${created.status}）`)) {
      throw new Error('创建运行失败');
    }
    const runId = created.data.id;
    console.log(`[e2e] 项目 ${projectId} / 运行 ${runId}`);
    check(statusOf(created.data, 'prepare') === 'ready', '准备节点就绪');

    console.log('\n== 第 4 步：准备输入 agent 完成 ==');
    let runView = await waitForNodeStatus(admin, runId, 'prepare', ['done', 'failed'], {
      attempts: 120,
      interval: 500,
    });
    check(statusOf(runView, 'prepare') === 'done', `准备输入 agent 完成（${statusOf(runView, 'prepare')}）`);
    const caseMatrixFile = path.join(
      dataDir,
      'projects',
      projectId,
      'nodes',
      'prepare',
      'case-matrix.yaml',
    );
    check(existsSync(caseMatrixFile), '准备节点生成 §11 第 4 步的 case-matrix.yaml（fake 占位）');
    check(
      existsSync(caseMatrixFile) &&
        readFileSync(caseMatrixFile, 'utf8') === '# fake artifact: case-matrix.yaml\n',
      'case-matrix.yaml 内容为确定性 fake 占位',
    );
    check(statusOf(runView, 'simulate') === 'ready', '仿真人工节点就绪');
    check(statusOf(runView, 'check') === 'ready', '核对工况人工节点并行就绪');
    check(statusOf(runView, 'report') !== 'blocked', '外部作业工具节点已就绪或已开始');

    console.log('\n== 外部作业：等待外部状态后重启 API ==');
    runView = await waitForNodeStatus(admin, runId, 'report', 'waiting_external', {
      attempts: 60,
      interval: 250,
    });
    const waited = statusOf(runView, 'report') === 'waiting_external';
    check(waited, `工具节点进入 waiting_external（${statusOf(runView, 'report')}）`);
    const externalJobId = nodeState(runView, 'report')?.jobId;
    check(typeof externalJobId === 'string' && externalJobId.length > 0, '运行状态记录了外部 jobId');
    if (externalJobId) console.log(`[e2e] 外部作业 jobId：${externalJobId}`);
    if (!waited) throw new Error('外部作业未进入等待状态');

    const apiHealthUrl = `${apiBase}/health`;
    await stopProcess(apiChild);
    const down = await waitForHealthDown(apiHealthUrl);
    if (!check(down, 'API 已停止（健康检查不可达）')) {
      throw new Error('旧 API 未能在重启前停止');
    }
    apiChild = spawnProcess(
      'api',
      'npm',
      ['--workspace', '@cowoker/api', 'run', 'dev'],
      { cwd: ROOT, env: apiEnv },
      apiLines,
      { shell: true },
    );
    started.api = apiChild;
    const restarted = await waitForHttp(apiHealthUrl, { attempts: 240, interval: 500 });
    if (!check(restarted.ok, `API 重启后健康（${restarted.ok ? 'ok' : restarted.error}）`)) {
      throw new Error('API 重启失败');
    }

    runView = await waitForNodeStatus(admin, runId, 'report', ['done', 'failed'], {
      attempts: 240,
      interval: 500,
    });
    check(statusOf(runView, 'report') === 'done', `重启后外部作业收敛为 done（${statusOf(runView, 'report')}）`);
    check(
      nodeState(runView, 'report')?.jobId === undefined,
      '收敛后节点不再持有 jobId',
    );

    const reportFile = path.join(
      dataDir,
      'projects',
      projectId,
      'nodes',
      'report',
      'results',
      'report.json',
    );
    check(existsSync(reportFile), '产物 results/report.json 已落盘');
    const reportBytes = readFileSync(reportFile);
    const localSha = sha256(reportBytes);
    const runnerSha = [...runnerLines]
      .map((line) => /report\.json 200 sha256=([0-9a-f]{64})/.exec(line))
      .filter(Boolean)
      .at(-1)?.[1];
    check(Boolean(runnerSha), 'runner 日志记录了产物 SHA-256');
    check(localSha === runnerSha, `产物 SHA-256 与 runner 一致（${localSha}）`);
    console.log(`[e2e] 外部作业产物：${reportFile} sha256=${localSha}`);
    const reportJson = JSON.parse(reportBytes.toString('utf8'));
    check(
      reportJson.jobId === nodeState(runView, 'report')?.result?.jobId,
      '节点结果与产物中的 jobId 一致',
    );
    check(reportJson.label === 'M2 验收外部作业', '产物内容来自节点输入');

    console.log('\n== 第 5–6 步：仿真、汇总、核对并行 ==');
    const simLogin = await login(apiBase, simUsername, simPassword);
    const reviewLogin = await login(apiBase, reviewUsername, reviewPassword);
    check(isOk(simLogin.response.status), `仿真成员登录（${simLogin.response.status}）`);
    check(isOk(reviewLogin.response.status), `评审成员登录（${reviewLogin.response.status}）`);
    const sim = simLogin.client;
    const reviewer = reviewLogin.client;

    const simulationContent =
      '# 载荷仿真结果\n\n工况：DLC-1.1；结论：通过。\n轮次 1 产物。\n';
    const checkContent = '# 核对工况\n\n工况清单与模型参数一致。\n';

    // Both human nodes are driven while the other branch is still in flight.
    const simulateStarted = await sim.request('POST', `/runs/${runId}/nodes/simulate/start`);
    check(
      statusOf(simulateStarted.data, 'simulate') === 'running',
      `仿真节点开始处理（${simulateStarted.status}）`,
    );
    const checkStarted = await reviewer.request('POST', `/runs/${runId}/nodes/check/start`);
    check(
      statusOf(checkStarted.data, 'check') === 'running',
      `核对节点同时开始处理（${checkStarted.status}）`,
    );
    await sim.request('PUT', `/projects/${projectId}/nodes/simulate/file`, {
      path: 'simulation/result.md',
      content: simulationContent,
    });
    await reviewer.request('PUT', `/projects/${projectId}/nodes/check/file`, {
      path: 'check/check.md',
      content: checkContent,
    });

    const submittedCheck = await reviewer.request('POST', `/runs/${runId}/nodes/check/submit`, {
      note: '工况核对通过',
    });
    check(statusOf(submittedCheck.data, 'check') === 'done', '核对节点完成（独立分支）');

    const submittedSim = await sim.request('POST', `/runs/${runId}/nodes/simulate/submit`, {
      note: '第 1 轮仿真完成',
    });
    check(statusOf(submittedSim.data, 'simulate') === 'done', '仿真节点第 1 轮完成');

    runView = await waitForNodeStatus(admin, runId, 'summary', ['done', 'failed'], {
      attempts: 120,
      interval: 500,
    });
    check(statusOf(runView, 'summary') === 'done', `汇总 agent 完成（${statusOf(runView, 'summary')}）`);
    check(statusOf(runView, 'review') === 'ready', '评审节点就绪');
    check(statusOf(runView, 'check') === 'done', '核对节点保持 done');

    console.log('\n== 第 7 步：评审退回仿真，轮次 2 ==');
    const reviewContent = '# 工程评审\n\n载荷结果与工况不一致，退回复核。\n';
    const reviewStarted = await reviewer.request('POST', `/runs/${runId}/nodes/review/start`);
    check(statusOf(reviewStarted.data, 'review') === 'running', '评审节点开始处理');
    await reviewer.request('PUT', `/projects/${projectId}/nodes/review/file`, {
      path: 'review/review.md',
      content: reviewContent,
    });
    const returned = await reviewer.request('POST', `/runs/${runId}/nodes/review/submit`, {
      return: { to: 'simulate', reason: '载荷结果与工况不一致，请复核第 2 轮' },
    });
    check(isOk(returned.status), `评审提交退回（${returned.status}）`);
    const returnedState = returned.data;
    check(returnedState?.state?.round === 2, `运行轮次变为 2（${returnedState?.state?.round}）`);
    check(statusOf(returnedState, 'simulate') === 'ready', '仿真节点被重置并就绪');
    check(statusOf(returnedState, 'summary') === 'blocked', '汇总节点被重置为 blocked');
    check(statusOf(returnedState, 'review') === 'blocked', '评审节点被重置为 blocked');
    check(statusOf(returnedState, 'check') === 'done', '独立分支核对节点保持 done');
    check(
      nodeState(returnedState, 'simulate')?.round === 2,
      '仿真节点进入第 2 轮',
    );
    check(nodeState(returnedState, 'check')?.round === 1, '核对节点仍在第 1 轮');

    const rounds = await admin.request('GET', `/runs/${runId}/rounds`);
    const roundEntry = (rounds.data ?? []).find((entry) => entry.round === 2);
    check(Boolean(roundEntry), '轮次历史包含轮次 2');
    check(roundEntry?.finishedRound === 1, '轮次历史记录完成轮次 1');
    check(roundEntry?.from === 'review' && roundEntry?.to === 'simulate', '轮次历史记录退回来源与目标');
    check(
      roundEntry?.reason?.includes('复核'),
      `轮次历史包含退回说明（${roundEntry?.reason ?? '缺失'}）`,
    );
    const expectedRoundOneSha = sha256(Buffer.from(simulationContent, 'utf8'));
    const simulateManifest = roundEntry?.nodes?.simulate?.artifacts ?? [];
    const simulateArtifact = simulateManifest.find((item) => item.path === 'simulation/result.md');
    check(Boolean(simulateArtifact), '轮次历史包含仿真节点第 1 轮产物清单');
    check(
      simulateArtifact?.sha256 === expectedRoundOneSha,
      `轮次历史产物 SHA-256 与第 1 轮内容一致（${simulateArtifact?.sha256}）`,
    );
    console.log(
      `[e2e] 第 1 轮仿真产物 sha256=${expectedRoundOneSha}，轮次历史与退回包均已核对`,
    );

    const nodeRounds = await admin.request('GET', `/runs/${runId}/nodes/simulate/rounds`);
    const simulateRoundEntry = (nodeRounds.data ?? []).find(
      (entry) => entry.round === 2 && entry.isTarget === true,
    );
    check(Boolean(simulateRoundEntry), '仿真节点轮次历史标记为退回目标');
    check(
      (simulateRoundEntry?.artifacts ?? []).some(
        (item) => item.path === 'simulation/result.md' && item.sha256 === expectedRoundOneSha,
      ),
      '仿真节点轮次历史含第 1 轮产物',
    );

    const returnPackage = await admin.request(
      'GET',
      `/runs/${runId}/nodes/simulate/return-package`,
    );
    check(returnPackage.status === 200, `退回包可查询（${returnPackage.status}）`);
    check(returnPackage.data?.round === 2, '退回包对应轮次 2');
    check(returnPackage.data?.finishedRound === 1, '退回包记录完成轮次 1');
    check(
      returnPackage.data?.from === 'review' && returnPackage.data?.to === 'simulate',
      '退回包含来源与目标',
    );
    check(
      (returnPackage.data?.artifacts ?? []).some(
        (item) => item.path === 'simulation/result.md' && item.sha256 === expectedRoundOneSha,
      ),
      '退回包注入目标节点第 1 轮产物',
    );

    const snapshotRoot = path.join(
      dataDir,
      'projects',
      projectId,
      'nodes',
      'simulate',
      '.rounds',
      '1',
    );
    const snapshotFile = path.join(snapshotRoot, 'simulation', 'result.md');
    const snapshotOwner = path.join(snapshotRoot, '.snapshot-run');
    check(existsSync(snapshotRoot), '仿真节点 .rounds/1（本运行首个快照）存在');
    check(existsSync(snapshotFile), '.rounds/1 内含第 1 轮产物');
    check(
      existsSync(snapshotOwner) && readFileSync(snapshotOwner, 'utf8').trim() === runId,
      '快照标记归属本运行，后续运行同轮次不会覆盖',
    );
    check(
      existsSync(snapshotFile) &&
        sha256(readFileSync(snapshotFile)) === expectedRoundOneSha,
      '快照产物内容与第 1 轮一致',
    );
    check(
      !existsSync(path.join(dataDir, 'projects', projectId, 'nodes', 'simulate', 'simulation', 'result.md')),
      '工作区根的声明产物已清理（辅助文件策略由 #16 负责）',
    );

    console.log('\n== 第 8 步：第 2 轮仿真、汇总、评审通过，运行完成 ==');
    const roundTwoContent = '# 载荷仿真结果（第 2 轮）\n\n补充工况 DLC-1.2；结论：通过。\n';
    const simulateTwo = await runHumanStep(sim, {
      projectId,
      runId,
      nodeId: 'simulate',
      filePath: 'simulation/result.md',
      content: roundTwoContent,
      note: '第 2 轮仿真完成',
    });
    check(statusOf(simulateTwo.data, 'simulate') === 'done', '仿真节点第 2 轮完成');

    runView = await waitForNodeStatus(admin, runId, 'summary', ['done', 'failed'], {
      attempts: 120,
      interval: 500,
    });
    check(statusOf(runView, 'summary') === 'done', '第 2 轮汇总 agent 完成');
    check(statusOf(runView, 'review') === 'ready', '第 2 轮评审就绪');

    const reviewTwo = await runHumanStep(reviewer, {
      projectId,
      runId,
      nodeId: 'review',
      filePath: 'review/review.md',
      content: '# 工程评审（第 2 轮）\n\n第 2 轮载荷结果与工况一致，通过。\n',
      note: '第 2 轮评审通过',
    });
    check(statusOf(reviewTwo.data, 'review') === 'done', '第 2 轮评审完成');

    runView = await waitForRun(admin, runId, (payload) => payload?.status === 'completed', {
      attempts: 120,
      interval: 500,
    });
    check(runView?.status === 'completed', `运行完成（${runView?.status}）`);
    check(runView?.round === 2, '完成的运行处于第 2 轮');
    for (const nodeId of ['prepare', 'simulate', 'check', 'report', 'summary', 'review']) {
      check(statusOf(runView, nodeId) === 'done', `完成时节点 ${nodeId} 为 done（${statusOf(runView, nodeId)}）`);
    }
    check(statusOf(runView, 'simulate') === 'done' && nodeState(runView, 'simulate').round === 2, '仿真节点第 2 轮 done');

    console.log(checker.failures === 0 ? '\nM2 E2E OK' : `\nM2 E2E FAILED (${checker.failures})`);
    process.exitCode = checker.failures === 0 ? 0 : 1;
  } finally {
    await stopProcess(apiChild);
    await stopProcess(started.runner);
    await pool.end().catch(() => {});
    if (tempRoot && !KEEP) {
      try {
        rmRetry(tempRoot);
        console.log('[e2e] 已清理临时目录');
      } catch (error) {
        console.warn(`[e2e] 清理临时目录失败：${error.message}`);
      }
    } else if (tempRoot) {
      console.log(`[e2e] 保留临时目录：${tempRoot}`);
    }
    if (checker.failures > 0) process.exitCode = 1;
  }
}

// Only run when invoked as a CLI so helpers can be imported by tests.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('\nM2 E2E ERROR', error);
    process.exit(1);
  });
}

export { buildGraph, pickPort, sha256 };