#!/usr/bin/env node
// 重启恢复验证：智能体节点运行中重启 API，恢复后应重排并继续完成。
// 用法：FAKE_HARNESS_DELAY_MS=10000 重启 API 后，
//   ADMIN_PASSWORD=... RESTART_CMD="wsl -d Ubuntu-26.04 -- docker restart infra-api-1" \
//   API_BASE=http://127.0.0.1:8080/api node scripts/recovery-test.mjs
import { execSync } from 'node:child_process';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:3001/api';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  console.error('请设置 ADMIN_PASSWORD');
  process.exit(1);
}

let cookie = '';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(method, path, body) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  const response = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setCookies = response.headers.getSetCookie?.() ?? [];
  if (setCookies.length) cookie = setCookies.map((item) => item.split(';')[0]).join('; ');
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: response.status, data };
}

let failures = 0;
function check(condition, message) {
  if (condition) console.log(`PASS ${message}`);
  else {
    failures += 1;
    console.error(`FAIL ${message}`);
  }
}

async function main() {
  const login = await request('POST', '/auth/login', {
    username: 'admin',
    password: ADMIN_PASSWORD,
  });
  check(login.status === 201 || login.status === 200, '登录成功');
  const adminId = login.data?.id;

  const project = await request('POST', '/projects', {
    name: `恢复验证 ${new Date().toISOString()}`,
    description: 'recovery',
  });
  const projectId = project.data?.id;
  check(Boolean(projectId), '创建项目');

  const graph = {
    nodes: [
      { id: 'plan', type: 'human', name: '需求', deps: [], assigneeId: adminId },
      { id: 'build', type: 'agent', name: '编码', deps: ['plan'] },
      { id: 'review', type: 'human', name: '验收', deps: ['build'], assigneeId: adminId },
    ],
  };
  const saved = await request('PUT', `/projects/${projectId}/pipeline`, { graph });
  check(saved.status === 200, '保存流水线');

  const run = await request('POST', `/projects/${projectId}/runs`);
  const runId = run.data?.id;
  check(Boolean(runId), '创建运行');
  await request('POST', `/runs/${runId}/nodes/plan/start`);
  await request('POST', `/runs/${runId}/nodes/plan/submit`, { note: 'ok' });

  let running = false;
  for (let i = 0; i < 150; i += 1) {
    const current = await request('GET', `/runs/${runId}`);
    if (current.data?.state?.nodes?.build?.status === 'running') {
      running = true;
      break;
    }
    await sleep(100);
  }
  check(running, '智能体节点进入 running');

  if (!process.env.RESTART_CMD) {
    console.log(`未设置 RESTART_CMD，运行 ${runId} 正处于 running；请手动重启 API 后再次运行本脚本。`);
    process.exit(running ? 0 : 1);
  }
  console.log(`执行重启命令：${process.env.RESTART_CMD}`);
  execSync(process.env.RESTART_CMD, { stdio: 'inherit', shell: true });

  let recovered = null;
  for (let i = 0; i < 120; i += 1) {
    try {
      const current = await request('GET', `/runs/${runId}`);
      if (
        current.status === 200 &&
        current.data?.state?.nodes?.build?.status === 'done' &&
        current.data?.state?.nodes?.review?.status === 'ready'
      ) {
        recovered = current.data;
        break;
      }
    } catch {
      // API 重启期间允许连接失败
    }
    await sleep(500);
  }
  check(Boolean(recovered), '重启后中断的智能体节点被重排并完成');

  const events = await request('GET', `/runs/${runId}/events`);
  const types = new Set((events.data ?? []).map((item) => item.event?.type));
  check(types.has('node.fail'), '恢复过程留下 node.fail 事件');
  check(types.has('node.retry'), '恢复过程留下 node.retry 事件');

  if (recovered) {
    await request('POST', `/runs/${runId}/nodes/review/start`);
    const done = await request('POST', `/runs/${runId}/nodes/review/submit`, { note: '恢复通过' });
    check(done.data?.state?.status === 'completed', '恢复后运行可继续完成');
  }

  console.log(failures === 0 ? '\nRECOVERY OK' : `\nRECOVERY FAILED (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('RECOVERY ERROR', error);
  process.exit(1);
});
