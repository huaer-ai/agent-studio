import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RunState } from '../router/agent-run.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';

const startup = [
  'Performing one time database migration, may take a few minutes...',
  'sqlite-migration:done',
  'Database migration complete.',
];
const stderr = text => ({ kind: 'stderr', data: { text } });
const delta = text => ({ kind: 'assistant_delta', data: { text } });

// Overlap the initial attach with the subscription at one sequence number.
async function render(provider, events) {
  const run = { run_id: 'fresh', state: RunState.completed, exit_code: 0 };
  const input = [...events, { kind: 'exited', data: run }].map((event, i) => ({ seq: i + 1, ...event }));
  const original = structuredClone(input);
  const adapter = new DshLlmBridgeAdapter({
    principal: 'owner', resolveSessionEnv: () => ({ environment_id: 'sandbox' }),
    coordinator: {
      dispatchAgentRun: async () => ({ ...run, state: RunState.running }),
      subscribe(id, receive) { input.slice(1).forEach(receive); return () => {}; },
      controlAgentRun: async () => ({ run, events: input.slice(0, 2) }),
      get: () => run,
    },
  });
  const chunks = await Array.fromAsync(adapter.stream({
    provider, model: 'fixture', sessionId: 'session', messages: [{ role: 'user', content: 'check receipts' }],
  }));
  assert.deepEqual(input, original, 'raw control events still contain the diagnostics');
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  return chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('');
}

test('#134: OpenCode migration progress stays out of the first answer across replay and live delivery', async () => {
  const result = await render('studio:opencode', [...startup.map(stderr), delta('USD '), delta('24.75')]);
  assert.equal(result, 'USD 24.75');
});

test('#134: warnings, errors, mixed lines, non-startup text and other backends remain visible', async () => {
  for (const text of ['sqlite-migration:failed', `${startup[1]} (warning)`, `${startup[2]}\nerror: disk full`]) {
    assert.equal(await render('studio:opencode', [stderr(text)]), `[stderr] ${text}\n`);
  }
  assert.equal(await render('studio:opencode', [delta(startup[0]), stderr(startup[1])]), `${startup[0]}[stderr] ${startup[1]}\n`);
  assert.equal(await render('studio:codex', startup.map(stderr)), startup.map(text => `[stderr] ${text}\n`).join(''));
});
