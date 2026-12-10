#!/usr/bin/env node
/**
 * One pi ACP session inside the harness container (issue #3).
 *
 * The API writes /control/execution.json, mounts the node private directory at
 * /work and the pi config at /agent. This process drives the pi-acp adapter
 * over stdio, keeps a transcript, and always writes /control/result.json so the
 * platform can map the node to done/failed with a readable error.
 */
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';

const SESSION_DIR = process.env.COWOKER_SESSION_DIR || '/control';
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || '/agent';
const ADAPTER_PATH =
  process.env.COWOKER_ADAPTER_PATH || '/app/node_modules/pi-acp/dist/index.js';
const PI_COMMAND = process.env.PI_ACP_PI_COMMAND || '/app/bin/pi-cowoker';

const EXECUTION_FILE = path.join(SESSION_DIR, 'execution.json');
const RESULT_FILE = path.join(SESSION_DIR, 'result.json');
const TRANSCRIPT_JSONL = path.join(SESSION_DIR, 'transcript.jsonl');
const TRANSCRIPT_MD = path.join(SESSION_DIR, 'transcript.md');
const HARNESS_LOG = path.join(SESSION_DIR, 'harness.log');

const state = {
  assistant: [],
  thoughts: [],
  tools: new Map(),
  usage: null,
  updates: 0,
  sessionId: null,
  model: null,
  stopReason: null,
};

let activeContext = null;
let activeSessionId = null;
let cancelRequested = false;
let cancelTimer = null;
let finished = false;
const startedAt = new Date().toISOString();
const started = Date.now();

function clip(value, depth = 0) {
  if (typeof value === 'string') {
    return value.length > 4000 ? `${value.slice(0, 4000)}…` : value;
  }
  if (Array.isArray(value)) {
    if (depth > 4) return '[truncated]';
    return value.slice(0, 50).map((item) => clip(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    if (depth > 4) return '[truncated]';
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 50)
        .map(([key, item]) => [key, clip(item, depth + 1)]),
    );
  }
  return value;
}

function record(type, payload = {}) {
  try {
    appendFileSync(
      TRANSCRIPT_JSONL,
      `${JSON.stringify({ ts: new Date().toISOString(), type, ...clip(payload) })}\n`,
      'utf8',
    );
  } catch (error) {
    console.error('[harness] transcript write failed:', error.message);
  }
}

function contentSummary(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(contentSummary).filter(Boolean).join('\n');
  if (content.type === 'text' && typeof content.text === 'string') return content.text;
  if (content.content) return contentSummary(content.content);
  return JSON.stringify(clip(content));
}

/** Older adapters send a number; ACP v1 sends {amount, currency}. */
function costInUsd(cost) {
  if (typeof cost === 'number' && Number.isFinite(cost)) return cost;
  if (cost && typeof cost === 'object' && typeof cost.amount === 'number') {
    const currency = String(cost.currency || 'USD').toUpperCase();
    return currency === 'USD' ? cost.amount : null;
  }
  return null;
}

function handleUpdate(update) {
  if (!update || typeof update !== 'object') return;
  state.updates += 1;

  if (update.sessionUpdate === 'agent_message_chunk') {
    if (update.content?.type === 'text') state.assistant.push(update.content.text);
  } else if (update.sessionUpdate === 'agent_thought_chunk') {
    if (update.content?.type === 'text') state.thoughts.push(update.content.text);
  } else if (update.sessionUpdate === 'tool_call') {
    const id = update.toolCallId || `tool-${state.tools.size + 1}`;
    state.tools.set(id, {
      id,
      title: update.title || id,
      kind: update.kind || null,
      status: update.status || 'pending',
      locations: update.locations || [],
      updates: 0,
      detail: [],
    });
  } else if (update.sessionUpdate === 'tool_call_update') {
    const id = update.toolCallId || `tool-${state.tools.size + 1}`;
    const tool = state.tools.get(id) || {
      id,
      title: id,
      kind: null,
      status: 'pending',
      locations: [],
      updates: 0,
      detail: [],
    };
    tool.updates += 1;
    if (update.title) tool.title = update.title;
    if (update.status) tool.status = update.status;
    if (Array.isArray(update.locations)) tool.locations = update.locations;
    const summary = contentSummary(update.content);
    if (summary) tool.detail.push(summary);
    state.tools.set(id, tool);
  } else if (update.sessionUpdate === 'usage_update') {
    state.usage = {
      tokensUsed: typeof update.used === 'number' ? update.used : null,
      contextSize: typeof update.size === 'number' ? update.size : null,
      costUsd: costInUsd(update.cost),
    };
  }

  record('update', { update });
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function describeError(error) {
  const message = error?.message || String(error);
  const data = error?.data ? `（${JSON.stringify(clip(error.data))}）` : '';
  return `${message}${data}`;
}

function writeTranscript() {
  const lines = [];
  lines.push('# pi 会话 transcript');
  lines.push('');
  lines.push(`- 会话：${state.sessionId ?? '未建立'}`);
  lines.push(`- 模型：${state.model ?? '未选择'}`);
  lines.push(`- 停止原因：${state.stopReason ?? '无'}`);
  if (state.usage) {
    lines.push(
      `- 用量：${state.usage.tokensUsed ?? '?'}/${state.usage.contextSize ?? '?'} tokens` +
        (state.usage.costUsd === null ? '' : `（成本 ${state.usage.costUsd}）`),
    );
  }
  lines.push(`- 工具调用：${state.tools.size}`);
  lines.push(`- 更新事件：${state.updates}`);
  lines.push('');

  lines.push('## 助手输出');
  lines.push(state.assistant.join('').trim() || '[无]');
  lines.push('');

  lines.push('## 思考');
  lines.push(state.thoughts.join('').trim() || '[无]');
  lines.push('');

  lines.push('## 工具调用');
  if (!state.tools.size) {
    lines.push('[无]');
  } else {
    for (const tool of state.tools.values()) {
      lines.push(`### ${tool.title}`);
      lines.push(`- id：${tool.id}`);
      lines.push(`- 类型：${tool.kind ?? '未知'} / 状态：${tool.status}`);
      lines.push(`- 更新：${tool.updates} 次`);
      if (tool.locations?.length) {
        const places = tool.locations
          .map((location) => location.path || location.uri || '')
          .filter(Boolean);
        if (places.length) lines.push(`- 位置：${places.join('、')}`);
      }
      if (tool.detail.length) {
        lines.push('- 详情：');
        lines.push('```');
        lines.push(tool.detail.join('\n').slice(0, 8000));
        lines.push('```');
      }
      lines.push('');
    }
  }

  try {
    writeFileSync(TRANSCRIPT_MD, `${lines.join('\n')}\n`, 'utf8');
  } catch (error) {
    console.error('[harness] transcript.md write failed:', error.message);
  }
}

function writeResult(result) {
  const tmp = path.join(SESSION_DIR, `.result-${process.pid}.json`);
  try {
    writeFileSync(tmp, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
    renameSync(tmp, RESULT_FILE);
  } catch (error) {
    console.error('[harness] result write failed:', error.message);
    // Last resort: write the result synchronously without the rename step.
    try {
      writeFileSync(RESULT_FILE, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
    } catch {}
  }
}

function loadExecution() {
  try {
    return JSON.parse(readFileSync(EXECUTION_FILE, 'utf8'));
  } catch (error) {
    throw new Error(`无法读取 execution.json：${error.message}`);
  }
}

function finish(failure) {
  if (finished) return;
  finished = true;
  if (cancelTimer) clearTimeout(cancelTimer);

  writeTranscript();
  writeResult({
    ok: !failure && !cancelRequested,
    summary:
      failure || cancelRequested
        ? null
        : `pi 会话完成：${state.stopReason || 'end_turn'}`,
    error: cancelRequested ? null : failure,
    stopReason: cancelRequested ? 'cancelled' : state.stopReason,
    sessionId: state.sessionId,
    model: state.model,
    usage: state.usage,
    toolCalls: state.tools.size,
    updates: state.updates,
    startedAt,
    endedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
  });

  process.exit(failure && !cancelRequested ? 1 : 0);
}

/**
 * Docker stop sends SIGTERM. Forward ACP session/cancel, then give the
 * adapter five seconds before exiting ourselves; the daemon kills the
 * container after its own five-second grace.
 */
function requestCancel() {
  if (cancelRequested || finished) return;
  cancelRequested = true;
  record('cancel.requested', { sessionId: state.sessionId });

  if (activeContext && activeSessionId) {
    activeContext
      .notify(methods.agent.session.cancel, { sessionId: activeSessionId })
      .catch((error) => record('cancel.notifyFailed', { error: describeError(error) }));
    cancelTimer = setTimeout(() => finish(null), 5000);
  } else {
    finish(null);
  }
}

process.on('SIGTERM', requestCancel);
process.on('SIGINT', requestCancel);

async function main() {
  const execution = loadExecution();
  if (typeof execution.prompt !== 'string' || !execution.prompt.trim()) {
    throw new Error('execution.json 缺少会话 prompt。');
  }
  const cwd = typeof execution.cwd === 'string' ? execution.cwd : '/work';
  const requestedModel = typeof execution.model === 'string' ? execution.model : null;
  const timeoutMs =
    Number.isFinite(execution.timeoutMs) && execution.timeoutMs > 0
      ? execution.timeoutMs
      : 30 * 60 * 1000;

  const child = spawn(process.execPath, [ADAPTER_PATH], {
    cwd: existsSync(cwd) ? cwd : '/work',
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: AGENT_DIR,
      PI_ACP_PI_COMMAND: PI_COMMAND,
      HOME: process.env.HOME || '/tmp',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  child.stderr.on('data', (chunk) => {
    const text = chunk.toString();
    process.stderr.write(`[adapter] ${text}`);
    try {
      appendFileSync(HARNESS_LOG, text, 'utf8');
    } catch {}
  });
  child.on('error', (error) => {
    record('adapter.error', { error: describeError(error) });
    console.error('[harness] adapter error:', describeError(error));
  });
  child.on('exit', (code, signal) => {
    record('adapter.exit', { code, signal });
    console.error(`[harness] adapter exited code=${code} signal=${signal}`);
  });

  const app = client({ name: 'cowoker-harness' })
    .onNotification(methods.client.session.update, ({ params }) => {
      handleUpdate(params?.update);
    })
    .onRequest(methods.client.session.requestPermission, ({ params }) => {
      record('permission.request', { params });
      const options = params?.options ?? [];
      const allow =
        options.find((option) => option.kind === 'allow_once') ||
        options.find((option) => option.kind === 'allow_always') ||
        options[0];
      if (!allow) return { outcome: { outcome: 'cancelled' } };
      return { outcome: { outcome: 'selected', optionId: allow.optionId } };
    });

  try {
    await app.connectWith(
      ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)),
      async (ctx) => {
        activeContext = ctx;
        const init = await withTimeout(
          ctx.request(methods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
          }),
          30_000,
          'initialize',
        );
        record('session.initialize', { init });

        const session = await withTimeout(
          ctx.buildSession(cwd).start(),
          30_000,
          'session/new',
        );
        state.sessionId = session.sessionId;
        activeSessionId = session.sessionId;
        record('session.start', { sessionId: session.sessionId, cwd });

        const configOptions =
          session.configOptions || session.sessionResponse?.configOptions || null;
        if (requestedModel) {
          if (!configOptions) {
            throw new Error(
              `pi-acp 未暴露模型配置选项，无法应用模型 ${requestedModel}。`,
            );
          }
          await ctx.request(methods.agent.session.setConfigOption, {
            sessionId: session.sessionId,
            configId: 'model',
            value: requestedModel,
          });
          state.model = requestedModel;
          record('model.selected', { model: requestedModel });
        }

        const promptResult = await withTimeout(
          session.prompt(execution.prompt),
          timeoutMs,
          'prompt',
        );
        state.stopReason = promptResult?.stopReason ?? null;
        record('prompt.result', { result: promptResult });
        session.dispose();
        activeSessionId = null;
        activeContext = null;
      },
    );
  } finally {
    child.kill();
  }
}

let failure = null;

try {
  await main();
} catch (error) {
  failure = describeError(error);
  console.error('[harness] session failed:', failure);
}

finish(failure);
