import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';
import { extractLatestUserTurn, resolveTurnIdentity } from './dsh-llm-bridge-format.mjs';

const text = text => ({ type: 'text', text });
const human = (id, ...content) => ({ id, role: 'user', source: { kind: 'user', rpcId: `rpc-${id}` }, content });
const snapshot = (id, value) => ({
  id, role: 'user', content: [text(value)],
  source: { kind: 'time-context', form: 'snapshot', sections: [{ name: 'time-context', text: value }] },
});
const retry = { id: 'retry-msg', role: 'user', source: { kind: 'retry', rpcId: 'retry-request' }, content: [] };
const reply = { id: 'assistant', role: 'assistant', source: { kind: 'model', provider: 'studio:opencode', model: 'm' }, content: [text('done')] };

// Exercise the same prepared adapter entry as the real LlmRuntime without starting a daemon.
async function recorder() {
  const sent = [];
  const adapter = new DshLlmBridgeAdapter({
    principal: 'owner', modelsForBackend: () => [{ id: 'm' }], resolveSessionEnv: () => ({ environment_id: 'ws' }),
    coordinator: {
      async dispatchAgentRun(_, { prompt, op_id }) { sent.push({ prompt, op_id }); return { run_id: op_id }; },
      subscribe: () => () => {}, get: () => ({}),
      controlAgentRun: async () => ({ run: { state: 'completed', exit_code: 0 }, events: [] }),
    },
  });
  const run = async messages => {
    const call = await adapter.prepareCall('studio:opencode', 'm');
    const chunks = [];
    for await (const chunk of call.stream({ messages, sessionId: 's' })) chunks.push(chunk);
    assert.equal(chunks.at(-1)?.reason.kind, 'stop');
  };
  return { sent, run };
}

test('dispatch the newest human text verbatim; refreshed snapshots and GUI retry retain its identity', async () => {
  const { run, sent } = await recorder();
  const prefix = [human('old', text('prior task')), reply];
  const current = human('new', text('Time sampled while preparing turn 2, step 1:'), text('  preserve this whitespace  '));
  const plugin = { id: 'p', role: 'user', source: { kind: 'some-future-plugin' }, content: [text('an ordinary-looking task')] };
  await run([...prefix, current, snapshot('t1', 'clock'), plugin]);
  await run([...prefix, current, retry, snapshot('t2', 'refreshed clock')]);
  assert.equal(sent[0].prompt, current.content.map(block => block.text).join('\n'));
  assert.deepEqual(sent[1], sent[0]);
  await run([...prefix, current, reply, human('next', ...current.content), snapshot('t3', 'clock')]);
  assert.notEqual(sent[2].op_id, sent[0].op_id, 'a new human turn with identical text is still a new command');
});

test('a missing or empty current human command never starts a remote run or crosses a model/tool boundary', async () => {
  const { run, sent } = await recorder();
  const old = human('old', text('do not repeat this'));
  const time = snapshot('t', 'do not dispatch this');
  const tool = { id: 'tool', role: 'tool', source: { kind: 'tool', callId: 'call' }, toolCallId: 'call', content: [text('ok')] };
  for (const messages of [[], [time], [retry, time], [old, reply, time], [old, tool, retry, time], [old, human('blank', text(' \n')), time]]) {
    await assert.rejects(run(messages), { code: 'unsupported-input' });
  }
  assert.deepEqual(sent, []);
});

test('a trailing injected context never hides unsupported content in the latest human turn', async () => {
  const { run, sent } = await recorder();
  const time = snapshot('t', 'text-only generated context');
  for (const block of [{ type: 'image', attachment: { name: 'a.png' } }, { type: 'file', attachment: { name: 'a.md' } }]) {
    for (const current of [human('new', block), human('new', text('read it'), block), { ...human('new', text('read it')), attachments: [block.attachment] }]) {
      await assert.rejects(run([human('old', text('do not replay')), current, time]), { code: 'unsupported-input' });
    }
  }
  assert.deepEqual(sent, []);
});

test('source-less direct inputs keep their retry key when only trailing context changes', () => {
  const user = { role: 'user', content: [text('direct prompt')] };
  const key = messages => resolveTurnIdentity({ messages, ...extractLatestUserTurn(messages), sessionId: 's', backend: 'opencode' }).turnKey;
  assert.equal(key([user, snapshot('t1', 'earlier')]), key([user, retry, snapshot('t2', 'later')]));
  assert.notEqual(key([user]), key([user, reply, user]));
});

// Use the pinned DSH plugin's actual pre-step producer when the normal offline SDK fixture is installed.
const sdk = process.env.AGENT_STUDIO_SDK ?? fileURLToPath(new URL('../../../.deps/lib/node_modules/@deepseek-ai/dsh/', import.meta.url));
const hasSdk = existsSync(join(sdk, 'node_modules/@deepseek-ai/dsh-time-context/package.json'));
test('the pinned DSH pre-step time-context message reaches the adapter but is not dispatched as the OpenCode command', { skip: !hasSdk && 'offline SDK fixture not installed' }, async () => {
  const require = createRequire(join(sdk, 'package.json'));
  const { createUserMessage } = await import(require.resolve('@deepseek-ai/dsh-llm'));
  const { apply } = await import(require.resolve('@deepseek-ai/dsh-time-context'));
  let preStep;
  await apply({
    sessionProjections: { register: ({ init }) => ({ stateOf: init }) }, fiber: { assertActive() {} },
    on(event, listener) { if (event === 'agent/pre-step') preStep = listener; },
  }, { timeZone: 'UTC' });
  const message = createUserMessage({ source: { kind: 'user', rpcId: 'browser-submit', clientTimeZone: 'UTC' }, content: [text('report the current directory')] });
  const { messages } = await preStep({ agent: { session: { seq: 0 } }, signal: new AbortController().signal, turn: 1, step: 1 }, async () => ({ messages: [message] }));
  assert.equal(messages.at(-1).source.kind, 'time-context');
  assert.equal(messages.at(-1).role, 'user');
  const { sent, run } = await recorder();
  await run(messages);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].prompt, 'report the current directory');
});
