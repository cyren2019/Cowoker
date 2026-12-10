/**
 * Minimal ACP agent for testing the harness session runner without pi,
 * Docker or model credentials. It emits one text chunk, one aggregated tool
 * call, a usage update, and writes a file into the session cwd.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { agent, methods, ndJsonStream } from '@agentclientprotocol/sdk';

const sessions = new Map();
const pending = new Map();
const modelOptions = [
  {
    id: 'model',
    name: 'Model',
    type: 'select',
    currentValue: 'deepseek/deepseek-flash',
    options: [{ value: 'deepseek/deepseek-flash', name: 'DeepSeek Flash' }],
  },
];

agent({ name: 'fake-pi' })
  .onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion,
    agentCapabilities: {},
  }))
  .onRequest(methods.agent.session.new, ({ params }) => {
    sessions.set('s1', { cwd: params.cwd, model: null });
    return { sessionId: 's1', configOptions: modelOptions };
  })
  .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
    const session = sessions.get(params.sessionId);
    session.model = params.value;
    return { configOptions: modelOptions };
  })
  .onNotification(methods.agent.session.cancel, ({ params }) => {
    const entry = pending.get(params.sessionId);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(params.sessionId);
    entry.resolve({ stopReason: 'cancelled' });
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const sessionId = params.sessionId;
    const session = sessions.get(sessionId);
    await client.notify(methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'COWOKER_PI_OK' },
      },
    });
    await client.notify(methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'write note.txt',
        kind: 'edit',
        status: 'pending',
        locations: [{ path: '/work/note.txt' }],
      },
    });
    await client.notify(methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 't1',
        status: 'completed',
        content: [
          { type: 'content', content: { type: 'text', text: 'created note.txt' } },
        ],
      },
    });
    await client.notify(methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: 'usage_update',
        used: 321,
        size: 128000,
        cost: { amount: 0.01, currency: 'USD' },
      },
    });
    if (JSON.stringify(params.prompt).includes('SLOW')) {
      return await new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(sessionId);
          resolve({ stopReason: 'cancelled' });
        }, 30_000);
        pending.set(sessionId, { resolve, timer });
      });
    }
    writeFileSync(path.join(session.cwd, 'note.txt'), `model=${session.model}\n`, 'utf8');
    return { stopReason: 'end_turn' };
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
