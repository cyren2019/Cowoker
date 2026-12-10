import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const runner = path.resolve(here, '../src/session-runner.mjs');
const fakeAdapter = path.resolve(here, 'fake-adapter.mjs');

function makeSession() {
  const root = mkdtempSync(path.join(tmpdir(), 'cowoker-harness-test-'));
  const control = path.join(root, 'control');
  const work = path.join(root, 'work');
  const agent = path.join(root, 'agent');
  mkdirSync(control, { recursive: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(agent, { recursive: true });
  return { root, control, work, agent };
}

function runSession(control, agent) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [runner], {
      env: {
        ...process.env,
        COWOKER_SESSION_DIR: control,
        COWOKER_ADAPTER_PATH: fakeAdapter,
        PI_CODING_AGENT_DIR: agent,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`session runner timed out\n${stderr}`));
    }, 20_000);
    child.on('error', reject);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });
}

test('writes result, transcript and the agent artifact for a completed session', async () => {
  const session = makeSession();
  try {
    writeFileSync(
      path.join(session.control, 'execution.json'),
      JSON.stringify({
        prompt: '写一个 note.txt',
        model: 'deepseek/deepseek-flash',
        cwd: session.work,
        timeoutMs: 15_000,
      }),
      'utf8',
    );

    const { code, stderr } = await runSession(session.control, session.agent);

    assert.equal(code, 0, stderr);
    const result = JSON.parse(readFileSync(path.join(session.control, 'result.json'), 'utf8'));
    assert.equal(result.ok, true);
    assert.equal(result.stopReason, 'end_turn');
    assert.equal(result.sessionId, 's1');
    assert.equal(result.model, 'deepseek/deepseek-flash');
    assert.deepEqual(result.usage, {
      tokensUsed: 321,
      contextSize: 128000,
      costUsd: 0.01,
    });
    assert.equal(result.toolCalls, 1);

    const transcript = readFileSync(path.join(session.control, 'transcript.md'), 'utf8');
    assert.match(transcript, /COWOKER_PI_OK/);
    assert.match(transcript, /### write note\.txt/);
    assert.match(transcript, /状态：completed/);

    assert.equal(
      readFileSync(path.join(session.work, 'note.txt'), 'utf8'),
      'model=deepseek/deepseek-flash\n',
    );
  } finally {
    rmSync(session.root, { recursive: true, force: true });
  }
});

test('writes a readable result when the session cannot start', async () => {
  const session = makeSession();
  try {
    const { code } = await runSession(session.control, session.agent);

    assert.equal(code, 1);
    const result = JSON.parse(readFileSync(path.join(session.control, 'result.json'), 'utf8'));
    assert.equal(result.ok, false);
    assert.match(result.error, /execution\.json/);
    assert.equal(existsSync(path.join(session.control, 'transcript.md')), true);
    assert.equal(existsSync(path.join(session.control, 'transcript.jsonl')), false);
  } finally {
    rmSync(session.root, { recursive: true, force: true });
  }
});

test(
  'sends session/cancel and exits within the grace period on SIGTERM',
  { skip: process.platform === 'win32' ? 'Windows kill() terminates without a catchable signal' : false },
  async () => {
  const session = makeSession();
  let child;
  try {
    writeFileSync(
      path.join(session.control, 'execution.json'),
      JSON.stringify({
        prompt: 'SLOW：开始后等待取消',
        model: 'deepseek/deepseek-flash',
        cwd: session.work,
        timeoutMs: 60_000,
      }),
      'utf8',
    );

    child = spawn(process.execPath, [runner], {
      env: {
        ...process.env,
        COWOKER_SESSION_DIR: session.control,
        COWOKER_ADAPTER_PATH: fakeAdapter,
        PI_CODING_AGENT_DIR: session.agent,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const exited = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code) => resolve(code));
    });

    const transcript = path.join(session.control, 'transcript.jsonl');
    let started = false;
    for (let i = 0; i < 100; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (existsSync(transcript) && readFileSync(transcript, 'utf8').includes('session.start')) {
        started = true;
        break;
      }
    }
    assert.equal(started, true, `session did not start\n${stderr}`);

    child.kill('SIGTERM');
    const code = await Promise.race([
      exited,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`runner did not exit\n${stderr}`)), 6_000),
      ),
    ]);

    assert.equal(code, 0);
    const result = JSON.parse(readFileSync(path.join(session.control, 'result.json'), 'utf8'));
    assert.equal(result.ok, false);
    assert.equal(result.stopReason, 'cancelled');
  } finally {
    child?.kill('SIGKILL');
    rmSync(session.root, { recursive: true, force: true });
  }
});
