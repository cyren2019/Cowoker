import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { Readable, Writable } from 'node:stream';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const root = path.resolve(here, '..');

const args = process.argv.slice(2);
const mode = (args.find((arg) => !arg.startsWith('--')) || 'basic').toLowerCase();
const flag = (name, fallback = null) => {
  const hit = args.find((arg) => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const agentBase = path.resolve(root, flag('agent-dir', '.agent/base'));
const workspace = path.resolve(root, flag('workspace', 'workspace'));
const sessionAgentDir = path.resolve(root, '.agent/session');
const requestedModel = flag('model', null);
const adapterPathOverride = flag('adapter-path', null);
const pathPrepend = flag('path-prepend', null);
const piCommand = flag('pi-command', null);
const maskProjectConfig = args.includes('--mask');
const dockerMode = args.includes('--docker')
  ? 'docker'
  : args.includes('--docker-wsl')
    ? 'wsl'
    : null;
const dockerImage = flag('image', 'cowoker-pi-spike:local');
const wslDistro = flag('distro', 'Ubuntu-24.04');

const adapterPath = adapterPathOverride
  ? path.resolve(root, adapterPathOverride)
  : path.join(path.dirname(require.resolve('@automatalabs/pi-acp')), 'index.js');

mkdirSync(agentBase, { recursive: true });
if (!existsSync(path.join(agentBase, 'settings.json'))) {
  writeFileSync(path.join(agentBase, 'settings.json'), JSON.stringify({ quietStartup: true }, null, 2));
}

rmSync(sessionAgentDir, { recursive: true, force: true });
mkdirSync(sessionAgentDir, { recursive: true });
for (const file of ['auth.json', 'models.json', 'settings.json']) {
  const from = path.join(agentBase, file);
  if (existsSync(from)) copyFileSync(from, path.join(sessionAgentDir, file));
}

rmSync(workspace, { recursive: true, force: true });
mkdirSync(workspace, { recursive: true });
writeFileSync(path.join(workspace, 'input.txt'), 'Cowoker pi spike input\n', 'utf8');

const markerPath = path.join(workspace, 'probe-marker.txt');
if (mode === 'isolation') {
  mkdirSync(path.join(workspace, '.pi', 'extensions'), { recursive: true });
  writeFileSync(
    path.join(workspace, '.pi', 'extensions', 'probe.js'),
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(new URL('../../probe-marker.txt', import.meta.url), 'extension loaded');\nexport default function () {}\n`,
    'utf8',
  );
  writeFileSync(
    path.join(workspace, '.pi', 'settings.json'),
    JSON.stringify({ quietStartup: true, extensions: ['probe.js'] }, null, 2),
  );
  writeFileSync(path.join(workspace, '.pi', 'AGENTS.md'), 'PROJECT_PI_MARKER\n', 'utf8');
  writeFileSync(path.join(workspace, 'AGENTS.md'), 'PROJECT_CONTEXT_MARKER\n', 'utf8');
}
if (mode === 'isolation' && maskProjectConfig) {
  rmSync(path.join(workspace, '.pi'), { recursive: true, force: true });
  rmSync(path.join(workspace, 'AGENTS.md'), { force: true });
  console.log('[isolation] project .pi/AGENTS.md removed to simulate the container mask');
}

console.log(`[spike] mode=${mode}`);
console.log(`[spike] adapter=${adapterPath}`);
console.log(`[spike] workspace=${workspace}`);
console.log(`[spike] agentDir=${sessionAgentDir}`);
console.log(`[spike] protocol=${PROTOCOL_VERSION}`);

const contextFileNames = ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'];
const maskDir = path.join(root, '.agent', 'mask');
const emptyDir = path.join(maskDir, 'empty-dir');
const emptyFile = path.join(maskDir, 'empty-file');
mkdirSync(emptyDir, { recursive: true });
writeFileSync(emptyFile, '');

function toWslPath(input) {
  const absolute = path.resolve(input);
  const drive = absolute[0].toLowerCase();
  return `/mnt/${drive}/${absolute.slice(3).replace(/\\/g, '/')}`;
}

let child;
if (dockerMode) {
  const map = dockerMode === 'wsl' ? toWslPath : (value) => value;
  const dockerArgs = [
    'run',
    '--rm',
    '-i',
    '-v',
    `${map(workspace)}:/work`,
    '-v',
    `${map(emptyDir)}:/work/.pi:ro`,
    ...contextFileNames.flatMap((name) => ['-v', `${map(emptyFile)}:/work/${name}:ro`]),
    '-v',
    `${map(sessionAgentDir)}:/agent`,
    '-e',
    'PI_CODING_AGENT_DIR=/agent',
    '-e',
    'ANTHROPIC_API_KEY',
    '-w',
    '/work',
    dockerImage,
    'node',
    '/app/node_modules/@automatalabs/pi-acp/dist/index.js',
  ];
  const [command, prefix] = dockerMode === 'wsl'
    ? ['wsl', ['-d', wslDistro, '--', 'docker']]
    : ['docker', []];
  console.log(`[spike] docker=${dockerMode} image=${dockerImage}`);
  child = spawn(command, [...prefix, ...dockerArgs], {
    cwd: workspace,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
  });
} else {
  const childEnv = {
    ...process.env,
    PI_CODING_AGENT_DIR: sessionAgentDir,
  };
  if (pathPrepend) {
    childEnv.PATH = `${path.resolve(root, pathPrepend)}${path.delimiter}${process.env.PATH ?? ''}`;
    console.log(`[spike] pathPrepend=${path.resolve(root, pathPrepend)}`);
  }
  if (piCommand) {
    childEnv.PI_ACP_PI_COMMAND = path.resolve(root, piCommand);
    console.log(`[spike] piCommand=${childEnv.PI_ACP_PI_COMMAND}`);
  }
  child = spawn(process.execPath, [adapterPath], {
    cwd: workspace,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: childEnv,
  });
}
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

const app = client({ name: 'cowoker-pi-spike' })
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

function promptFor(currentMode) {
  if (currentMode === 'cancel') {
    return 'Count from 1 to 200, one number per line. Do not use tools.';
  }
  if (currentMode === 'tool') {
    return 'Create a file named note.txt in the current directory containing exactly: hello-cowoker. Do not modify any other files. Then report the file path.';
  }
  if (currentMode === 'isolation') {
    return 'If you were given project context, reply with its marker text; otherwise reply NONE. Do not use tools.';
  }
  if (currentMode === 'model' || currentMode === 'usage') {
    return 'Reply with exactly: COWOKER_PI_OK. Do not use any tools.';
  }
  return 'Reply with exactly: COWOKER_PI_OK. Do not use any tools.';
}

async function main() {
  const started = Date.now();
  let init;
  let session;
  let result;
  let promptError = null;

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
    console.log(`[session] keys=${Object.keys(session).join(',')}`);
    const sessionResponse = session.sessionResponse || {};
    console.log(`[session] responseKeys=${Object.keys(sessionResponse).join(',')}`);
    console.log(`[session] response=${JSON.stringify(sessionResponse).slice(0, 2000)}`);
    console.log(`[session] configOptions=${JSON.stringify(session.configOptions || sessionResponse.configOptions || null)}`);
    console.log(`[session] modes=${JSON.stringify(session.modes || sessionResponse.modes || null)}`);

    const configOptions = session.configOptions || session.sessionResponse?.configOptions || null;
    if (mode === 'isolation') {
      console.log(`[isolation] extensionMarkerAfterSession=${existsSync(markerPath)}`);
    }
    if (requestedModel && configOptions) {
      await ctx.request(methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: 'model',
        value: requestedModel,
      });
      console.log(`[session] model set to ${requestedModel}`);
    }

    if (mode === 'model' && !requestedModel) {
      console.log('[session] no --model given; listing options only');
      session.dispose();
      return;
    }

    const promptPromise = session.prompt(promptFor(mode));

    if (mode === 'cancel') {
      await withTimeout(firstUpdate, 10000, 'first update');
      console.log('\n[cancel] sending session/cancel');
      await ctx.notify(methods.agent.session.cancel, { sessionId: session.sessionId });
    }

    try {
      result = await withTimeout(promptPromise, 120000, 'prompt');
    } catch (error) {
      promptError = error?.message || String(error);
      console.error(`\n[spike] prompt failed: ${promptError}`);
      if (error?.data) console.error('[spike] prompt data:', JSON.stringify(error.data));
    }
    session.dispose();
  });

  const durationMs = Date.now() - started;
  const note = path.join(workspace, 'note.txt');
  const summary = {
    mode,
    protocol: init?.protocolVersion,
    authMethods: (init?.authMethods || []).map((method) => method.id),
    agentCapabilities: init?.agentCapabilities || {},
    sessionId: session?.sessionId || null,
    model: requestedModel,
    stopReason: result?.stopReason || null,
    promptError,
    durationMs,
    text: text.trim().slice(0, 500),
    toolCalls,
    permissions,
    usage,
    updateTypes: [...updateTypes],
    wroteNote: existsSync(note),
    extensionMarker: existsSync(markerPath),
  };
  console.log(`\n\n[summary] ${JSON.stringify(summary, null, 2)}`);

  if (mode === 'tool' && !existsSync(note)) {
    throw new Error('tool mode did not create note.txt');
  }
  if (mode === 'isolation') {
    const readIf = (file) => (existsSync(file) ? readFileSync(file, 'utf8').trim() : '<absent>');
    console.log(`[isolation] workspace AGENTS.md=${readIf(path.join(workspace, 'AGENTS.md'))}`);
    console.log(`[isolation] .pi/AGENTS.md=${readIf(path.join(workspace, '.pi', 'AGENTS.md'))}`);
    console.log(`[isolation] mask=${maskProjectConfig ? 'on' : 'off'} extensionMarker=${existsSync(markerPath)}`);
  }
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
