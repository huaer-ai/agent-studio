// Regression tests for #24 (metadata-only tool sanitization), #34 (profile optimistic CAS), and #59 (multi-backend scheduling & live truncation recovery).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentBackend, Store } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';
import { formatEventObservation } from './dsh-llm-bridge-format.mjs';
import { switchSessionModel, validateBackendModel } from './orchestrator-tools.mjs';

test('#24: formatEventObservation exposes only {name, id, status} and strips all raw tool inputs/outputs/diffs/errors', () => {
  const observed = new Map();
  const callObs = formatEventObservation({
    seq: 1,
    kind: 'tool_call',
    data: { id: 'toolu_1', name: 'Write', status: 'running', input: { path: '/etc/shadow', content: 'SECRET_TOKEN_XYZ', diff: '--- a\n+++ b' } },
  }, observed);
  assert.equal(callObs.text, '\n[remote tool call: Write (toolu_1) (running)]\n');
  assert.ok(!callObs.text.includes('SECRET_TOKEN_XYZ'));
  assert.ok(!callObs.text.includes('/etc/shadow'));

  const resObs = formatEventObservation({
    seq: 2,
    kind: 'tool_result',
    data: { tool_use_id: 'toolu_1', is_error: true, content: [{ type: 'text', text: 'SENSITIVE_OUTPUT_999' }], error: { message: 'INTERNAL_SECRET_ERR' } },
  }, observed);
  assert.equal(resObs.text, '\n[remote tool result: Write (toolu_1) (error)]\n');
  assert.ok(!resObs.text.includes('SENSITIVE_OUTPUT_999'));
  assert.ok(!resObs.text.includes('INTERNAL_SECRET_ERR'));
});

test('#59: DshLlmBridgeAdapter.listModels preserves contextWindow and reasoningEfforts', async () => {
  const adapter = new DshLlmBridgeAdapter({
    coordinator: {},
    principal: 'owner-1',
    modelsForBackend: () => [{ id: 'anthropic/claude-opus-4-6', name: 'Claude Opus', contextWindow: 200000, reasoningEfforts: ['low', 'high'] }],
    resolveSessionEnv: () => ({ environment_id: 'ws-1' }),
  });
  const models = await adapter.listModels('studio:claude-code');
  assert.equal(models.length, 1);
  assert.deepEqual(models[0].context, { contextWindow: 200000 });
  assert.deepEqual(models[0].reasoning, { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }] });
});

test('#59: DshLlmBridgeAdapter recovers from live-phase ringbuf truncation without deadlocking subsequent output & approvals', async () => {
  const listeners = new Set();
  let attachCalls = 0;
  const coordinator = {
    async dispatchAgentRun() { return { run_id: 'run-trunc-live', state: RunState.running }; },
    subscribe(_id, fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async controlAgentRun(_p, req) {
      attachCalls += 1;
      if (attachCalls === 1) {
        return { run: { run_id: 'run-trunc-live', state: RunState.running, last_seq: 1 }, events: [{ seq: 1, kind: 'assistant_delta', data: { delta: 'start' } }] };
      }
      // Live gap attach: seq 2..99 evicted by daemon ringbuf -> truncated: true, returning seq 100..101 while still running!
      return {
        run: { run_id: 'run-trunc-live', state: RunState.running, last_seq: 101 },
        truncated: true,
        events: [
          { seq: 100, kind: 'assistant_delta', data: { delta: '-after-gap-' } },
          { seq: 101, kind: 'approval_request', data: { approval_id: 'ap-live-1' } },
        ],
      };
    },
    get() { return { run_id: 'run-trunc-live', state: RunState.running }; },
  };
  const adapter = new DshLlmBridgeAdapter({
    coordinator,
    principal: 'owner-1',
    modelsForBackend: () => [],
    resolveSessionEnv: () => ({ environment_id: 'ws-1' }),
  });

  const chunks = [];
  const texts = [];
  const done = (async () => {
    for await (const chunk of adapter.stream({
      provider: 'studio:claude-code', model: 'a/m', sessionId: 'sess-trunc',
      messages: [{ role: 'user', content: 'go' }],
    })) {
      chunks.push(chunk);
      if (chunk.type === 'text-delta') texts.push(chunk.text);
    }
  })();

  await new Promise(r => setTimeout(r, 20));
  // Live event arrives at seq=100 (missing 2..99) while still running -> triggers live attach recovery after 25ms.
  for (const fn of listeners) fn({ seq: 100, kind: 'assistant_delta', data: { delta: '-after-gap-' } });
  await new Promise(r => setTimeout(r, 60));
  // Subsequent live event at seq=102 and exit at seq=103 must flow through (not deadlock)!
  for (const fn of listeners) {
    fn({ seq: 102, kind: 'assistant_delta', data: { delta: 'tail' } });
    fn({ seq: 103, kind: 'exited', data: { state: RunState.completed, exit_code: 0 } });
  }
  await done;

  const combined = texts.join('');
  assert.ok(combined.includes('start'), 'initial text emitted');
  assert.ok(combined.includes('output truncated after seq 1'), 'truncation notice emitted');
  assert.ok(combined.includes('-after-gap-'), 'post-truncation text emitted without deadlock');
  assert.ok(combined.includes('[approval required: ap-live-1]'), 'approval after truncation delivered');
  assert.ok(combined.includes('tail'), 'subsequent live text delivered');
  assert.equal(chunks.at(-1)?.type, 'finish');
});

test('#59: switchSessionModel returns fork_required between turns, validates bare models against incompatible-only providers, and enforces F6 credentials', async () => {
  const sessionDefaults = new Map();
  const audits = [];
  const store = { audit: (_p, _a, _r, outcome, details) => audits.push({ outcome, details }) };
  const anthropicOnlyProfile = {
    model_config: {
      providers: {
        anth: { api: 'anthropic-messages', baseURL: 'https://anth.example/v1', apiKeyRef: 'AGENT_STUDIO_ANTH_KEY', models: ['claude-sonnet-4-6'] },
      },
    },
  };

  // 1. Bare model name or empty model against profile with NO compatible provider -> incompatible-backend-protocol.
  assert.throws(() => validateBackendModel(anthropicOnlyProfile, AgentBackend.codex, 'unlisted-bare-model'), { code: 'incompatible-backend-protocol' });
  assert.throws(() => validateBackendModel(anthropicOnlyProfile, AgentBackend.codex, ''), { code: 'incompatible-backend-protocol' });

  // 2. F6 credential check fails closed when provider apiKeyRef is not configured.
  await assert.rejects(
    () => switchSessionModel('owner-1', { session_id: 'sess-f6', backend: AgentBackend.claudeCode, model: 'anth/claude-sonnet-4-6' }, {
      coordinator: { activeForSession: () => undefined, list: () => [] },
      store,
      profileForSession: () => anthropicOnlyProfile,
      checkCredentialConfigured: async () => false,
      sessionDefaults,
    }),
    { code: 'credential-not-configured' },
  );
  assert.equal(sessionDefaults.size, 0);

  // 3. Between turns (active === undefined, prior completed run used claude-code) -> switching to codex returns fork_required!
  const dualProfile = {
    model_config: {
      providers: {
        anth: { api: 'anthropic-messages', baseURL: 'https://anth.example/v1', apiKeyRef: 'AGENT_STUDIO_ANTH_KEY', models: ['claude-sonnet-4-6'] },
        oai: { api: 'openai-responses', baseURL: 'https://oai.example/v1', apiKeyRef: 'AGENT_STUDIO_OAI_KEY', models: ['gpt-5-codex'] },
      },
    },
  };
  const forked = await switchSessionModel('owner-1', { session_id: 'sess-hist', backend: AgentBackend.codex, model: 'oai/gpt-5-codex' }, {
    coordinator: {
      activeForSession: () => undefined,
      list: () => [{ run_id: 'run-prev', session_id: 'sess-hist', backend: AgentBackend.claudeCode, model: 'anth/claude-sonnet-4-6', state: RunState.completed }],
    },
    store,
    profileForSession: () => dualProfile,
    checkCredentialConfigured: async () => true,
    sessionDefaults,
  });
  assert.equal(forked.mode, 'fork_required');
  assert.equal(forked.reason, 'backend_changed');
  assert.equal(forked.previous_backend, AgentBackend.claudeCode);
  assert.equal(sessionDefaults.size, 0, 'fork_required between turns must not overwrite sessionDefaults');
});

test('#34: ProfileService.update enforces expectedDigest CAS atomically inside transaction without triggering sync on conflict', () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-prof-cas-'));
  try {
    const store = new Store(dir);
    let syncCalls = 0;
    const profiles = new ProfileService({ store, credentials: () => undefined, onChange: () => { syncCalls += 1; } });
    const created = profiles.create(store.principal, { name: 'team', content: { skills: ['outline'] } });
    const updatedB = profiles.update(store.principal, created.profile_id, {
      content: { skills: ['outline', 'review'] },
      expectedDigest: created.digest,
    });
    assert.notEqual(updatedB.digest, created.digest);
    const syncAfterB = syncCalls;

    // Tab A tries to save with stale created.digest -> rejected with profile-conflict, zero mutation, zero sync!
    assert.throws(
      () => profiles.update(store.principal, created.profile_id, {
        content: { skills: ['outline'], env: { TEAM_COLOR: 'teal' } },
        expectedDigest: created.digest,
      }),
      { code: 'profile-conflict' },
    );
    assert.equal(syncCalls, syncAfterB, 'conflict must not trigger host sync');
    const persisted = profiles.get(store.principal, created.profile_id);
    assert.deepEqual(persisted.content.skills, ['outline', 'review'], 'B changes preserved');
    assert.equal(persisted.content.env, undefined);

    // Tab A reloads latest digest, merges, and saves -> succeeds!
    const merged = profiles.update(store.principal, created.profile_id, {
      content: { skills: ['outline', 'review'], env: { TEAM_COLOR: 'teal' } },
      expectedDigest: updatedB.digest,
    });
    assert.deepEqual(merged.content.skills, ['outline', 'review']);
    assert.equal(merged.content.env.TEAM_COLOR, 'teal');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
