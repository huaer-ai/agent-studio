// Round 2 Audit Wave 2 Extensions Reliability Regression Suite (PR Reactions, Autopilot, Verifier, Notify).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, RunState, Store, StudioError } from '../../dsh-agent-studio/ext-sdk.mjs';
import { PrBindingState } from '../schema.mjs';
import { PrReactionService } from '../forge/pr-reactions.mjs';
import { AutopilotService } from './autopilot-service.mjs';
import { AutopilotRunState, AutopilotTemplateKind } from './constants.mjs';
import { parseVerifierVerdict, runReadOnlyVerifier } from './verifier-runner.mjs';
import { NotifyService } from '../notify/notify-service.mjs';

function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-r2w2-ext-'));
  const store = new Store(join(dir, 'bindings.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store };
}

test('R2-W2 Verifier: multi-fence parseVerifierVerdict, host-worktree reject, :ro fail cleanup with env_id, and abort before startAgent', async t => {
  const { store } = makeStore(t);

  // 1) Multi-fence JSON & multiple <verifier_verdict> tags pick the LAST valid verdict block
  const noisy = [
    'Example template: <verifier_verdict>{"verdict":"fail","summary":"example"}</verifier_verdict>',
    '```json\n{"unrelated": true}\n```',
    'Final result:',
    '```json\n{"verdict":"pass","summary":"all green","findings":[]}\n```',
  ].join('\n');
  assert.equal(parseVerifierVerdict(noisy.replace(/<verifier_verdict>[\s\S]*?<\/verifier_verdict>/, '')).verdict, 'pass');
  const twoTags = '<verifier_verdict>{"verdict":"fail","summary":"template"}</verifier_verdict>\nReal:\n<verifier_verdict>{"verdict":"pass","summary":"real ok"}</verifier_verdict>';
  assert.equal(parseVerifierVerdict(twoTags).verdict, 'pass');
  assert.equal(parseVerifierVerdict(twoTags).summary, 'real ok');

  // 2) host-worktree fails explicitly with verifier-host-worktree-unsupported
  await assert.rejects(() => runReadOnlyVerifier({
    store,
    hosts: { get: () => ({ host_id: 'h1', name: 'h1', state: HostState.ready, docker_ready: true }) },
    workspaces: { get: () => ({ workspace_id: 'ws-hw', host_id: 'h1', name: 'hw', state: EnvironmentState.ready, remote_root: '/tmp/hw', worktree: { mode: 'host-worktree' } }) },
    profiles: {}, daemons: { ensureConnected: async () => { throw new Error('should reject before connect'); } },
    principal: store.principal, sourceEnvId: 'ws-hw', image: 'sb:1',
  }), { code: 'verifier-host-worktree-unsupported' });

  // 3) Container created without workspace_read_only === true is cleaned up with env_id inside finally
  const removedCalls = [];
  await assert.rejects(() => runReadOnlyVerifier({
    store,
    hosts: { get: () => ({ host_id: 'h1', name: 'h1', state: HostState.ready, docker_ready: true }) },
    workspaces: {}, profiles: {},
    daemons: {
      ensureConnected: async () => ({
        createSandbox: async () => ({ container_id: 'cid-bad', workspace_read_only: false }),
        removeSandbox: async (cid, force, opts) => { removedCalls.push({ cid, force, opts }); },
      }),
    },
    principal: store.principal, hostId: 'h1', workspaceRoot: '/repo', image: 'sb:1',
  }), { code: 'sandbox-read-only-unsupported' });
  assert.equal(removedCalls.length, 1);
  assert.equal(removedCalls[0].cid, 'cid-bad');
  assert.ok(removedCalls[0].opts?.env_id?.startsWith('verify-'));

  // 4) Abort during createSandbox never calls startAgent and still removes container
  const ac = new AbortController();
  let startAgentCalled = false;
  const abortedRemoved = [];
  await assert.rejects(() => runReadOnlyVerifier({
    store,
    hosts: { get: () => ({ host_id: 'h1', name: 'h1', state: HostState.ready, docker_ready: true }) },
    workspaces: {}, profiles: {},
    daemons: {
      ensureConnected: async () => ({
        createSandbox: async () => { ac.abort(); return { container_id: 'cid-ab', workspace_read_only: true }; },
        startAgent: async () => { startAgentCalled = true; },
        removeSandbox: async (cid, force, opts) => { abortedRemoved.push({ cid, force, opts }); },
      }),
    },
    principal: store.principal, hostId: 'h1', workspaceRoot: '/repo', image: 'sb:1', signal: ac.signal,
  }), { code: 'cancelled' });
  assert.equal(startAgentCalled, false, 'startAgent must not run after abort during createSandbox');
  assert.equal(abortedRemoved.length, 1);
});

test('R2-W2 Autopilot: Coder failure fails single_sandbox, cancelRun keeps terminal runs immutable, handleWebhook guards disposed', async t => {
  const { store } = makeStore(t);
  const subs = new Map();
  const coordinator = {
    async dispatchAgentRun(_p, req) {
      return { run_id: `r-${req.op_id}` };
    },
    subscribe(runId, fn) {
      subs.set(runId, fn);
      queueMicrotask(() => fn({ kind: 'exited', data: { state: RunState.failed, exit_code: 1, error: 'syntax boom' } }));
      return () => subs.delete(runId);
    },
    get: () => null,
  };
  const ap = new AutopilotService({
    store,
    hosts: { get: () => ({ host_id: 'h1', name: 'h1', state: HostState.ready, docker_ready: true }) },
    workspaces: { get: () => ({ workspace_id: 'ws-1', host_id: 'h1', kind: EnvironmentKind.sandbox, state: EnvironmentState.ready }) },
    profiles: {}, daemons: {}, coordinator, credentials: null,
  });
  const rule = ap.createRule(store.principal, {
    name: 'single-coder-check', trigger_kind: 'manual', target_env_id: 'ws-1',
    template_kind: AutopilotTemplateKind.singleSandbox, template: { prompt: 'fix tests' },
  });
  const run = await ap.triggerManual(store.principal, { rule_id: rule.rule_id });
  await new Promise(r => setTimeout(r, 30));
  const after = ap.listRuns(store.principal, { rule_id: rule.rule_id }).find(r => r.ap_run_id === run.ap_run_id);
  assert.equal(after.state, AutopilotRunState.failed);
  assert.equal(after.error_code, 'coder-run-failed');

  // cancelRun must NOT overwrite terminal failed run to cancelled
  const cancelled = await ap.cancelRun(store.principal, run.ap_run_id);
  assert.equal(cancelled.state, AutopilotRunState.failed);

  ap.stop();
  const whRes = await ap.handleWebhook({ ruleId: rule.rule_id, headers: {}, rawBody: '{}' });
  assert.equal(whRes.status, 503);
});

test('R2-W2 PrReactionService & NotifyService reliability fixes', async t => {
  const { store } = makeStore(t);
  const ts = new Date().toISOString();
  store.db.prepare('INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run('h1', store.principal, 'box1', 'ssh', 'box1', '[]', HostState.ready, 1, ts, ts);
  store.db.prepare('INSERT INTO workspaces(workspace_id,principal_id,host_id,name,kind,remote_root,anchor_path,state,tombstone,generation,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,0,1,?,?)')
    .run('ws-pr', store.principal, 'h1', 'pr-wt', EnvironmentKind.host, '/repo', '/a/pr', EnvironmentState.ready, ts, ts);

  // 1) PrReactionService: startup reconcile does not abandon reacting binding when workspace is still reconnecting; sync_now on paused never consumes budget
  let wsConnected = false;
  const wsObj = () => ({
    workspace_id: 'ws-pr', host_id: 'h1', name: 'pr-wt', state: EnvironmentState.ready,
    connection: { state: wsConnected ? ChannelState.connected : ChannelState.connecting },
    anchor_path: '/a/pr', worktree: { branch: 'feat/p', base_ref: 'main', upstream_url: 'https://github.com/org/repo.git' },
  });
  const pr = new PrReactionService({
    store,
    workspaces: { get: () => wsObj() },
    profiles: {}, daemons: {}, git: null,
    coordinator: { get: () => null, list: () => [] },
    adapterFactory: () => ({
      fetchPullRequestSnapshot: async () => ({
        closed: false, unchanged: false, head_sha: 'sha1', branch: 'feat/p',
        ci_state: 'failing', review_state: 'none', mergeable_state: 'clean', etag: '"e1"',
        failed_checks: [{ source_id: 'chk1', name: 'test', conclusion: 'failure', summary: 'fail' }],
        feedback: [],
      }),
    }),
    pollTickMs: 60_000,
  });
  t.after(() => pr.stop());

  const b = await pr.bind(store.principal, { environment_id: 'ws-pr', pr_number: 42, policy: { max_auto_rounds: 3 } });
  // Simulate restart with active_run_id while workspace is still connecting
  store.db.prepare('UPDATE pr_bindings SET state=?, active_run_id=? WHERE binding_id=?').run(PrBindingState.reacting, 'run-surviving', b.binding_id);
  pr.start();
  assert.equal(pr.get(store.principal, b.binding_id).state, PrBindingState.reacting, 'reconnecting workspace must not abandon reacting binding');

  // Pause binding, connect workspace, run sync_now -> must NOT hit pr-budget-exhausted!
  await pr.control(store.principal, b.binding_id, { command: 'pause' });
  wsConnected = true;
  const synced = await pr.control(store.principal, b.binding_id, { command: 'sync_now' });
  assert.equal(synced.budget_exhausted, undefined);
  assert.equal(synced.binding.state, PrBindingState.paused);
  assert.equal(synced.binding.auto_rounds_used, 0);

  // 2) NotifyService: revoked re-subscribe enforces quota & run-not-found maps to 410 (not 500)
  const notify = new NotifyService({
    store,
    coordinator: {
      async controlAgentRun() { throw new StudioError('run-not-found', 'run already ended'); },
    },
    endpointValidator: async ep => ep,
  });
  t.after(() => notify.dispose());
  const firstSub = await notify.subscribePush(store.principal, { endpoint: 'https://push.example/0', p256dh: 'k'.repeat(32), auth_secret: 'a'.repeat(16) });
  notify.unsubscribePush(store.principal, firstSub.sub_id);
  for (let i = 1; i <= 16; i += 1) {
    await notify.subscribePush(store.principal, { endpoint: `https://push.example/${i}`, p256dh: 'k'.repeat(32), auth_secret: 'a'.repeat(16) });
  }
  await assert.rejects(
    () => notify.subscribePush(store.principal, { endpoint: 'https://push.example/0', p256dh: 'k'.repeat(32), auth_secret: 'a'.repeat(16) }),
    { code: 'notify-quota-exceeded' },
  );

  const { createHash } = await import('node:crypto');
  const ch2 = notify.createChannel(store.principal, {
    kind: 'telegram', name: 'tg2', callback_mode: 'interactive_callback',
    config: { chat_id: '123' }, secret_ref: 'AGENT_STUDIO_TG_TOK', signing_secret_ref: 'AGENT_STUDIO_TG_SIGN', allowed_user_ids: ['u1'],
  });
  store.db.prepare('INSERT INTO approval_nonces(nonce_hash,channel_id,principal_id,run_id,approval_id,decision,payload_sha256,expires_at,used_at,created_at) VALUES(?,?,?,?,?,?,?,?,NULL,?)')
    .run(createHash('sha256').update('nonce410').digest('hex'), ch2.channel_id, store.principal, 'r-gone', 'ap-gone', 'allow', '00', new Date(Date.now() + 60_000).toISOString(), new Date().toISOString());
  const notify2 = new NotifyService({
    store,
    coordinator: { async controlAgentRun() { throw new StudioError('run-not-found', 'run already ended'); } },
    credentials: { resolve: async () => 'sign-secret' },
    endpointValidator: async ep => ep,
  });
  t.after(() => notify2.dispose());
  const cbRes = await notify2.handleImCallback({
    channelId: ch2.channel_id,
    headers: { 'x-telegram-bot-api-secret-token': 'sign-secret' },
    rawBody: JSON.stringify({ callback_query: { from: { id: 'u1' }, data: 'as:nonce410' } }),
  });
  assert.equal(cbRes.status, 410);
  assert.equal(cbRes.body.error, 'run-not-found');
});
