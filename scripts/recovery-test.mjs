#!/usr/bin/env node
// 重启恢复验证：智能体节点运行中重启 API，恢复后应重排并继续完成。
// fake 模式用法：FAKE_HARNESS_DELAY_MS=10000 重启 API 后，
//   ADMIN_PASSWORD=... RESTART_CMD="wsl -d Ubuntu-26.04 -- docker restart infra-api-1" \
//   API_BASE=http://127.0.0.1:8080/api npm run recovery
// 真实 pi 模式再加 RECOVERY_CREDENTIAL（项目模型凭据，不会打印）与可选
//   RECOVERY_MODEL；脚本会建角色卡并给智能体节点绑定输出声明。
import { execSync } from 'node:child_process';
import { createApiClient, createChecker, isOk, sleep } from './lib/api.mjs';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:3001/api';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const RECOVERY_CREDENTIAL = process.env.RECOVERY_CREDENTIAL;
const RECOVERY_MODEL = process.env.RECOVERY_MODEL ?? 'deepseek/deepseek-flash';
if (!ADMIN_PASSWORD) {
  console.error('请设置 ADMIN_PASSWORD');
  process.exit(1);
}

const { request } = createApiClient(BASE);
const checker = createChecker();
const { check } = checker;

async function main() {
  const login = await request('POST', '/auth/login', {
    username: 'admin',
    password: ADMIN_PASSWORD,
  });
  check(isOk(login.status), '登录成功');
  const adminId = login.data?.id;

  const project = await request('POST', '/projects', {
    name: `恢复验证 ${new Date().toISOString()}`,
    description: 'recovery',
  });
  const projectId = project.data?.id;
  check(Boolean(projectId), '创建项目');

  // A real pi node needs a bound role card and a project credential. In fake
  // mode both are optional, so this block only runs when a secret is supplied.
  let roleCardVersionId;
  if (RECOVERY_CREDENTIAL) {
    const provider = RECOVERY_MODEL.split('/')[0];
    const credential = await request('PUT', `/projects/${projectId}/credentials/${provider}`, {
      secret: RECOVERY_CREDENTIAL,
      format: 'api_key',
    });
    check(isOk(credential.status), `保存 ${provider} 凭据 (${credential.status})`);
    const card = await request('POST', '/role-cards', {
      name: `恢复验证 ${Date.now()}`,
      goal: '完成恢复验证任务',
      agentProfile: {
        harness: 'pi',
        model: RECOVERY_MODEL,
        prompt: '写入工作目录下的 agent-output.md，第一行以 # 开头。',
      },
    });
    roleCardVersionId = card.data?.version?.id;
    check(Boolean(roleCardVersionId), `创建恢复验证角色卡 (${card.status})`);
  }

  const graph = {
    nodes: [
      { id: 'plan', type: 'human', name: '需求', deps: [], assigneeId: adminId },
      {
        id: 'build',
        type: 'agent',
        name: '编码',
        deps: ['plan'],
        roleCardVersionId,
        outputs: [{ name: '交付物', glob: 'agent-output.md', required: true }],
      },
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

  console.log(checker.failures === 0 ? '\nRECOVERY OK' : `\nRECOVERY FAILED (${checker.failures})`);
  process.exit(checker.failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('RECOVERY ERROR', error);
  process.exit(1);
});
