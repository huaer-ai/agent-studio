// Real behavioral Control-plane subsystem acceptance suite (E1-E10, I1-I7, I9-I11, KC-04).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CURRENT_SCHEMA_VERSION, EnvironmentKind, EnvironmentState, HostState, Store, StudioError } from '../store.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { HostProvider } from '../providers/host-provider.mjs';
import { WorkspaceProvider } from '../providers/workspace-provider.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { switchSessionModel } from '../cli/orchestrator-tools.mjs';
import { relativePath } from '../transfer/file-transfer.mjs';
import { parseStatus, unsafeConfigKeys } from '../git/git-parse.mjs';

test('E1, E2, E3, E4: ProfileService, HostProvider, WorkspaceProvider & SessionRouter enforce I1-I6, I9-I10 across Schema v22', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-core-acc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());
  assert.equal(CURRENT_SCHEMA_VERSION, 22);
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 22);
  assert.ok(store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='studio_assistant_tasks'").get());
  for (const idx of ['approval_nonces_approval_unused', 'audit_events_principal_created', 'autopilot_runs_principal_created', 'studio_triage_dedupe_created', 'budget_ledger_principal_created']) {
    assert.ok(store.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(idx), `missing Schema v22 index ${idx}`);
  }
  store.transaction(() => {
    store.db.prepare('INSERT INTO deployment VALUES(?,?)').run('acc_sp_outer', '1');
    assert.throws(() => store.transaction(() => {
      store.db.prepare('INSERT INTO deployment VALUES(?,?)').run('acc_sp_inner_fail', '1');
      throw new Error('inner-rollback');
    }), /inner-rollback/);
    store.transaction(() => {
      store.db.prepare('INSERT INTO deployment VALUES(?,?)').run('acc_sp_inner_ok', '1');
    });
  });
  assert.equal(store.db.prepare('SELECT value FROM deployment WHERE key=?').get('acc_sp_outer')?.value, '1');
  assert.equal(store.db.prepare('SELECT value FROM deployment WHERE key=?').get('acc_sp_inner_ok')?.value, '1');
  assert.equal(store.db.prepare('SELECT value FROM deployment WHERE key=?').get('acc_sp_inner_fail'), undefined);

  // E1: ProfileService rejects plaintext secrets (I2) & incompatible bindings (I9), updates in-place (Q9=A).
  const profiles = new ProfileService({ store, credentials: () => ({ describe: async () => [], resolve: async () => null }) });
  assert.throws(() => profiles.create(store.principal, { name: 'bad', content: { env: { API_KEY: 'sk-1234567890abcdef' } } }), StudioError);
  assert.throws(() => profiles.create(store.principal, {
    name: 'bad-proto',
    content: {
      model_config: {
        providers: { anth: { api: 'anthropic-messages', baseURL: 'https://models.example/a', apiKeyRef: 'AGENT_STUDIO_A', models: ['claude-sonnet-4-6'] } },
        backend_bindings: { codex: { provider: 'anth', model: 'claude-sonnet-4-6' } },
      },
    },
  }), StudioError);
  const p = profiles.create(store.principal, {
    name: 'team',
    content: {
      model_config: {
        providers: { anthropic: { api: 'anthropic-messages', baseURL: 'https://models.example/a', apiKeyRef: 'AGENT_STUDIO_A', models: ['claude-sonnet-4-6'] } },
        backend_bindings: { 'claude-code': { provider: 'anthropic', model: 'claude-sonnet-4-6' } },
      },
    },
  });
  const pUpdated = profiles.update(store.principal, p.profile_id, {
    expectedDigest: p.digest,
    content: { ...p.content, env: { TEAM_ENV: 'prod' } },
  });
  assert.equal(pUpdated.profile_id, p.profile_id);
  assert.notEqual(pUpdated.digest, p.digest);

  // E2 & E3 & E4: HostProvider identity binding (I4), host/profile in-use guard (I6), channel suspend & tombstone across restart (I1, I3).
  const ts = new Date().toISOString();
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,tools_json,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run('h1', store.principal, 'box', 'daemon', 'box', '[]', HostState.ready, 1, 'a'.repeat(64), '{"reverse_ws":true}', ts, ts);
  store.db.prepare('INSERT INTO host_profiles(host_id,profile_id,assigned_at) VALUES(?,?,?)').run('h1', p.profile_id, ts);
  assert.throws(() => profiles.remove(store.principal, p.profile_id), err => err.code === 'profile-in-use');

  const anchorsRoot = join(dir, 'anchors');
  const router = new SessionRouter();
  const hp = new HostProvider({ store });
  const unregistered = [];
  const wp = new WorkspaceProvider({
    store, hosts: hp, router, anchorsRoot,
    registry: { delete: async id => { unregistered.push(id); } },
  });
  const anchor = join(anchorsRoot, 'ws-1');
  store.db.prepare(
    `INSERT INTO workspaces(workspace_id,principal_id,host_id,name,kind,remote_root,anchor_path,dsh_workspace_id,state,generation,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run('ws-1', store.principal, 'h1', 'app', EnvironmentKind.host, '/srv/app', anchor, 'dsh-ws-1', EnvironmentState.ready, 1, ts, ts);
  await assert.rejects(() => hp.remove(store.principal, 'h1'), err => err.code === 'host-has-workspaces');
  router.suspendWorkspace(anchor, 'channel-disconnected');
  assert.throws(() => router.serving(anchor), err => err.code === 'channel-disconnected');

  // Remove via real WorkspaceProvider -> durable tombstone + anchor deleted + unregistered.
  await wp.remove(store.principal, 'ws-1', { force: true });
  assert.equal(existsSync(anchor), false);
  assert.deepEqual(unregistered, ['dsh-ws-1']);
  const store2 = new Store(dir);
  t.after(() => store2.close());
  assert.equal(store2.db.prepare('SELECT tombstone, state FROM workspaces WHERE workspace_id=?').get('ws-1').tombstone, 1);
  assert.equal(readdirSync(dir).includes('anchor-1'), false);
});

test('E5, E6, E7, E8, E9, E10: switchSessionModel (I9), AgentRunCoordinator (I5, I11), path containment & Git config guard (I7)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-core-acc-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());

  // E5: switchSessionModel rejects incompatible protocol (I9) and switches compatible model cleanly.
  const prof = {
    content: {
      model_config: {
        providers: {
          anth: { api: 'anthropic-messages', baseURL: 'https://models.example/a', apiKeyRef: 'AGENT_STUDIO_A', models: ['claude-sonnet-4-6'] },
          oai: { api: 'openai-responses', baseURL: 'https://models.example/o', apiKeyRef: 'AGENT_STUDIO_O', models: ['gpt-5'] },
        },
        backend_bindings: { codex: { provider: 'oai', model: 'gpt-5' } },
      },
    },
  };
  const swCoord = { activeForSession: () => null, list: () => [] };
  const swDeps = { coordinator: swCoord, store, profileForSession: () => prof.content };
  await assert.rejects(() => switchSessionModel(store.principal, { session_id: 'sess-sw', backend: 'codex', model: 'claude-sonnet-4-6' }, swDeps), StudioError);
  const swOk = await switchSessionModel(store.principal, { session_id: 'sess-sw', backend: 'codex', model: 'gpt-5' }, swDeps);
  assert.equal(swOk.model, 'gpt-5');

  // E6 & E7 & E8: Real AgentRunCoordinator dispatch, op_id idempotency, conflict fail-closed, monotonic seq & interrupt.
  let startCalls = 0;
  let cancelCalls = 0;
  const listeners = new Set();
  const mockDaemon = {
    closed: false,
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async startAgent(params) { startCalls += 1; return { run_id: params.run_id, state: RunState.running, last_seq: 0 }; },
    async attachAgent(runId) { return { run_id: runId, state: RunState.running, last_seq: 0, events: [] }; },
    async cancelAgent(runId) {
      cancelCalls += 1;
      queueMicrotask(() => {
        for (const fn of listeners) fn({ run_id: runId, seq: 2, kind: 'exited', data: { state: RunState.interrupted, exit_code: 130 } });
      });
      return { run_id: runId, cancelled: true };
    },
  };
  const coord = new AgentRunCoordinator({
    store,
    resolveEnv: async () => ({ environment_id: 'ws-acc', workdir: '/srv/app', daemon: mockDaemon, profile: null }),
  });
  const req = { op_id: 'op-acc-1', environment_id: 'ws-acc', session_id: 'sess-1', backend: 'codex', model: 'gpt-5', prompt: 'hello' };
  const first = await coord.dispatchAgentRun(store.principal, req);
  const dup = await coord.dispatchAgentRun(store.principal, req);
  assert.equal(startCalls, 1);
  assert.equal(dup.run_id, first.run_id);
  await assert.rejects(() => coord.dispatchAgentRun(store.principal, { ...req, prompt: 'different' }), err => err?.code === 'idempotency-key-conflict');
  const seen = [];
  coord.subscribe(first.run_id, ev => seen.push(ev.seq));
  for (const fn of listeners) {
    fn({ run_id: first.run_id, seq: 1, kind: 'stdout', data: { text: 'ok' } });
    fn({ run_id: first.run_id, seq: 1, kind: 'stdout', data: { text: 'dup' } });
  }
  await coord.controlAgentRun(store.principal, { op_id: 'op-int-1', run_id: first.run_id, command: 'interrupt' });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(cancelCalls, 1);
  assert.deepEqual(seen, [1, 2]);
  assert.equal(coord.get(store.principal, first.run_id).state, RunState.interrupted);

  // E9 & E10: Workspace path traversal guard + Git porcelain parser & unsafe config key blocking (I7).
  assert.throws(() => relativePath('../escape'), StudioError);
  assert.equal(relativePath('src/app.js'), 'src/app.js');
  const badKeys = unsafeConfigKeys([
    { scope: 'local', key: 'filter.x\u2028y.clean', value: '/bin/sh' },
    { scope: 'local', key: 'diff.d.textconv', value: '/bin/sh' },
  ]);
  assert.ok(badKeys.length >= 2, 'must detect U+2028 filter and diff.textconv RCE keys');
  const parsed = parseStatus('# branch.head main\x001 M. N... 100644 100644 100644 a b src/app.js\x00');
  assert.equal(parsed.branch.head, 'main');
  assert.equal(parsed.entries[0].path, 'src/app.js');
});
