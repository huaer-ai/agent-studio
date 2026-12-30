// Wave A + Wave B Live-Trial Remediation Regression Tests (P0-1..P0-6, P1-1..P1-5, P2).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../store.mjs';
import {
  AssistantMemoryService, AssistantTriageService, AutopilotService,
  PlaybookRegistry, WorkflowEngine, createMobileApprovalHttp,
} from './extensions-port.mjs';
import { createWorkflowEnginePorts } from './phase3-workflow-rpc.mjs';
import { attachTriageEventHook } from './triage-event-hook.mjs';
import { createStudioTriageBridge } from './assistant-dsh-bridge.mjs';
import { dispatchAssistantRpc } from './phase2-assistant-rpc.mjs';
import { ensureResidentAssistantHome } from './assistant-home.mjs';
import { BudgetLedger } from './budget-ledger.mjs';
import { getSuperAgentStatus } from './super-agent.mjs';
import { buildUsageAnalytics, readUsageBudget, saveUsageBudget } from './usage-analytics.mjs';
import { dispatchStudioUxRpc } from './studio-ux-rpc.mjs';
import { SubscriptionAuthHub } from './subscription-auth-hub.mjs';
import { SubscriptionPoolService } from './subscription-pool.mjs';
import { CodeAgentsService } from './code-agents.mjs';
import { refreshAgyViaHostCli } from './subscription-auth-exec.mjs';
import { ssbComputeSessionBadgeState } from '../client/sidebar-session-badge.mjs';
import { THREE_LAYER_TEXT } from '../client/three-layer-text.mjs';

function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-wave-ab-'));
  const store = new Store(dir);
  store.testDir = dir;
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}

const flush = (ms = 35) => new Promise(r => setTimeout(r, ms));

test('P0-1 & P1-2: WorkflowEngine resolves DSH synced providers, defaults model, forwards permission_mode & concise stderr, and fails fast on broken subscription', async t => {
  const store = makeStore(t);
  const p = store.principal;
  const playbooks = new PlaybookRegistry({ store });
  const assistantTriage = new AssistantTriageService({ store });

  const dshModelSync = {
    lastRefreshedAt: 1,
    getCachedProviders: () => [
      { route: 'hroze-anthropic', api: 'anthropic-messages', baseURL: 'https://gw.example/anthropic', models: [{ id: 'deepseek-v4.1-flash' }], routable: true, sync_enabled: true, configured: true },
      { route: 'hroze-openai', api: 'openai-responses', baseURL: 'https://gw.example/openai', models: [{ id: 'gpt-5.4' }], routable: true, sync_enabled: true, configured: true },
    ],
  };
  const profiles = {
    assignedForExecution: () => ({ content: { backends: { opencode: {} } } }),
  };
  const workspaces = {
    get: (_p, id) => ({ workspace_id: id, host_id: 'h1', name: 'demo', kind: 'sandbox', state: 'ready', anchor_path: '/tmp/a' }),
  };
  const dispatched = [];
  const metaCaptured = [];
  const listeners = new Map();
  const coordinator = {
    async dispatchAgentRun(_p, req) {
      dispatched.push(req);
      const rid = `run-${dispatched.length}`;
      req.onRunRegistered?.(rid);
      setTimeout(() => {
        for (const fn of listeners.get(rid) ?? []) {
          if (req.backend === 'codex') {
            fn({ kind: 'stderr', data: { text: 'Error: ECONNREFUSED upstream gateway 10.0.0.1:443' } });
            fn({ kind: 'exited', data: { state: 'failed', exit_code: 1 } });
          } else {
            fn({ kind: 'stdout', data: { text: 'implemented cleanly' } });
            fn({ kind: 'exited', data: { state: 'completed', exit_code: 0 } });
          }
        }
      }, 10);
      return { run_id: rid, state: 'running' };
    },
    subscribe: (rid, fn) => {
      const set = listeners.get(rid) ?? new Set();
      set.add(fn);
      listeners.set(rid, set);
      return () => set.delete(fn);
    },
    get: () => ({ state: 'running' }),
  };
  const runLineage = {
    withDispatchMeta: (meta, fn) => { metaCaptured.push(meta); return fn(); },
    recordDispatched: () => {},
  };

  let subCalls = 0;
  const ports = createWorkflowEnginePorts({
    store, workspaces, profiles, coordinator, runLineage, assistantTriage, dshModelSync,
    ensureFreshSubscription: async () => { subCalls += 1; throw new Error('should not run for API routes'); },
  });

  // 1) resolveContext merges DSH synced providers so default-general (claude-code + codex) passes privilege check!
  const ctxRes = await ports.resolveContext(p, { environment_id: 'ws-1' });
  assert.ok(ctxRes.profileBackends.includes('claude-code'));
  assert.ok(ctxRes.profileBackends.includes('codex'));
  assert.ok(ctxRes.profileBackends.includes('opencode'));

  // 2) dispatchAgent resolves default model from merged DSH providers, passes permission_mode via withDispatchMeta, skips sub refresh
  const d1 = await ports.dispatchAgent(p, {
    op_id: 'wf:test:1', environment_id: 'ws-1', backend: 'claude-code', prompt: 'Inspect', label: 'review',
    workflow_run_id: 'wfr-1', permission_mode: 'read_only',
  });
  assert.equal(dispatched[0].model, 'hroze-anthropic/deepseek-v4.1-flash');
  assert.equal(metaCaptured[0].permission_mode, 'read_only');
  assert.equal(subCalls, 0);

  // 3) waitForRun surfaces concise stderr diagnostic instead of bare "failed"
  const d2 = await ports.dispatchAgent(p, {
    op_id: 'wf:test:2', environment_id: 'ws-1', backend: 'codex', prompt: 'Test', label: 'codex-stage', workflow_run_id: 'wfr-1',
  });
  const waited = await ports.waitForRun(p, d2.run_id, { timeoutMs: 2000 });
  assert.equal(waited.ok, false);
  assert.match(waited.error, /ECONNREFUSED/);

  // 4) Subscription route fails fast when ensureFreshSubscription throws
  await assert.rejects(
    () => ports.dispatchAgent(p, {
      op_id: 'wf:test:3', environment_id: 'ws-1', backend: 'agy', model: 'subscription/gemini-helium-high',
      prompt: 'hi', workflow_run_id: 'wfr-1',
    }),
    /should not run for API routes/,
  );

  // 5) Full WorkflowEngine run with default-general succeeds through human_gate & persists gate output_summary (P1-2)
  const engine = new WorkflowEngine({
    store, playbooks,
    ...createWorkflowEnginePorts({
      store, workspaces, profiles, assistantTriage, dshModelSync,
      coordinator: {
        async dispatchAgentRun(_p, req) {
          const rid = `run-ok-${Date.now()}`;
          req.onRunRegistered?.(rid);
          setTimeout(() => { for (const fn of listeners.get(rid) ?? []) fn({ kind: 'exited', data: { state: 'completed', exit_code: 0 } }); }, 10);
          return { run_id: rid, state: 'running' };
        },
        subscribe: coordinator.subscribe,
        get: () => ({ state: 'running' }),
      },
      runLineage,
    }),
    runVerifier: async () => ({ verdict: 'pass', summary: 'all tests green', cost_usd: 0.01 }),
  });
  const started = await engine.startWorkflow(p, { playbook_id: 'default-general', environment_id: 'ws-1', goal: 'Build API' });
  await flush(120);
  const wf = engine.getRun(p, started.workflow.workflow_run_id);
  assert.equal(wf.status, 'sleeping_awaiting_human');
  const gateStage = wf.stages.find(s => s.stage_id === 'human_signoff');
  assert.ok(typeof gateStage?.output_summary === 'string' && gateStage.output_summary.length > 0, 'human_gate must persist summary for UI inspection');
  engine.dispose();
  assert.ok(d1.run_id);
});

test('P0-2: agy expired token with refresh failure reports honest expired state & refreshAgyViaHostCli captures scrubbed stderr', async t => {
  const store = makeStore(t);
  const p = store.principal;
  let nowSec = 1_900_000_000;
  const credsMap = new Map();
  const creds = {
    resolve: async r => (credsMap.has(r) ? { value: credsMap.get(r) } : null),
    set: async (r, v) => { credsMap.set(r, typeof v === 'string' ? v : v?.value); },
    unset: async r => { credsMap.delete(r); },
  };
  const hostRow = { host_id: 'h1', name: 'arm64', state: 'ready', tools: { agy: '/usr/bin/agy' } };
  let execListener = null;
  const fakeClient = {
    closed: false,
    onNotification: (m, fn) => { if (m === 'exec.event') execListener = fn; return () => {}; },
    async execStart(params) { return { id: params.id }; },
    async execStdin(params) {
      setImmediate(() => {
        execListener?.({ id: params.id, kind: 'stderr', data_b64: Buffer.from('oauth invalid_grant: token revoked Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload123.sig\n').toString('base64') });
        execListener?.({ id: params.id, kind: 'stdout', data_b64: Buffer.from(JSON.stringify({ token: { access_token: 'old', expiry: '2020-01-01T00:00:00Z', refresh_token: 'rt' } })).toString('base64') });
        execListener?.({ id: params.id, kind: 'exited', exit_code: 0 });
      });
      return { accepted: true };
    },
  };
  const hub = new SubscriptionAuthHub({
    store, hosts: { list: () => [hostRow] }, daemons: { getClient: () => fakeClient },
    getCredentialProvider: () => creds, nowSecFn: () => nowSec, proactiveIntervalMs: 0,
  });
  const pool = new SubscriptionPoolService({ store, subAuthHub: hub, nowSecFn: () => nowSec });
  await hub.storeFromRawJson('agy', 'default', JSON.stringify({
    id_token_email: 'dev@example.com',
    token: { access_token: 'ya29.expired', expiry: new Date((nowSec - 120) * 1000).toISOString(), refresh_token: '1//rt' },
  }));

  // Refresh fails and surfaces scrubbed stderr detail (secret redacted!)
  await assert.rejects(
    () => refreshAgyViaHostCli({ client: fakeClient, cliPath: '/usr/bin/agy', rec: { access_token: 'ya29.expired', refresh_token: '1//rt' }, nowSec: () => nowSec }),
    err => err?.code === 'subscription-refresh-failed' && /invalid_grant/.test(err.message) && !err.message.includes('secretpayload123'),
  );
  await assert.rejects(() => hub.ensureFreshProjection('agy', 'default', { force: true, bypassCooldown: true }), /invalid_grant/);

  // Pool & CodeAgentsService now honestly report expired / ready:false!
  const poolDesc = pool.describeBackend('agy');
  assert.equal(poolDesc.ready_slots, 0);
  assert.equal(poolDesc.slots[0].status, 'expired');
  assert.equal(poolDesc.slots[0].expired, true);

  const codeAgents = new CodeAgentsService({
    hosts: { list: () => [hostRow] }, profiles: { assigned: () => null }, daemons: { getClient: () => fakeClient },
    subAuthHub: hub, subPool: pool,
  });
  const cat = await codeAgents.buildCatalog(p, { host_id: 'h1' });
  const agy = cat.agents.find(a => a.id === 'agy');
  assert.equal(agy.ready, false);
  assert.equal(agy.subscription_authenticated, false);
  assert.equal(agy.token_expired, true);
  assert.equal(agy.token_state, 'expired');
  hub.dispose();
});

test('P0-3 & P2: unified BudgetLedger spend in getSuperAgentStatus (no phantom $25 cap) & usage.budget.get RPC', async t => {
  const store = makeStore(t);
  const p = store.principal;
  const ledger = new BudgetLedger({ store });
  ledger.recordUsage(p, { source: 'central_llm', provider: 'hroze-anthropic', model: 'deepseek-v4.1-flash', cost_usd: 11.72, input_tokens: 1000, output_tokens: 500 });

  const st1 = getSuperAgentStatus({ registered: true, store, budgetLedger: ledger, principal: p });
  assert.equal(st1.effective_cost_usd, 11.72);
  assert.equal(st1.month_cost_usd, 11.72);
  assert.equal(st1.hard_cost_usd, 0);
  assert.equal(st1.hard_limit_enabled, false);
  assert.equal(st1.hard_budget_reached, false);

  saveUsageBudget(p, { hard_monthly_usd: 10, enforce_hard_limit: true }, { store });
  const st2 = getSuperAgentStatus({ registered: true, store, budgetLedger: ledger, principal: p });
  assert.equal(st2.hard_cost_usd, 10);
  assert.equal(st2.hard_limit_enabled, true);
  assert.equal(st2.hard_budget_reached, true);

  const got = await dispatchStudioUxRpc('usage.budget.get', {}, undefined, p, { store });
  assert.deepEqual(got.budget, readUsageBudget(store, p));
  assert.equal(got.budget.hard_monthly_usd, 10);
});

test('P0-4: global memory.propose works for orchestrator while direct global memory.put stays blocked; assistant.home.open auto-adopts super-agent session', async t => {
  const store = makeStore(t);
  const p = store.principal;
  const mem = new AssistantMemoryService({ store });

  // Orchestrator direct global put MUST stay blocked (Q16 invariant)
  await assert.rejects(
    () => dispatchAssistantRpc('memory.put', { scope: 'global', key: 'pref', value: 'concise' }, undefined, p, { assistantMemory: mem, via: 'orchestrator' }),
    err => err?.code === 'memory-global-write-forbidden',
  );
  // Orchestrator global propose SUCCEEDS as unconfirmed draft (not in formatContext until owner confirms!)
  const prop = await dispatchAssistantRpc('memory.propose', { scope: 'global', text: '记住：默认使用中文回复并先给结论。' }, undefined, p, { assistantMemory: mem, via: 'orchestrator' });
  assert.equal(prop.count, 1);
  assert.equal(prop.proposed[0].scope, 'global');
  assert.equal(prop.proposed[0].confirmed, false);
  assert.equal(mem.formatContext(p, {}), '');

  // Auto-adopt newest verified super-agent session in resident workspace
  const superDir = join(store.testDir, 'super-agent');
  const ctx = {
    workspaceRegistry: {
      list: () => [{ id: 'dsh-ws-super', cwd: superDir, sessionIds: ['sess-old', 'sess-new'] }],
      archivedSessionIds: [],
    },
    sessions: new Map([
      ['sess-old', { id: 'sess-old', header: { agentPreset: 'standard' } }],
      ['sess-new', { id: 'sess-new', header: { agentPreset: 'super-agent' } }],
    ]),
  };
  const home = await ensureResidentAssistantHome(p, { ctx, store, workspaces: { list: () => [], anchorsRoot: join(store.testDir, 'anchors') } });
  assert.equal(home.session_id, 'sess-new');
  assert.equal(home.needs_new_session, false);
});

test('P0-5 & P1-3: triage readable fallback, dedup, auto-resolve on resume/cancel & lightweight auto-discovery', async t => {
  const store = makeStore(t);
  const p = store.principal;
  const triage = new AssistantTriageService({ store });

  // Empty error_code key in JSON must NOT trigger false-urgent or leak raw JSON string
  const r1 = await triage.ingestEvent(p, {
    source_kind: 'manual',
    title: 'Routine sync complete',
    payload: { stage_id: 'sync', error_code: '', error: '' },
  });
  assert.equal(r1.item.priority, 'info');
  assert.doesNotMatch(r1.item.summary, /^\s*\{/);
  assert.match(r1.item.summary, /stage_id: sync/);

  // Hook skips wf-* run_terminal & Playbook-backed Autopilot dupes, and auto-resolves on workflow_resumed
  const coordL = []; const apL = []; const wfL = []; const pub = [];
  const unhook = attachTriageEventHook({
    principal: p, assistantTriage: triage,
    coordinator: { subscribeAll: fn => { coordL.push(fn); return () => {}; } },
    autopilot: { onEvent: fn => { apL.push(fn); return () => {}; } },
    workflowEngine: { onEvent: fn => { wfL.push(fn); return () => {}; } },
    hub: { publish: ev => pub.push(ev) },
  });
  coordL[0]({ kind: 'exited', run_id: 'r-wf', data: { state: 'failed', exit_code: 1 } }, { run_id: 'r-wf', session_id: 'wf-wfr-1', state: 'failed' });
  apL[0]({ type: 'run_awaiting_human', run: { ap_run_id: 'apr-1', workflow_run_id: 'wfr-1', summary: '[workflow:wfr-1]' } });
  wfL[0]({ type: 'workflow_sleeping', workflow_run_id: 'wfr-1', stage_id: 'signoff', checkpoint_id: 'hcp-1', title: 'Approve deploy' });
  await flush(40);
  const openBefore = triage.listTriage(p, { state: 'open', limit: 20 });
  assert.equal(openBefore.filter(i => i.source_kind === 'run_terminal' || i.source_kind === 'autopilot').length, 0);
  assert.equal(openBefore.filter(i => i.source_kind === 'workflow').length, 1);

  wfL[0]({ type: 'workflow_resumed', workflow_run_id: 'wfr-1' });
  const openAfter = triage.listTriage(p, { state: 'open', limit: 20 });
  assert.equal(openAfter.filter(i => i.source_kind === 'workflow').length, 0, 'workflow_resumed must auto-resolve sleeping triage item');
  assert.ok(pub.some(e => e.topic === 'assistant' && e.action === 'triage_resolved'));
  unhook();

  // P1-3: studio-triage auto-discovers cheap flash model while skipping studio:* and heavy models
  const fakeCtx = {
    llm: {
      listProviders: () => [{ id: 'hroze-anthropic' }, { id: 'studio:claude-code' }],
      stream: async function* () { yield { type: 'text-delta', text: '{"priority":"info","summary":"ok","suggested_action":"none","requires_human":false}' }; },
    },
  };
  const bridge = createStudioTriageBridge(fakeCtx, {
    store, principal: p,
    dshModelSync: {
      getCachedProviders: () => [
        { route: 'studio:claude-code', configured: true, models: [{ id: 'claude-haiku' }] },
        { route: 'hroze-anthropic', configured: true, models: [{ id: 'claude-opus-4-6' }, { id: 'deepseek-v4.1-flash' }] },
      ],
    },
  });
  const st = await bridge.getStatus();
  assert.equal(st.configured, true);
  assert.equal(st.degraded_to_regex, false);
  assert.equal(st.source, 'dsh_lightweight_auto');
  assert.equal(st.route, 'hroze-anthropic/deepseek-v4.1-flash');
  bridge.dispose();

  // triage.config.set clears last_runner_error
  triage.setTriageRunner(async () => { throw Object.assign(new Error('old boom'), { code: 'boom' }); });
  await triage.ingestEvent(p, { source_kind: 'manual', title: 'trigger runner err', payload: 'x' });
  assert.ok(triage.getLastRunnerError());
  await dispatchAssistantRpc('triage.config.set', { clear: true }, undefined, p, { store, ctx: fakeCtx, assistantTriage: triage });
  assert.equal(triage.getLastRunnerError(), null);
});

test('P0-6: Autopilot Playbook release resumes sleeping workflow (no op-id-conflict) & cancel/remove cascade cleanly', async t => {
  const store = makeStore(t);
  const p = store.principal;
  const playbooks = new PlaybookRegistry({ store });
  const assistantTriage = new AssistantTriageService({ store });
  const pb = playbooks.register(p, {
    schema_version: 1, playbook_id: 'ap-gate-test', name: 'AP Gate Test',
    roles: {},
    stages: [{ id: 'gate', name: 'Gate', kind: 'human_gate', prompt_template: 'Review {{goal}}', on_failure: 'park_human', max_retries: 0, timeout_sec: 600, depends_on: [] }],
    constraints: { max_budget_usd: 5, allowed_backends: [], allowed_host_tags: [], require_ro_verifier: false, allow_auto_push: false },
  });
  const engine = new WorkflowEngine({
    store, playbooks,
    resolveContext: async () => ({ gitRef: 'main', headSha: 'a'.repeat(40) }),
    checkpoints: {
      park: (pr, opts) => assistantTriage.parkCheckpoint(pr, opts),
      resume: (pr, id, opts) => assistantTriage.resumeCheckpoint(pr, id, opts),
      cancel: (pr, id) => assistantTriage.cancelCheckpoint(pr, id),
    },
  });
  const ap = new AutopilotService({
    store,
    workspaces: { get: (_pr, id) => ({ workspace_id: id, host_id: 'h1', kind: 'sandbox', state: 'ready' }) },
    workflowEngine: engine,
  });
  const rule = ap.createRule(p, {
    name: 'pb-rule', trigger_kind: 'manual', template_kind: 'single_sandbox', target_env_id: 'ws-1',
    template: { playbook_id: pb.playbook_id, prompt: 'Check release' },
  });
  const trig = await ap.triggerManual(p, { rule_id: rule.rule_id });
  await flush(80);
  const runs1 = ap.listRuns(p, { rule_id: rule.rule_id });
  assert.equal(runs1[0].state, 'awaiting_human');
  assert.ok(runs1[0].workflow_run_id, 'formatRunRow must expose workflow_run_id');

  // Releasing held Playbook run resumes sleeping workflow -> completed (NO op-id-conflict!)
  await ap.triggerManual(p, { ap_run_id: trig.ap_run_id });
  await flush(80);
  const runs2 = ap.listRuns(p, { rule_id: rule.rule_id });
  assert.equal(runs2[0].state, 'completed');
  const wfAfter = engine.getRun(p, runs1[0].workflow_run_id);
  assert.equal(wfAfter.status, 'completed');

  // Second run: removing rule cascades cancellation to both Autopilot run & linked WorkflowRun!
  const trig2 = await ap.triggerManual(p, { rule_id: rule.rule_id });
  await flush(80);
  const r2 = ap.listRuns(p, { rule_id: rule.rule_id }).find(x => x.ap_run_id === trig2.ap_run_id);
  assert.equal(r2.state, 'awaiting_human');
  ap.removeRule(p, rule.rule_id);
  await flush(40);
  assert.equal(engine.getRun(p, r2.workflow_run_id).status, 'cancelled');
  ap.stop();
  engine.dispose();
});

test('P1-1, P1-5 & P2: Mobile PWA 404 unknown route, analytics tombstone names, sidebar latest-run badge & i18n parity', async t => {
  const store = makeStore(t);
  const p = store.principal;

  // Mobile PWA unknown route returns 404 JSON instead of 200 HTML
  const routes = new Map();
  const http = createMobileApprovalHttp({
    notifyService: { getMobileAuthStatus: () => ({ ok: true }) },
    admit: () => ({ peer: { principal: { kind: 'owner' } } }),
  });
  http.mount({ register: r => { routes.set(r.path, r.handler); return () => {}; } });
  const handler = [...routes.values()][0];
  let body = '';
  const resObj = { statusCode: 0, writeHead(s) { this.statusCode = s; }, setHeader() {}, end(b) { body = String(b || ''); } };
  await handler(
    { method: 'GET', url: '/agent-studio-mobile/api/state', headers: {} },
    resObj,
  );
  assert.equal(resObj.statusCode, 404);
  assert.match(body, /not-found/);

  // Usage analytics resolves removed workspace tombstone names from SQLite
  const at = new Date().toISOString();
  store.db.prepare(
    'INSERT INTO hosts(host_id,principal_id,name,alias,transport,identity,generation,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
  ).run('h-1', p, 'lab', 'lab', 'daemon', 'a'.repeat(64), 1, 'ready', at, at);
  store.db.prepare(
    'INSERT INTO workspaces(workspace_id,principal_id,host_id,kind,name,remote_root,anchor_path,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
  ).run('ws-12345678-aaaa-bbbb-cccc-1234567890ab', p, 'h-1', 'sandbox', 'legacy-demo', '/repo', '/a/1', 'removed', at, at);
  const analytics = buildUsageAnalytics(p, { days: 14 }, {
    store,
    workspaces: { list: () => [] },
    coordinator: {
      list: () => [{
        run_id: 'r-1', environment_id: 'ws-12345678-aaaa-bbbb-cccc-1234567890ab',
        backend: 'codex', model: 'gpt-5', state: 'completed', started_at: at,
        usage_summary: { input_tokens: 100, output_tokens: 50, total_tokens: 150, cost_usd: 0.01 },
      }],
    },
  });
  assert.equal(analytics.by_workspace[0].name, 'legacy-demo (removed)');

  // Sidebar badge clears stale red ✕ when a newer completed run exists for the same session
  const badge = ssbComputeSessionBadgeState({
    sessionId: 's-1',
    ws: { host_id: 'h-1', kind: 'sandbox', connection: { state: 'connected' } },
    host: { host_id: 'h-1', name: 'lab', state: 'ready', daemon_online: true },
    runs: [],
    historyRuns: [
      { session_id: 's-1', state: 'failed', finished_at: '2026-12-30T01:00:00.000Z', read_at: null },
      { session_id: 's-1', state: 'completed', finished_at: '2026-12-30T02:00:00.000Z', read_at: null },
    ],
  });
  assert.equal(badge.hasUnreadFailed, false);
  assert.equal(badge.hasUnreadDone, true);

  // i18n EN/ZH parity & localized ZH digest headline
  assert.deepEqual(Object.keys(THREE_LAYER_TEXT.en).sort(), Object.keys(THREE_LAYER_TEXT.zh).sort());
  assert.match(THREE_LAYER_TEXT.zh.as1DigestHeadline({ urgent: 1, sleeping_checkpoints: 2 }, 11.72), /晨间摘要：2 个过夜检查点 · 1 项紧急 · 今日 \$11\.72/);
});
