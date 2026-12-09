import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { Readable, Writable } from 'node:stream';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const workspace = path.join(here, '..', 'workspace');
mkdirSync(workspace, { recursive: true });
writeFileSync(path.join(workspace, 'README.md'), '# ACP spike workspace\n', 'utf8');

const mode = (process.argv[2] || 'basic').toLowerCase();
const adapterPkg = require.resolve('@agentclientprotocol/claude-agent-acp/package.json');
const adapterPath = path.join(path.dirname(adapterPkg), 'dist', 'index.js');

console.log(`[spike] mode=${mode}`);
console.log(`[spike] adapter=${adapterPath}`);
console.log(`[spike] cwd=${workspace}`);
console.log(`[spike] protocol=${PROTOCOL_VERSION}`);

const child = spawn(process.execPath, [adapterPath], {
  cwd: workspace,
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, ACP_LOG_LEVEL: process.env.ACP_LOG_LEVEL || 'warn' },
});
child.stderr.on('data', (chunk) => process.stderr.write(`[adapter] ${chunk}`));
child.on('exit', (code, signal) => console.log(`[adapter] exit code=${code} signal=${signal}`));

const stream = ndJsonStream(
  Writable.toWeb(child.stdin),
  Readable.toWeb(child.stdout),
);

let text = '';
let toolCalls = 0;
let permissions = 0;
let usage = null;
const updateTypes = new Set();
let resolveFirstUpdate;
const firstUpdate = new Promise((resolve) => { resolveFirstUpdate = resolve; });
const markFirstUpdate = () => {
  if (resolveFirstUpdate) {
    resolveFirstUpdate();
    resolveFirstUpdate = null;
  }
};

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const app = client({ name: 'cowoker-acp-spike' })
  .onNotification(methods.client.session.update, ({ params }) => {
    const update = params.update;
    updateTypes.add(update.sessionUpdate);

    if (update.sessionUpdate === 'agent_message_chunk') {
      if (update.content?.type === 'text') {
        text += update.content.text;
        process.stdout.write(update.content.text);
      }
      markFirstUpdate();
    } else if (update.sessionUpdate === 'tool_call') {
      toolCalls += 1;
      console.log(`\n[tool_call] ${update.title || update.toolCallId || '?'} kind=${update.kind || '?'} status=${update.status || '?'}`);
      markFirstUpdate();
    } else if (update.sessionUpdate === 'tool_call_update') {
      // Counted via updateTypes; keep stdout readable.
    } else if (update.sessionUpdate === 'usage_update') {
      usage = {
        used: update.used,
        size: update.size,
        cost: update.cost || null,
      };
      console.log(`\n[usage] ${update.used}/${update.size} tokens${update.cost ? ` cost=${JSON.stringify(update.cost)}` : ''}`);
      markFirstUpdate();
    } else {
      console.log(`\n[update] ${update.sessionUpdate}`);
      markFirstUpdate();
    }
  })
  .onRequest(methods.client.session.requestPermission, ({ params }) => {
    permissions += 1;
    const allow = params.options.find((option) => option.kind === 'allow_once')
      || params.options.find((option) => option.kind === 'allow_always')
      || params.options[0];
    const title = params.toolCall?.title || params.toolCall?.toolCallId || 'tool';
    console.log(`\n[permission] ${title} -> ${allow ? allow.name : 'none'} (${params.options.length} options)`);
    if (!allow) return { outcome: { outcome: 'cancelled' } };
    return { outcome: { outcome: 'selected', optionId: allow.optionId } };
  });

function promptFor(mode) {
  if (mode === 'cancel') {
    return 'Count from 1 to 200, one number per line. Do not use tools.';
  }
  if (mode === 'permission') {
    return 'Create a file named note.txt in the current directory containing exactly: hello-cowoker. Do not modify any other files. Then report the file path.';
  }
  return 'Reply with exactly: COWOKER_ACP_OK. Do not use any tools.';
}

async function main() {
  const started = Date.now();
  let init;
  let session;
  let result;

  await app.connectWith(stream, async (ctx) => {
    init = await withTimeout(
      ctx.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      }),
      30000,
      'initialize',
    );

    console.log(`\n[init] protocol=${init.protocolVersion} auth=${(init.authMethods || []).map((method) => method.id).join(',') || 'none'}`);
    console.log(`[init] capabilities=${JSON.stringify(init.agentCapabilities || {})}`);

    session = await withTimeout(ctx.buildSession(workspace).start(), 30000, 'session/new');
    console.log(`[session] id=${session.sessionId}`);
    if (session.modes) console.log(`[session] modes=${JSON.stringify(session.modes)}`);

    if (mode === 'permission') {
      await ctx.request(methods.agent.session.setMode, {
        sessionId: session.sessionId,
        modeId: 'default',
      });
      console.log('[session] mode=default (permission requests enabled)');
    }

    const promptPromise = session.prompt(promptFor(mode));

    if (mode === 'cancel') {
      await withTimeout(firstUpdate, 10000, 'first update');
      console.log('\n[cancel] sending session/cancel');
      await ctx.notify(methods.agent.session.cancel, { sessionId: session.sessionId });
    }

    result = await withTimeout(promptPromise, 120000, 'prompt');
    session.dispose();
  });

  const durationMs = Date.now() - started;
  const summary = {
    mode,
    protocol: init?.protocolVersion,
    authMethods: (init?.authMethods || []).map((method) => method.id),
    agentCapabilities: init?.agentCapabilities || {},
    sessionId: session?.sessionId || null,
    modes: session?.modes || null,
    stopReason: result?.stopReason || null,
    durationMs,
    text: text.trim().slice(0, 500),
    toolCalls,
    permissions,
    usage,
    updateTypes: [...updateTypes],
  };
  console.log(`\n\n[summary] ${JSON.stringify(summary, null, 2)}`);
}

main()
  .catch((error) => {
    console.error('\n[spike] failed:', error?.message || error);
    if (error?.code) console.error('[spike] code:', error.code);
    if (error?.data) console.error('[spike] data:', JSON.stringify(error.data));
    process.exitCode = 1;
  })
  .finally(() => {
    child.kill();
  });
