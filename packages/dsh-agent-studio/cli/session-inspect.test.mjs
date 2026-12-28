import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectSession } from './session-inspect.mjs';
import { isStudioUxRpc } from './studio-ux-rpc.mjs';
import { ORCHESTRATOR_TOOL_NAMES } from './orchestrator-tools.mjs';

const rows = [
  { run_id: 'r-old', session_id: 's1', backend: 'codex', model: 'm', state: 'completed', finished_at: '2026-12-01T00:00:00Z', last_seq: 3 },
  { run_id: 'r-new', session_id: 's1', backend: 'agy', model: 'g', state: 'failed', error_code: 'PROVIDER_ERROR', finished_at: '2026-12-02T00:00:00Z', last_seq: 400, label: 'audit' },
  { run_id: 'r-sub', session_id: 'subagent-x', parent_session_id: 's1', backend: 'claude-code', model: 'c', state: 'running', started_at: '2026-12-03T00:00:00Z', last_seq: 1 },
  { run_id: 'r-other', session_id: 's2', backend: 'codex', model: 'm', state: 'completed' },
];

const deps = {
  runLineage: { journal: {
    hasTables: () => true,
    listHistory: () => rows,
    replayEvents: (_p, runId, { after_seq }) => ({ events: runId === 'r-new'
      ? [{ kind: 'stderr', data: { text: 'warning' } },
        { kind: 'step_update', data: { step_update: { step_type: 'agent_response', text_delta: 'Found 3 issues. ' } } },
        { kind: 'assistant_delta', data: { text: `token sk-${'a'.repeat(24)} done` } }, { after_seq }]
      : [] }),
  } },
  coordinator: { list: () => [{ run_id: 'r-sub', state: 'running', pending_approval_id: 'ap-1' }] },
  store: { db: { prepare: () => ({ get: () => ({ value: JSON.stringify({ principal: 'owner', prompt: '\n  Audit the router and report\nsecond line' }) }) }) } },
  ctx: { sessions: { get: id => (id === 's1' ? { id } : undefined) }, get: name => (name === 'sessionTitle' ? { get: () => 'Router audit' } : undefined) },
};

test('session.inspect returns the session title and its runs (including child runs), newest first, with task and tail', async () => {
  const out = await inspectSession('owner', { session_id: 's1' }, deps);
  assert.equal(out.title, 'Router audit');
  assert.equal(out.run_count, 3);
  assert.deepEqual(out.runs.map(r => r.run_id), ['r-sub', 'r-new', 'r-old']);
  const failed = out.runs.find(r => r.run_id === 'r-new');
  assert.equal(failed.error, 'PROVIDER_ERROR');
  assert.equal(failed.task, 'Audit the router and report\nsecond line'.trim());
  assert.match(failed.last_text, /Found 3 issues\./, 'agy step_update text is part of the tail');
  assert.doesNotMatch(failed.last_text, /warning/, 'stderr is not an answer');
  assert.doesNotMatch(failed.last_text, /sk-a{24}/, 'secrets are redacted');
  assert.equal(out.runs.find(r => r.run_id === 'r-sub').pending_approval_id, 'ap-1', 'live state overlays the journal row');
});

test('session.inspect is bounded, scoped to the session, and says so when there are no runs', async () => {
  assert.equal((await inspectSession('owner', { session_id: 's1', limit: 1 }, deps)).runs.length, 1);
  const none = await inspectSession('owner', { session_id: 'native-only' }, deps);
  assert.equal(none.run_count, 0);
  assert.match(none.note, /native dsh model session/);
  await assert.rejects(() => inspectSession('owner', {}, deps), /session_id/);
  await assert.rejects(() => inspectSession('owner', { session_id: 's1', extra: 1 }, deps));
});

test('the supervisor tools exist and the RPC is routed', () => {
  assert.equal(isStudioUxRpc('session.inspect'), true);
  assert.ok(ORCHESTRATOR_TOOL_NAMES.includes('studio_session_list'));
  assert.ok(ORCHESTRATOR_TOOL_NAMES.includes('studio_session_inspect'));
});
