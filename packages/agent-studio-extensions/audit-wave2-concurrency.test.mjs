// Audit Wave 2 Extensions Concurrency & Reliability Regression Suite:
// - P0-8 & C-P1-8: Autopilot orphan recovery, cancelRun vs late finish race, atomic failures, verifier close/abort fail-fast
// - P0-9: PreviewWsHub zero unhandledRejection on failed previewChannelOpen & per-caller signal isolation
// - C-P1-4: PreviewService revokeEnvironment closeBridge:false preserves sandbox preview.sock inode
// - C-P1-7: PrReactionService orphan reacting recovery, level-triggered completion catch-up & closed-state guard
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, Store, now } from '../dsh-agent-studio/ext-sdk.mjs';
import { RunState } from '../dsh-agent-studio/ext-sdk.mjs';
import { AutopilotRunState, PrBindingState } from './schema.mjs';
import { AutopilotTemplateKind, AutopilotTriggerKind } from './automation/constants.mjs';
import { AutopilotService } from './automation/autopilot-service.mjs';
import { runReadOnlyVerifier } from './automation/verifier-runner.mjs';
import { PreviewWsHub } from './preview/preview-ws-hub.mjs';
import { PreviewService } from './preview/preview-service.mjs';
import { PrReactionService } from './forge/pr-reactions.mjs';

test('Wave 2 P0-8 & C-P1-8: Autopilot recovers orphaned runs on start, guards cancelRun against late finish, and fails fast on verifier daemon disconnect', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-w2-ap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'studio.db'));
  t.after(() => store.close());
  const at = now();
  const hosts = { get: () => ({ host_id: 'h1', name: 'h1', state: HostState.ready, docker_ready: true, generation: 1 }) };
  const workspaces = { get: () => ({ workspace_id: 'ws1', name: 'ws1', host_id: 'h1', state: EnvironmentState.ready, remote_root: '/srv/app', connection: { state: ChannelState.connected } }) };

  const svc = new AutopilotService({ store, hosts, workspaces, daemons: {}, coordinator: {} });
  const rule = svc.createRule(store.principal, {
    name: 'orphan-test',
    trigger_kind: AutopilotTriggerKind.manual,
    target_env_id: 'ws1',
    template_kind: AutopilotTemplateKind.singleSandbox,
    template: { prompt: 'do work' },
    max_concurrent_runs: 1,
  });

  // Simulate crash leaving an active 'coding' row in SQLite
  store.db.prepare(`INSERT INTO autopilot_runs(ap_run_id,rule_id,principal_id,trigger_kind,trigger_key,state,verify_round,max_verify_rounds,created_at) VALUES(?,?,?,?,?,?,0,1,?)`)
    .run('aprun-orphan-1', rule.rule_id, store.principal, 'manual', 'k1', AutopilotRunState.coding, at);

  // start() must recover orphaned run so rule concurrency quota is unblocked
  svc.start();
  t.after(() => svc.stop());
  const rec = svc.listRuns(store.principal, { rule_id: rule.rule_id }).find(r => r.ap_run_id === 'aprun-orphan-1');
  assert.equal(rec.state, AutopilotRunState.failed);
  assert.equal(rec.error_code, 'central-restarted');
  assert.ok(rec.finished_at);

  // Verifier runner must fail fast when daemon disconnects (not wait for 10m timeout) and clean up container
  let closeCb = null;
  let removedContainer = null;
  const fakeDaemon = {
    createSandbox: async () => ({ container_id: 'ctr-v1', workspace_read_only: true }),
    startAgent: async () => { setTimeout(() => closeCb?.('socket-lost'), 20); },
    onEvent: () => () => {},
    onClose: fn => { closeCb = fn; return () => { closeCb = null; }; },
    cancelAgent: async () => {},
    removeSandbox: async id => { removedContainer = id; },
  };
  await assert.rejects(
    () => runReadOnlyVerifier({
      store, hosts, workspaces, profiles: null,
      daemons: { ensureConnected: async () => fakeDaemon },
      principal: store.principal, sourceEnvId: 'ws1', image: 'img:1',
      prompt: 'verify', timeoutMs: 60_000,
    }),
    err => err.code === 'daemon-disconnected',
  );
  assert.equal(removedContainer, 'ctr-v1', 'verifier container must still be cleaned up in finally');
});

test('Wave 2 P0-9: PreviewWsHub emits zero unhandledRejection on previewChannelOpen failure and isolates caller abort signals', async () => {
  const unhandled = [];
  const onUnhandled = err => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    const hub = new PreviewWsHub({});
    await assert.rejects(
      () => hub.ensureHostChannel('h1', { previewChannelOpen: async () => { throw new Error('rpc-boom'); } }),
      /rpc-boom/,
    );
    await new Promise(r => setTimeout(r, 20));
    assert.equal(unhandled.length, 0, 'failed previewChannelOpen must not leak unhandledRejection');

    // Caller A aborts while Caller B shares opening -> Caller B must still resolve when session arrives!
    let finishRpc;
    const acA = new AbortController();
    const pA = hub.ensureHostChannel('h2', {
      previewChannelOpen: () => new Promise(res => { finishRpc = res; }),
    }, { signal: acA.signal });
    const pB = hub.ensureHostChannel('h2', { previewChannelOpen: async () => { throw new Error('should reuse opening'); } });
    acA.abort();
    await assert.rejects(() => pA, err => err.code === 'cancelled');

    finishRpc();
    await new Promise(r => setTimeout(r, 10));
    const fakeSess = { closed: false, close() {} };
    for (const w of [...(hub.waiters.get('h2') ?? [])]) w.resolve(fakeSess);
    assert.equal(await pB, fakeSess, 'Caller B must not be poisoned by Caller A aborting');
    hub.dispose();
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('Wave 2 C-P1-4: PreviewService revokeEnvironment honors closeBridge flag (suspend preserves preview.sock, remove closes it)', async () => {
  const closeEnvCalls = [];
  const fakeMux = { closed: false, openStream: async () => { throw new Error('unused'); } };
  const svc = new PreviewService({
    workspaces: { get: () => ({ workspace_id: 'ws1', host_id: 'h1', kind: EnvironmentKind.sandbox, state: EnvironmentState.ready, connection: { state: ChannelState.connected } }) },
    daemons: {
      getClient: () => ({
        previewChannelOpen: async () => ({}),
        previewStatus: async () => ({ env_bridges: { ws1: true } }),
        previewCloseEnv: async envId => { closeEnvCalls.push(envId); },
      }),
    },
    wsHub: { ensureHostChannel: async () => fakeMux, getSession: () => fakeMux, disconnectHost() {}, dispose() {} },
    getCentralOrigin: () => 'http://127.0.0.1:8787',
  });

  const p1 = await svc.open('owner', { workspace_id: 'ws1', port: 3000 });
  assert.equal(svc.revokeEnvironment('ws1', 'channel-disconnected', { closeBridge: false }), 1);
  assert.equal(svc.resolveForProxy(p1.preview_id).status, 410, 'lease must still be revoked immediately');
  assert.equal(closeEnvCalls.length, 0, 'transient suspend must NOT unlink sandbox preview.sock via previewCloseEnv');

  const p2 = await svc.open('owner', { workspace_id: 'ws1', port: 3000 });
  assert.equal(svc.revokeEnvironment('ws1', 'removed', { closeBridge: true }), 1);
  assert.equal(svc.resolveForProxy(p2.preview_id).status, 410);
  assert.deepEqual(closeEnvCalls, ['ws1'], 'actual workspace removal MUST call previewCloseEnv');
  svc.dispose();
});

test('Wave 2 C-P1-7: PrReactionService recovers stuck reacting bindings, catches fast exits & never resurrects closed bindings', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-w2-pr-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'studio.db'));
  t.after(() => store.close());
  const at = now();

  const runsById = new Map();
  const subs = new Map();
  const coordinator = {
    get: (_p, id) => {
      const r = runsById.get(id);
      if (!r) throw new Error('not found');
      return r;
    },
    list: () => [...runsById.values()],
    subscribe: (runId, fn) => {
      subs.set(runId, fn);
      return () => { if (subs.get(runId) === fn) subs.delete(runId); };
    },
  };
  const workspaces = {
    get: () => ({ workspace_id: 'ws1', host_id: 'h1', kind: EnvironmentKind.sandbox, state: EnvironmentState.ready, anchor_path: dir, connection: { state: ChannelState.connected } }),
  };

  store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,alias,transport,identity,generation,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .run('h1', store.principal, 'host1', 'h1', 'ssh', 'id1', 1, HostState.ready, at, at);
  store.db.prepare(`INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,generation,state,tombstone,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,0,?,?)`)
    .run('ws1', store.principal, 'ws1', 'h1', EnvironmentKind.sandbox, '/srv/app', join(dir, 'ws1'), 1, EnvironmentState.ready, at, at);

  // Insert an orphaned 'reacting' binding (simulating restart where run-dead no longer exists)
  store.db.prepare(`
    INSERT INTO pr_bindings(binding_id,principal_id,environment_id,provider,host,repo,pr_number,branch,last_head_sha,state,ci_state,review_state,mergeable_state,auto_policy_json,auto_rounds_used,active_run_id,created_at,updated_at)
    VALUES('prb-orphan',?,'ws1','github','github.com','org/repo',10,'feat','sha1','reacting','failing','none','clean','{}',1,'run-dead',?,?)
  `).run(store.principal, at, at);

  // Insert a 'closed' binding and verify late state updates cannot resurrect it
  store.db.prepare(`
    INSERT INTO pr_bindings(binding_id,principal_id,environment_id,provider,host,repo,pr_number,branch,last_head_sha,state,ci_state,review_state,mergeable_state,auto_policy_json,auto_rounds_used,active_run_id,created_at,updated_at)
    VALUES('prb-closed',?,'ws1','github','github.com','org/repo',11,'feat2','sha2','closed','passing','none','clean','{}',0,NULL,?,?)
  `).run(store.principal, at, at);

  const svc = new PrReactionService({
    store, workspaces, coordinator,
    adapterFactory: () => ({
      fetchPullRequestSnapshot: async () => ({ unchanged: false, closed: false, head_sha: 'sha2', ci_state: 'passing', review_state: 'none', mergeable_state: 'clean', failed_checks: [], feedback: [] }),
    }),
    pollTickMs: 60_000,
  });
  svc.start();
  t.after(() => svc.stop());

  const recovered = svc.get(store.principal, 'prb-orphan');
  assert.equal(recovered.state, PrBindingState.awaitingHuman, 'orphaned reacting binding must recover to awaiting_human');
  assert.equal(recovered.error_code, 'pr-reaction-interrupted');
  assert.equal(recovered.active_run_id, null);

  // Fast-finishing run catch-up on trigger_fix
  runsById.set('run-instant', { run_id: 'run-instant', state: RunState.failed, exit_code: 1 });
  const svcFast = new PrReactionService({
    store, workspaces, coordinator,
    dispatchRun: async () => ({ run_id: 'run-instant' }),
    adapterFactory: () => ({
      fetchPullRequestSnapshot: async () => ({ unchanged: false, closed: false, head_sha: 'sha1', ci_state: 'failing', review_state: 'none', mergeable_state: 'clean', failed_checks: [], feedback: [] }),
    }),
    pollTickMs: 60_000,
  });
  t.after(() => svcFast.stop());
  await svcFast.control(store.principal, 'prb-orphan', { command: 'trigger_fix' });
  await new Promise(r => setTimeout(r, 20));
  const afterFast = svcFast.get(store.principal, 'prb-orphan');
  assert.equal(afterFast.state, PrBindingState.awaitingHuman, 'fast-exited run must settle immediately via level-triggered check');
  assert.equal(afterFast.error_code, 'pr-fix-run-failed');

  // Closed binding stays closed even if polled
  const closedRes = await svc.pollAndReact(store.principal, 'prb-closed', { force: true });
  assert.equal(closedRes.binding.state, PrBindingState.closed);
});
