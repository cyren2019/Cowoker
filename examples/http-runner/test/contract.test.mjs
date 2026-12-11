import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createRunnerServer } from '../server.mjs';

const TOKEN = 'example-runner-test-token';

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function startRunner(options = {}) {
  const runner = createRunnerServer({ token: TOKEN, log: () => {}, ...options });
  const address = await runner.listen();
  return {
    ...runner,
    ...address,
    async stop() {
      runner.close();
    },
  };
}

function submit(url, input, token = TOKEN) {
  return fetch(`${url}/operations/report`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(input),
  });
}

function artifactUrl(runnerUrl, artifact) {
  return new URL(artifact.url, runnerUrl);
}

test('同步提交返回 200、确定性产物与 SHA-256', async () => {
  const runner = await startRunner();
  try {
    const response = await submit(runner.url, { label: '同步示例', mode: 'sync' });
    assert.equal(response.status, 200);

    const payload = await response.json();
    assert.equal(payload.result.ok, true);
    assert.equal(payload.result.label, '同步示例');
    assert.equal(payload.result.mode, 'sync');
    assert.equal(payload.artifacts.length, 1);

    const [artifact] = payload.artifacts;
    assert.equal(artifact.path, 'results/report.json');
    assert.match(artifact.sha256, /^[0-9a-f]{64}$/);
    assert.ok(artifact.size > 0);

    const download = await fetch(artifactUrl(runner.url, artifact));
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('x-artifact-sha256'), artifact.sha256);
    assert.equal(download.headers.get('x-artifact-path'), 'results/report.json');

    const bytes = Buffer.from(await download.arrayBuffer());
    assert.equal(sha256(bytes), artifact.sha256);
    assert.equal(bytes.length, artifact.size);

    const body = JSON.parse(bytes.toString('utf8'));
    assert.deepEqual(body, payload.result);
  } finally {
    await runner.stop();
  }
});

test('缺少或错误的 Bearer token 被拒绝', async () => {
  const runner = await startRunner();
  try {
    const missing = await submit(runner.url, { label: '无 token' }, null);
    assert.equal(missing.status, 401);
    assert.match((await missing.json()).error, /未授权/);

    const wrong = await submit(runner.url, { label: '错误 token' }, 'not-the-token');
    assert.equal(wrong.status, 401);
    assert.match((await wrong.json()).error, /未授权/);
  } finally {
    await runner.stop();
  }
});

test('产物下载需要 token，并提供 SHA-256 sidecar', async () => {
  const runner = await startRunner();
  try {
    const payload = await (await submit(runner.url, { label: '产物鉴权' })).json();
    const [artifact] = payload.artifacts;

    const unsigned = artifactUrl(runner.url, artifact);
    unsigned.searchParams.delete('token');
    const denied = await fetch(unsigned);
    assert.equal(denied.status, 401);

    const wrongToken = artifactUrl(runner.url, artifact);
    wrongToken.searchParams.set('token', 'wrong');
    assert.equal((await fetch(wrongToken)).status, 401);

    const signed = artifactUrl(runner.url, artifact);
    const sidecarUrl = new URL(signed);
    sidecarUrl.pathname += '.sha256';
    const sidecar = await fetch(sidecarUrl);
    assert.equal(sidecar.status, 200);
    assert.equal((await sidecar.text()).trim(), artifact.sha256);

    const headerOnly = await fetch(signed);
    assert.equal(headerOnly.headers.get('x-artifact-sha256'), artifact.sha256);
  } finally {
    await runner.stop();
  }
});

async function pollUntilSettled(url, jobId, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    const response = await fetch(`${url}/jobs/${jobId}`);
    assert.equal(response.status, 200);
    last = await response.json();
    if (last.status !== 'running') return last;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`作业在 ${timeoutMs}ms 内未结束：${JSON.stringify(last)}`);
}

test('异步作业 202 → 轮询 running → completed 并下载产物', async () => {
  const runner = await startRunner();
  try {
    const accepted = await submit(runner.url, {
      label: '异步示例',
      mode: 'async',
      delayMs: 120,
    });
    assert.equal(accepted.status, 202);
    const { jobId } = await accepted.json();
    assert.match(jobId, /^job-/);

    const first = await (await fetch(`${runner.url}/jobs/${jobId}`)).json();
    assert.equal(first.status, 'running');

    const settled = await pollUntilSettled(runner.url, jobId);
    assert.equal(settled.status, 'completed');
    assert.equal(settled.result.mode, 'async');
    assert.equal(settled.result.jobId, jobId);
    assert.equal(settled.result.label, '异步示例');

    const [artifact] = settled.artifacts;
    const bytes = Buffer.from(
      await (await fetch(artifactUrl(runner.url, artifact))).arrayBuffer(),
    );
    assert.equal(sha256(bytes), artifact.sha256);
    assert.deepEqual(JSON.parse(bytes.toString('utf8')), settled.result);
  } finally {
    await runner.stop();
  }
});

test('DELETE 取消运行中的异步作业且幂等', async () => {
  const runner = await startRunner();
  try {
    const accepted = await submit(runner.url, {
      label: '取消示例',
      mode: 'async',
      delayMs: 5000,
    });
    const { jobId } = await accepted.json();

    const deleted = await fetch(`${runner.url}/jobs/${jobId}`, { method: 'DELETE' });
    assert.equal(deleted.status, 204);

    const afterCancel = await (await fetch(`${runner.url}/jobs/${jobId}`)).json();
    assert.equal(afterCancel.status, 'failed');
    assert.match(afterCancel.error, /取消/);

    const again = await fetch(`${runner.url}/jobs/${jobId}`, { method: 'DELETE' });
    assert.equal(again.status, 204);

    const unknown = await fetch(`${runner.url}/jobs/does-not-exist`, { method: 'DELETE' });
    assert.equal(unknown.status, 404);
  } finally {
    await runner.stop();
  }
});

test('runner 侧作业超时给出可读错误', async () => {
  const runner = await startRunner({ jobTimeoutMs: 60 });
  try {
    const accepted = await submit(runner.url, {
      label: '超时示例',
      mode: 'async',
      delayMs: 5000,
    });
    const { jobId } = await accepted.json();
    await new Promise((resolve) => setTimeout(resolve, 100));

    const settled = await (await fetch(`${runner.url}/jobs/${jobId}`)).json();
    assert.equal(settled.status, 'failed');
    assert.match(settled.error, /超时/);
  } finally {
    await runner.stop();
  }
});

test('失败模式在同步与异步下都返回可读原因', async () => {
  const runner = await startRunner();
  try {
    const sync = await submit(runner.url, { label: '失败', mode: 'sync', fail: true });
    assert.equal(sync.status, 500);
    assert.match((await sync.json()).error, /模拟作业失败/);

    const accepted = await submit(runner.url, {
      label: '失败',
      mode: 'async',
      delayMs: 20,
      fail: true,
    });
    const { jobId } = await accepted.json();
    const settled = await pollUntilSettled(runner.url, jobId);
    assert.equal(settled.status, 'failed');
    assert.match(settled.error, /模拟作业失败/);
  } finally {
    await runner.stop();
  }
});

test('非法输入返回 400 与中文原因', async () => {
  const runner = await startRunner();
  try {
    const badMode = await submit(runner.url, { label: 'x', mode: 'later' });
    assert.equal(badMode.status, 400);
    assert.match((await badMode.json()).error, /mode/);

    const badLabel = await submit(runner.url, { label: '', mode: 'sync' });
    assert.equal(badLabel.status, 400);
    assert.match((await badLabel.json()).error, /label/);

    const badDelay = await submit(runner.url, { label: 'x', mode: 'async', delayMs: 999_999 });
    assert.equal(badDelay.status, 400);
    assert.match((await badDelay.json()).error, /delayMs/);

    const notJson = await fetch(`${runner.url}/operations/report`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(notJson.status, 400);
    assert.match((await notJson.json()).error, /json/i);
  } finally {
    await runner.stop();
  }
});

test('省略 delayMs 时使用 runner 的异步默认延迟', async () => {
  const runner = await startRunner({ asyncDelayMs: 40 });
  try {
    const accepted = await submit(runner.url, { label: '默认延迟', mode: 'async' });
    assert.equal(accepted.status, 202);
    const { jobId } = await accepted.json();
    const settled = await pollUntilSettled(runner.url, jobId);
    assert.equal(settled.status, 'completed');
    assert.equal(settled.result.delayMs, 40);
  } finally {
    await runner.stop();
  }
});

test('请求日志可读', async () => {
  const logs = [];
  const runner = await startRunner({ log: (message) => logs.push(message) });
  try {
    const payload = await (await submit(runner.url, { label: '日志', mode: 'sync' })).json();
    await fetch(artifactUrl(runner.url, payload.artifacts[0]));
    assert.ok(logs.some((line) => /POST \/operations\/report 200/.test(line)));
    assert.ok(logs.some((line) => /sha256=/.test(line)));
  } finally {
    await runner.stop();
  }
});