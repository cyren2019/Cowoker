#!/usr/bin/env node
// M1 acceptance in real harness mode (pi + a project model credential).
// Covers: agent -> human (code-server) -> agent, missing credential, missing
// required output, cancellation, optional shared-directory conflict with a
// second member. Restart recovery lives in scripts/recovery-test.mjs.
//
// Required:
//   ADMIN_PASSWORD    admin account password
//   E2E_CREDENTIAL    plaintext credential for the model provider (never printed)
// Optional:
//   API_BASE          default http://127.0.0.1:3001/api
//   E2E_MODEL         default deepseek/deepseek-flash
//   E2E_CREDENTIAL_FORMAT  api_key (default) or auth_json
//   PEER_USER / PEER_PASSWORD  second project member for the shared-conflict check
//   WORKSPACE_BASE    web origin for the code-server URL (derived from API_BASE)
import { execFileSync } from 'node:child_process';
import { createApiClient, createChecker, isOk, waitForRun } from './lib/api.mjs';

const API_BASE = process.env.API_BASE ?? 'http://127.0.0.1:3001/api';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const CREDENTIAL = process.env.E2E_CREDENTIAL;
const MODEL = process.env.E2E_MODEL ?? 'deepseek/deepseek-flash';
const CREDENTIAL_FORMAT = process.env.E2E_CREDENTIAL_FORMAT ?? 'api_key';
const PEER_USER = process.env.PEER_USER;
const PEER_PASSWORD = process.env.PEER_PASSWORD;
const WORKSPACE_BASE = process.env.WORKSPACE_BASE ?? API_BASE.replace(/\/api\/?$/, '');

const admin = createApiClient(API_BASE);
const checker = createChecker();
const check = checker.check;

function requireEnv() {
  if (!ADMIN_PASSWORD) {
    console.error('请设置 ADMIN_PASSWORD。');
    return false;
  }
  if (!CREDENTIAL) {
    console.error(
      '请设置 E2E_CREDENTIAL：真实模式验收需要项目模型凭据（不会打印）。\n' +
        '若只想验证假 harness，请运行 npm run smoke。',
    );
    return false;
  }
  if (!/^[a-z0-9_-]+\/[A-Za-z0-9._-]+$/.test(MODEL)) {
    console.error(`E2E_MODEL 必须是 provider/model 形式，当前为「${MODEL}」。`);
    return false;
  }
  return true;
}

const provider = MODEL.split('/')[0];
const unique = (prefix) => `${prefix} ${new Date().toISOString()}`;

async function login(client, username, password) {
  const response = await client.request(
    'POST',
    '/auth/login',
    { username, password },
    { auth: false },
  );
  return response;
}

async function createProject(name) {
  const response = await admin.request('POST', '/projects', { name, description: 'M1 E2E' });
  return response.data?.id;
}

async function saveGraph(projectId, graph) {
  const response = await admin.request('PUT', `/projects/${projectId}/pipeline`, { graph });
  return response;
}

async function createRun(projectId) {
  return admin.request('POST', `/projects/${projectId}/runs`);
}

function agentNode(id, name, deps, roleCardVersionId, outputs, position) {
  return {
    id,
    name,
    type: 'agent',
    deps,
    roleCardVersionId,
    position,
    outputs,
  };
}

function humanNode(id, name, deps, assigneeId, outputs, position) {
  return { id, name, type: 'human', deps, assigneeId, position, outputs };
}

/**
 * Writes a file inside the node's code-server workspace, as a human editing in
 * the IDE would. The caller records a failure when Docker is not reachable;
 * the platform file API is only used to let later checks continue.
 */
function writeInWorkspace(container, relativePath, content) {
  if (!container) return false;
  const script =
    `mkdir -p "$(dirname '${relativePath}')" && ` +
    `cat > '${relativePath}' <<'COWOKER_EOF'\n${content}COWOKER_EOF\n`;
  try {
    execFileSync('docker', ['exec', container, 'sh', '-c', script], { stdio: 'ignore' });
    return true;
  } catch (error) {
    console.warn(`     docker exec 写入工作区失败，改用文件 API：${error.message}`);
    return false;
  }
}

/**
 * Preflight for the whole script: with the container runtime and no project
 * credential the agent node must fail fast with a readable error. In fake mode
 * it succeeds, which is also the signal that the API is misconfigured for this
 * acceptance run.
 *
 * Returns 'ok' | 'fake-runtime' | 'error' so the caller can report the right
 * cause instead of blaming the runtime for every failure.
 */
async function checkMissingCredential(roleCardVersionId) {
  console.log('\n== 缺凭据错误路径 ==');
  const projectId = await createProject(unique('M1 缺凭据'));
  if (!check(Boolean(projectId), '创建缺凭据项目')) return 'error';
  const graph = {
    nodes: [
      agentNode('work', '缺凭据节点', [], roleCardVersionId, [
        { name: '交付物', glob: 'agent-output.md', required: true },
      ], { x: 0, y: 0 }),
    ],
  };
  const saved = await saveGraph(projectId, graph);
  check(isOk(saved.status), `保存缺凭据流水线 (${saved.status})`);

  const run = await createRun(projectId);
  const runId = run.data?.id;
  if (!check(Boolean(runId), `创建缺凭据运行 (${run.status})`)) return 'error';

  const finished = await waitForRun(
    admin,
    runId,
    (payload) =>
      payload?.state?.nodes?.work?.status === 'failed' ||
      payload?.state?.nodes?.work?.status === 'done',
    { attempts: 60, interval: 500 },
  );
  const node = finished?.state?.nodes?.work;
  if (node?.status === 'done') {
    check(
      false,
      '缺凭据时智能体节点意外完成：请确认 API 使用 AGENT_RUNTIME=container（fake 模式不校验凭据）',
    );
    return 'fake-runtime';
  }
  check(node?.status === 'failed', `缺凭据节点失败 (${node?.status})`);
  check(/凭据|credential|provider/i.test(node?.error ?? ''), `缺凭据错误可读：${node?.error ?? '(无)'}`);
  check(node?.retryable === true, '缺凭据是可重试的预检失败');
  return 'ok';
}

async function runMainPipeline(roleCardVersionId, adminId) {
  console.log('\n== 真实智能体 -> 人工(code-server) -> 智能体 ==');
  const projectId = await createProject(unique('M1 真实'));
  if (!check(Boolean(projectId), '创建项目')) return;

  const credential = await admin.request('PUT', `/projects/${projectId}/credentials/${provider}`, {
    secret: CREDENTIAL,
    format: CREDENTIAL_FORMAT,
  });
  check(isOk(credential.status), `保存 ${provider} 模型凭据 (${credential.status})`);
  check(!JSON.stringify(credential.data ?? {}).includes(CREDENTIAL), '凭据响应不含明文');

  const graph = {
    nodes: [
      agentNode('draft', '初稿', [], roleCardVersionId, [
        { name: '初稿', glob: 'agent-output.md', required: true },
      ], { x: 0, y: 0 }),
      humanNode('plan', '需求', ['draft'], adminId, [
        { name: '计划', glob: 'notes/plan.md', required: true },
      ], { x: 0, y: 120 }),
      agentNode('build', '编码', ['plan'], roleCardVersionId, [
        { name: '交付物', glob: 'agent-output.md', required: true },
      ], { x: 0, y: 240 }),
    ],
  };
  const saved = await saveGraph(projectId, graph);
  check(isOk(saved.status), `保存流水线 (${saved.status})`);

  const created = await createRun(projectId);
  const runId = created.data?.id;
  if (!check(Boolean(runId), `创建运行 (${created.status})`)) return;

  let current = await waitForRun(
    admin,
    runId,
    (payload) => ['done', 'failed'].includes(payload?.state?.nodes?.draft?.status),
    { attempts: 360, interval: 1000 },
  );
  check(current?.state?.nodes?.draft?.status === 'done', '根智能体节点真实执行完成');
  check(current?.state?.nodes?.plan?.status === 'ready', '下游人工节点就绪');

  // Human node: start, open the real code-server workspace, then write the
  // artifact as an IDE edit (docker exec) so the pipeline continues alone.
  const started = await admin.request('POST', `/runs/${runId}/nodes/plan/start`);
  check(started.data?.state?.nodes?.plan?.status === 'running', '人工节点开始');

  const opened = await admin.request('POST', `/projects/${projectId}/nodes/plan/workspace/open`);
  check(isOk(opened.status), `code-server 工作区可打开 (${opened.status})`);
  if (opened.data?.url) {
    console.log(`     工作区：${WORKSPACE_BASE}${opened.data.url}`);
  }

  const blocked = await admin.request('POST', `/runs/${runId}/nodes/plan/submit`, {
    note: '提前提交',
  });
  check(
    blocked.status === 400 && blocked.data?.missing?.[0]?.glob === 'notes/plan.md',
    '缺少必需输出时不能提交 (400)',
  );

  const planContent = '# 需求确认\n\nM1 真实模式验收。\n';
  if (writeInWorkspace(opened.data?.container, 'notes/plan.md', planContent)) {
    const readBack = await admin.request(
      'GET',
      `/projects/${projectId}/nodes/plan/file?path=${encodeURIComponent('notes/plan.md')}`,
    );
    check(
      isOk(readBack.status) && readBack.data?.content?.includes('M1 真实模式验收'),
      '人工节点通过 code-server 工作区写入计划',
    );
  } else {
    const written = await admin.request('PUT', `/projects/${projectId}/nodes/plan/file`, {
      path: 'notes/plan.md',
      content: planContent,
    });
    check(
      false,
      `人工节点未能通过 code-server 工作区写入（文件 API 回退返回 ${written.status}，不能替代验收）`,
    );
  }

  const submitted = await admin.request('POST', `/runs/${runId}/nodes/plan/submit`, {
    note: '需求已确认',
  });
  check(submitted.data?.state?.nodes?.plan?.status === 'done', '人工节点提交完成');
  check(submitted.data?.state?.nodes?.build?.status === 'ready', '下游智能体节点就绪');

  current = await waitForRun(
    admin,
    runId,
    (payload) =>
      ['done', 'failed'].includes(payload?.state?.nodes?.build?.status) ||
      payload?.status === 'completed',
    { attempts: 360, interval: 1000 },
  );
  check(current?.state?.nodes?.build?.status === 'done', '第二个智能体节点真实执行完成');
  check(current?.status === 'completed', '运行完成');

  const buildFile = await admin.request(
    'GET',
    `/projects/${projectId}/nodes/build/file?path=${encodeURIComponent('agent-output.md')}`,
  );
  check(isOk(buildFile.status), '可读取第二个智能体的交付物');

  const transcript = await admin.request('GET', `/runs/${runId}/nodes/build/transcript`);
  check(isOk(transcript.status), '真实会话 transcript 可查询');
  const usage = await admin.request('GET', `/runs/${runId}/nodes/build/usage`);
  check(
    isOk(usage.status) && Array.isArray(usage.data?.records) && usage.data.records.length > 0,
    '真实会话用量已记录',
  );
}

async function checkMissingArtifact(roleCardVersionId) {
  console.log('\n== 缺必需输出错误路径 ==');
  const projectId = await createProject(unique('M1 缺输出'));
  if (!check(Boolean(projectId), '创建缺输出项目')) return;
  const credential = await admin.request('PUT', `/projects/${projectId}/credentials/${provider}`, {
    secret: CREDENTIAL,
    format: CREDENTIAL_FORMAT,
  });
  check(isOk(credential.status), `保存 ${provider} 模型凭据 (${credential.status})`);
  const glob = `missing-${Date.now()}.md`;
  const graph = {
    nodes: [
      agentNode('work', '缺输出节点', [], roleCardVersionId, [
        { name: '不会出现的交付物', glob, required: true },
      ], { x: 0, y: 0 }),
    ],
  };
  await saveGraph(projectId, graph);
  const created = await createRun(projectId);
  const runId = created.data?.id;
  if (!check(Boolean(runId), '创建缺输出运行')) return;

  const current = await waitForRun(
    admin,
    runId,
    (payload) => payload?.state?.nodes?.work?.status === 'failed',
    { attempts: 360, interval: 1000 },
  );
  const node = current?.state?.nodes?.work;
  check(node?.status === 'failed', '缺少必需输出时节点 failed');
  check(/缺少必需输出/.test(node?.error ?? ''), `缺输出错误可读：${node?.error ?? '(无)'}`);
}

async function checkCancellation(roleCardVersionId) {
  console.log('\n== 取消路径 ==');
  const projectId = await createProject(unique('M1 取消'));
  if (!check(Boolean(projectId), '创建取消项目')) return;
  await saveGraph(projectId, {
    nodes: [
      agentNode('work', '取消节点', [], roleCardVersionId, [
        { name: '交付物', glob: 'agent-output.md', required: true },
      ], { x: 0, y: 0 }),
    ],
  });
  const created = await createRun(projectId);
  const runId = created.data?.id;
  if (!check(Boolean(runId), '创建取消运行')) return;

  const cancelled = await admin.request('POST', `/runs/${runId}/events`, { type: 'run.cancel' });
  check(isOk(cancelled.status), `取消运行 (${cancelled.status})`);
  const view = await admin.request('GET', `/runs/${runId}`);
  check(view.data?.status === 'cancelled', '运行状态 cancelled');
  check(
    ['cancelled', 'done'].includes(view.data?.state?.nodes?.work?.status) && view.data?.status === 'cancelled',
    '节点不再可执行',
  );
}

async function checkSharedConflict(adminId) {
  console.log('\n== 共享目录冲突 ==');
  const peer = createApiClient(API_BASE);
  if (PEER_USER && PEER_PASSWORD) {
    const peerLogin = await login(peer, PEER_USER, PEER_PASSWORD);
    if (!check(isOk(peerLogin.status), `第二成员 ${PEER_USER} 登录`)) return;
  } else {
    check(
      false,
      '未设置 PEER_USER/PEER_PASSWORD：共享冲突必须由第二个项目成员产生，负责人本人写入不触发',
    );
    return;
  }
  const projectId = await createProject(unique('M1 冲突'));
  if (!check(Boolean(projectId), '创建冲突项目')) return;
  const added = await admin.request('POST', `/projects/${projectId}/members`, {
    username: PEER_USER,
  });
  if (!check(isOk(added.status), `加入第二个项目成员 ${PEER_USER}`)) return;

  await saveGraph(projectId, {
    nodes: [
      humanNode('plan', '需求', [], adminId, [
        { name: '计划', glob: 'notes/plan.md', required: true },
      ], { x: 0, y: 0 }),
    ],
  });
  const created = await createRun(projectId);
  const runId = created.data?.id;
  if (!check(Boolean(runId), '创建冲突运行')) return;
  await admin.request('POST', `/runs/${runId}/nodes/plan/start`);

  // Opening a workspace records the member's shared-directory baseline.
  const opened = await admin.request('POST', `/projects/${projectId}/nodes/plan/workspace/open`);
  check(isOk(opened.status), '记录共享目录基线');
  await admin.request('PUT', `/projects/${projectId}/nodes/plan/file`, {
    path: 'notes/plan.md',
    content: '# 计划\n',
  });

  const peerWrite = await peer.request('PUT', `/projects/${projectId}/shared/file`, {
    path: 'peer-note.md',
    content: 'peer change\n',
  });
  check(isOk(peerWrite.status), '第二成员修改共享目录');

  const conflicted = await admin.request('POST', `/runs/${runId}/nodes/plan/submit`, {
    note: '提交',
  });
  check(
    conflicted.status === 409 && (conflicted.data?.files ?? []).includes('peer-note.md'),
    '提交时提示共享目录变化 (409)',
  );
  const confirmed = await admin.request('POST', `/runs/${runId}/nodes/plan/submit`, {
    note: '确认后提交',
    confirmSharedChanges: true,
  });
  check(confirmed.data?.state?.nodes?.plan?.status === 'done', '确认后提交完成');
}

async function main() {
  if (!requireEnv()) process.exit(2);

  const health = await admin.request('GET', '/health', undefined, { auth: false });
  check(isOk(health.status), `API 可达 (${health.status})`);

  const loggedIn = await login(admin, 'admin', ADMIN_PASSWORD);
  check(isOk(loggedIn.status), '管理员登录');
  const adminId = loggedIn.data?.id;

  const card = await admin.request('POST', '/role-cards', {
    name: `M1 E2E ${Date.now()}`,
    goal: '完成 E2E 验收任务',
    process: '按会话说明执行，并把结果写入工作目录。',
    inputs: '会话说明',
    outputs: '工作目录中的交付物',
    agentProfile: {
      harness: 'pi',
      model: MODEL,
      prompt:
        '完成当前节点任务：把成果写入工作目录下的 agent-output.md，第一行以 # 开头；需要时先阅读输入目录。',
    },
  });
  const roleCardVersionId = card.data?.version?.id;
  if (!check(Boolean(roleCardVersionId), `创建 E2E 角色卡 (${card.status})`)) {
    console.log(`\nM1 E2E FAILED (${checker.failures})`);
    process.exit(1);
  }

  const preflight = await checkMissingCredential(roleCardVersionId);
  if (preflight === 'fake-runtime') {
    console.log(
      '\nM1 E2E 未通过前置检查：本脚本只接受真实 harness，请切换到真实配置后重跑\n' +
        '（NODE_ENV=production AGENT_RUNTIME=container，并设置 DATA_HOST_DIR）。',
    );
  } else if (preflight !== 'ok') {
    console.log('\nM1 E2E 前置检查未能完成，见上方 FAIL。');
  } else {
    await runMainPipeline(roleCardVersionId, adminId);
    await checkMissingArtifact(roleCardVersionId);
    await checkCancellation(roleCardVersionId);
    await checkSharedConflict(adminId);
  }

  console.log(checker.failures === 0 ? '\nM1 E2E OK' : `\nM1 E2E FAILED (${checker.failures})`);
  process.exit(checker.failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('M1 E2E ERROR', error);
  process.exit(1);
});
