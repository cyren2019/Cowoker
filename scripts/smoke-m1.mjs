#!/usr/bin/env node
// M1 纵向切片冒烟：登录 → 建项目 → 存流水线 → 运行 → 假 agent → 人工提交 → 工作区文件 → 取消
import { createApiClient, createChecker, isOk, sleep } from './lib/api.mjs';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:3001/api';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  console.error('请设置 ADMIN_PASSWORD（与 API 部署环境一致）后再运行冒烟。');
  process.exit(1);
}

const { request } = createApiClient(BASE);
const checker = createChecker();
const { check } = checker;

async function main() {
  const anonymous = await request('GET', '/projects', undefined, { auth: false });
  check(anonymous.status === 401, '未登录访问被拒绝 (401)');

  const login = await request(
    'POST',
    '/auth/login',
    { username: 'admin', password: ADMIN_PASSWORD },
    { auth: false },
  );
  check(isOk(login.status), `登录成功 (${login.status})`);
  check(login.data?.username === 'admin', '登录返回管理员账号');
  const adminId = login.data?.id;

  const me = await request('GET', '/auth/me');
  check(me.status === 200 && me.data?.isAdmin === true, '会话 cookie 有效');

  const project = await request('POST', '/projects', {
    name: `M1 冒烟 ${new Date().toISOString()}`,
    description: 'smoke',
  });
  check(project.status === 201, `创建项目 (${project.status})`);
  const projectId = project.data?.id;
  check(Boolean(projectId), '项目 id 返回');

  const sharedFiles = await request('GET', `/projects/${projectId}/shared/files`);
  check(
    sharedFiles.status === 200 && Array.isArray(sharedFiles.data?.files),
    '项目创建时共享目录存在且可读',
  );
  const sharedChanges = await request('GET', `/projects/${projectId}/shared/changes`);
  check(
    sharedChanges.status === 200 && sharedChanges.data?.hasBaseline === false,
    '未打开工作区时共享目录没有基线',
  );
  const sharedWrite = await request('PUT', `/projects/${projectId}/shared/file`, {
    path: 'smoke.md',
    content: 'project owner can write\n',
  });
  check(
    sharedWrite.status === 200,
    `项目负责人（管理员兼成员）可写共享目录 (${sharedWrite.status})`,
  );

  const savedCredential = await request(
    'PUT',
    `/projects/${projectId}/credentials/deepseek`,
    { secret: 'sk-smoke-secret', format: 'api_key' },
  );
  check(savedCredential.status === 200, `保存模型凭据 (${savedCredential.status})`);
  check(
    savedCredential.data?.provider === 'deepseek' && savedCredential.data?.configured === true,
    '凭据返回配置状态',
  );
  check(
    !JSON.stringify(savedCredential.data).includes('sk-smoke-secret'),
    '保存响应不含明文',
  );

  const credentialList = await request('GET', `/projects/${projectId}/credentials`);
  check(
    Array.isArray(credentialList.data) &&
      credentialList.data.some((item) => item.provider === 'deepseek'),
    '凭据列表包含 provider',
  );
  check(
    !JSON.stringify(credentialList.data).includes('sk-smoke-secret'),
    '凭据列表不含明文',
  );
  check(
    Array.isArray(credentialList.data) &&
      credentialList.data.every((item) => !('secret' in item) && !('ciphertext' in item)),
    '凭据只返回元数据',
  );

  const badProvider = await request(
    'PUT',
    `/projects/${projectId}/credentials/Bad Provider`,
    { secret: 'x' },
  );
  check(badProvider.status === 400, '非法 provider 被拒绝 (400)');

  const removedCredential = await request(
    'DELETE',
    `/projects/${projectId}/credentials/deepseek`,
  );
  check(removedCredential.status === 200, '删除模型凭据 (200)');
  const emptyCredentials = await request('GET', `/projects/${projectId}/credentials`);
  check(
    Array.isArray(emptyCredentials.data) && emptyCredentials.data.length === 0,
    '凭据删除后列表为空',
  );

  const graph = {
    nodes: [
      {
        id: 'draft',
        type: 'agent',
        name: '初稿',
        deps: [],
        position: { x: 0, y: 0 },
        outputs: [
          { name: '初稿', glob: 'agent-output.md', required: true },
          { name: '可选截图', glob: '*.png', required: false },
        ],
      },
      {
        id: 'plan',
        type: 'human',
        name: '需求',
        deps: ['draft'],
        assigneeId: adminId,
        position: { x: 0, y: 120 },
        outputs: [{ name: '计划', glob: 'notes/*.md', required: true }],
      },
      {
        id: 'build',
        type: 'agent',
        name: '编码',
        deps: ['plan'],
        position: { x: 0, y: 240 },
        outputs: [{ name: '编码交付物', glob: 'agent-output.md', required: true }],
      },
    ],
  };
  const saved = await request('PUT', `/projects/${projectId}/pipeline`, { graph });
  check(saved.status === 200, `保存流水线 (${saved.status})`);

  const cyclicProject = await request('POST', '/projects', { name: `M1 环校验 ${Date.now()}` });
  const cyclic = await request('PUT', `/projects/${cyclicProject.data?.id}/pipeline`, {
    graph: {
      nodes: [
        { id: 'a', type: 'human', deps: ['b'] },
        { id: 'b', type: 'human', deps: ['a'] },
      ],
    },
  });
  check(cyclic.status === 400, '环依赖被拒绝 (400)');

  const run = await request('POST', `/projects/${projectId}/runs`);
  check(isOk(run.status), `创建运行 (${run.status})`);
  const runId = run.data?.id;
  check(run.data?.state?.nodes?.draft?.status === 'ready', '根智能体节点就绪');

  const conflict = await request('POST', `/projects/${projectId}/runs`);
  check(conflict.status === 409, '同项目并发运行被拒绝 (409)');

  const injection = await request('POST', `/runs/${runId}/events`, {
    type: 'node.done',
    nodeId: 'plan',
  });
  check(injection.status === 400, '通用事件接口拒绝节点生命周期事件 (400)');

  let current = run.data.state;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const fetched = await request('GET', `/runs/${runId}`);
    current = fetched.data?.state ?? current;
    if (current.nodes?.draft?.status === 'done' && current.nodes?.plan?.status === 'ready') break;
    await sleep(500);
  }
  check(current.nodes?.draft?.status === 'done', '根智能体节点自动完成');
  check(current.nodes?.plan?.status === 'ready', '下游人工节点就绪');

  const started = await request('POST', `/runs/${runId}/nodes/plan/start`);
  check(started.data?.state?.nodes?.plan?.status === 'running', '人工节点开始');

  const blockedSubmit = await request('POST', `/runs/${runId}/nodes/plan/submit`, {
    note: '提前提交',
  });
  check(
    blockedSubmit.status === 400 && blockedSubmit.data?.missing?.[0]?.glob === 'notes/*.md',
    '缺少必需输出时不能提交 (400)',
  );

  const written = await request('PUT', `/projects/${projectId}/nodes/plan/file`, {
    path: 'notes/plan.md',
    content: '人工补充说明\n',
  });
  check(written.status === 200, '人工节点工作区可写入文件');

  const submitted = await request('POST', `/runs/${runId}/nodes/plan/submit`, { note: '需求已确认' });
  check(submitted.data?.state?.nodes?.plan?.status === 'done', '人工节点提交完成');
  check(submitted.data?.state?.nodes?.build?.status === 'ready', '下游 agent 节点就绪');

  current = submitted.data.state;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const fetched = await request('GET', `/runs/${runId}`);
    current = fetched.data?.state ?? current;
    if (current.nodes?.build?.status === 'done' && current.status === 'completed') break;
    await sleep(500);
  }
  check(current.nodes?.build?.status === 'done', '第二个智能体节点自动完成');
  check(current.status === 'completed', '运行完成');

  const files = await request('GET', `/projects/${projectId}/nodes/build/files`);
  const outputFile = files.data?.files?.find((file) => file.path === 'agent-output.md');
  check(Boolean(outputFile), 'agent 工作目录生成 agent-output.md');

  const output = await request(
    'GET',
    `/projects/${projectId}/nodes/build/file?path=${encodeURIComponent('agent-output.md')}`,
  );
  check(output.data?.content?.includes('# 编码'), '工作区可读取 agent 交付物');

  const agentWrite = await request('PUT', `/projects/${projectId}/nodes/build/file`, {
    path: 'agent-output.md',
    content: '人工覆盖\n',
  });
  check(agentWrite.status === 403, '智能体节点目录不可写 (403)');

  const missing = await request(
    'GET',
    `/projects/${projectId}/nodes/plan/file?path=${encodeURIComponent('missing.md')}`,
  );
  check(missing.status === 404, '读取不存在的文件返回 404');

  const escape = await request(
    'GET',
    `/projects/${projectId}/nodes/build/file?path=${encodeURIComponent('../../../secret')}`,
  );
  check(escape.status === 400, '路径越界被拒绝 (400)');

  const events = await request('GET', `/runs/${runId}/events`);
  check(Array.isArray(events.data) && events.data.length >= 6, `运行事件完整 (${events.data?.length ?? 0})`);

  const runUsage = await request('GET', `/runs/${runId}/usage`);
  check(
    runUsage.status === 200 && Array.isArray(runUsage.data?.records),
    `运行用量可查询 (${runUsage.status})`,
  );
  const nodeUsage = await request('GET', `/runs/${runId}/nodes/build/usage`);
  check(
    nodeUsage.status === 200 && nodeUsage.data?.nodeId === 'build',
    '节点用量可按节点查询',
  );
  const fakeTranscript = await request('GET', `/runs/${runId}/nodes/build/transcript`);
  check(fakeTranscript.status === 404, 'fake harness 不产生真实 transcript (404)');

  const cancelDone = await request('POST', `/runs/${runId}/nodes/build/cancel`);
  check(cancelDone.status === 400, '已完成节点不可取消 (400)');

  // 取消路径：运行一开始就取消，节点进入 cancelled，再用同一项目新建运行证明单活跃约束已释放。
  const cancelProject = await request('POST', '/projects', { name: `M1 取消 ${Date.now()}` });
  const cancelProjectId = cancelProject.data?.id;
  check(Boolean(cancelProjectId), '创建取消场景项目');
  const cancelSaved = await request('PUT', `/projects/${cancelProjectId}/pipeline`, {
    graph: {
      nodes: [
        {
          id: 'work',
          type: 'agent',
          name: '取消节点',
          deps: [],
          outputs: [{ name: '交付物', glob: 'agent-output.md', required: true }],
        },
      ],
    },
  });
  check(isOk(cancelSaved.status), `保存取消场景流水线 (${cancelSaved.status})`);
  const cancelRun = await request('POST', `/projects/${cancelProjectId}/runs`);
  const cancelRunId = cancelRun.data?.id;
  check(Boolean(cancelRunId), '创建取消场景运行');
  const cancelled = await request('POST', `/runs/${cancelRunId}/events`, { type: 'run.cancel' });
  check(isOk(cancelled.status), `取消运行 (${cancelled.status})`);
  const cancelledView = await request('GET', `/runs/${cancelRunId}`);
  check(cancelledView.data?.status === 'cancelled', '运行状态 cancelled');
  check(
    cancelledView.data?.state?.nodes?.work?.status === 'cancelled',
    '取消后节点状态为 cancelled',
  );
  const afterCancel = await request('POST', `/projects/${cancelProjectId}/runs`);
  check(isOk(afterCancel.status), '取消后可新建运行（单活跃约束已释放）');
  await request('POST', `/runs/${afterCancel.data?.id}/events`, { type: 'run.cancel' });

  const throttleUser = `throttle-${Date.now()}`;
  let lastStatus = 0;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const failed = await request(
      'POST',
      '/auth/login',
      { username: throttleUser, password: 'wrong-password' },
      { auth: false },
    );
    lastStatus = failed.status;
  }
  check(lastStatus === 429, '连续失败登录被限流 (429)');

  const list = await request('GET', '/projects');
  check(list.data?.some((item) => item.id === projectId), '项目列表包含新项目');

  console.log(checker.failures === 0 ? '\nSMOKE OK' : `\nSMOKE FAILED (${checker.failures})`);
  process.exit(checker.failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('SMOKE ERROR', error);
  process.exit(1);
});
