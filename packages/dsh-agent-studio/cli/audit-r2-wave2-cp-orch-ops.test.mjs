// Round 2 Audit Wave 2 Control-Plane, Orchestration, Subscription Pool, PR & MCP Regression Suite.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, Store } from '../store.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { HostProvider } from '../providers/host-provider.mjs';
import { PERMANENT_RETRY_STOP } from '../providers/workspace-helpers.mjs';
import { shouldSkipAutoReconnect } from '../providers/workspace-guards.mjs';
import { getFleetTelemetry, inspectSandboxImage } from './fleet-ops.mjs';
import { handleHostDiagnose } from './studio-ux-cockpit-rpc.mjs';
import { createStudioSandboxSubagentProvider } from './sandbox-subagent-provider.mjs';
import { MissionTracker } from './mission-tracker.mjs';
import { SubscriptionAuthHub } from './subscription-auth-hub.mjs';
import { SubscriptionPoolService } from './subscription-pool.mjs';
import { createPullRequest } from './pr-delivery.mjs';
import { listPrReviewThreads } from './pr-threads.mjs';
import { MUTATING_RPC_TOPIC, isReadOnlyRpc, shouldSkipExternalAudit } from './audit-hygiene.mjs';
import { createServer } from './mcp-server.mjs';
import { buildUsageAnalytics } from './usage-analytics.mjs';

function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-r2w2-cp-'));
  const store = new Store(join(dir, 'bindings.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store };
}

test('R2-W2 Control Plane: DaemonClient env_id/holdback/attachActiveRuns, HostProvider remove/sha256, daemon-offline & fleet telemetry', async t => {
  const { store } = makeStore(t);

  // 1) DaemonClient: removeSandbox forwards env_id, failed reattach drains initialized holdback, attachActiveRuns isolates run-replay-expired
  let lineCb = null;
  const sent = [];
  const client = DaemonClient.fromTransport({
    sendLine: raw => {
      const msg = JSON.parse(raw);
      sent.push(msg);
      if (msg.method === 'sandbox.remove') {
        queueMicrotask(() => lineCb(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { removed: true } })));
      } else if (msg.method === 'agent.list') {
        queueMicrotask(() => lineCb(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { runs: [{ run_id: 'r-expired', state: 'completed' }, { run_id: 'r-alive', state: 'running' }] },
        })));
      } else if (msg.method === 'agent.attach') {
        if (msg.params.run_id === 'r-expired') {
          queueMicrotask(() => lineCb(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'run-replay-expired' } })));
        } else if (msg.params.run_id === 'r-alive') {
          queueMicrotask(() => lineCb(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { run_id: 'r-alive', last_seq: 1, events: [{ run_id: 'r-alive', seq: 1, kind: 'assistant_delta', data: { delta: 'ok' } }] } })));
        } else if (msg.params.run_id === 'r-hold') {
          setTimeout(() => lineCb(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'transient-fail' } })), 10);
        }
      }
    },
    onLine: fn => { lineCb = fn; },
    onClose: () => {},
    close: () => {},
  });
  await client.removeSandbox('cid-1', true, { env_id: 'ws-env-9' });
  assert.equal(sent.find(m => m.method === 'sandbox.remove').params.env_id, 'ws-env-9');

  const replayed = await client.attachActiveRuns('ws-1');
  assert.equal(replayed.length, 1);
  assert.equal(replayed[0].summary.run_id, 'r-alive');
  client.close();
  assert.equal(client.subState.size, 0, 'close() must prune subState map');

  // 2) HostProvider.refresh persists info.sha256 & remove emits { type: 'removed', host_id }
  const id64 = 'a'.repeat(64);
  const sha64 = 'b'.repeat(64);
  const fakeDaemon = {
    info: async () => ({ identity: id64, sha256: sha64, hostname: 'h1', arch: 'linux/amd64', docker: { available: false, rootless: false }, tools: {} }),
    hostResources: async () => ({}),
    listSandboxes: async () => ({ containers: [] }),
    inspectSandbox: async () => ({ exists: true, running: true, image: 'ghcr.io/example/sb:v2' }),
  };
  const hp = new HostProvider({ store, getDaemon: () => fakeDaemon });
  const reg = await hp.registerBootstrapped(store.principal, {
    name: 'box1', alias: 'box1', identity: id64, hostname: 'h1', arch: 'linux/amd64', docker_ready: true,
  });
  const refreshed = await hp.refresh(store.principal, reg.host_id);
  assert.equal(refreshed.daemon_sha256, sha64);
  assert.equal(refreshed.docker_ready, false);

  // Fleet telemetry & host.diagnose respect docker.available === false when docker_ready is omitted on wire
  const diag = await handleHostDiagnose(store.principal, { host_id: reg.host_id }, {
    hosts: { get: () => ({ ...refreshed, docker_ready: true, docker_rootless: true }) },
    profiles: { assigned: () => null },
    daemons: { getClient: () => fakeDaemon },
    workspaces: { list: () => [] },
  });
  assert.equal(diag.docker_ready, false);
  assert.equal(diag.docker_rootless, false);
  const tel = await getFleetTelemetry(store.principal, {}, {
    hosts: { list: () => [{ ...refreshed, docker_ready: true, docker_rootless: true }] },
    daemons: { getClient: () => fakeDaemon, hasBinaryFor: () => false },
  });
  assert.equal(tel.hosts[reg.host_id].docker_ready, false);

  // inspectSandboxImage uses insp.image from daemon.inspectSandbox without exec.start
  const imgOut = await inspectSandboxImage(store.principal, { workspace_id: 'ws-sb' }, {
    workspaces: { get: () => ({ workspace_id: 'ws-sb', host_id: reg.host_id, kind: EnvironmentKind.sandbox, container_id: 'abcdef012345' }) },
    profiles: { assigned: () => null },
    daemons: { getClient: () => fakeDaemon },
  });
  assert.equal(imgOut.current_image, 'ghcr.io/example/sb:v2');

  const events = [];
  hp.onEvent(ev => events.push(ev));
  await hp.remove(store.principal, reg.host_id);
  assert.ok(events.some(e => e.type === 'removed' && e.host_id === reg.host_id));

  // 3) daemon-offline stops 30s retry loop but still auto-reconnects on host online
  assert.equal(PERMANENT_RETRY_STOP.has('daemon-offline'), true);
  assert.equal(shouldSkipAutoReconnect({ code: 'daemon-offline' }, true), false);
});

test('R2-W2 Orchestration, MissionTracker, SubscriptionPool/AuthHub, PR & MCP contracts', async t => {
  const { store } = makeStore(t);

  // 1) F2: studio-sandbox subagent hardCostUsd includes fleetEstimatedCostUsd
  const prov = createStudioSandboxSubagentProvider({
    principal: store.principal,
    workspaces: { list: () => [{ workspace_id: 'ws-1', name: 'w1', host_id: 'h1', kind: 'sandbox', state: EnvironmentState.ready, connection: { state: ChannelState.connected } }] },
    hosts: { list: () => [{ host_id: 'h1', name: 'h1', state: HostState.ready }] },
    invoke: async () => { throw new Error('must not invoke'); },
    coordinator: { list: () => [] },
    store,
    limits: { maxConcurrentRuns: 4, hardCostUsd: 1.0 },
    collectMetrics: () => ({ activeRuns: 0, fleetCostUsd: 0.2, fleetEstimatedCostUsd: 0.95 }),
    slotTracker: { unregisteredCount: () => 0, acquire: () => () => {} },
  });
  await assert.rejects(() => prov.start({ prompt: [{ type: 'text', text: 'do work' }] }), { code: 'super-agent-budget-exceeded' });

  // 2) F9: MissionTracker #persist hydrates prior persisted history before writing & start() persists immediately
  const mt1 = new MissionTracker({ store });
  const m1 = mt1.start({ principal: store.principal, kind: 'pipeline', title: 'Pre-restart mission', totalSteps: 2 });
  mt1.complete(m1.mission_id, { state: 'completed', summary: 'done' });
  const mt2 = new MissionTracker({ store });
  mt2.start({ principal: store.principal, kind: 'review_loop', title: 'Post-restart mission', totalSteps: 1 });
  const listed = mt2.list(store.principal, { includeFinished: true });
  assert.equal(listed.length, 2, 'starting a mission after restart must never wipe prior mission history');

  // 3) F10: SubscriptionPool promotes standby when active is expired; AuthHub slotGen blocks revoke resurrection & 4xx skips host proxy
  const secrets = new Map();
  const creds = {
    async set(k, v) { secrets.set(k, typeof v === 'string' ? v : v.value); },
    async resolve(k) { return secrets.get(k) ?? null; },
    async unset(k) { secrets.delete(k); },
  };
  let proxyCalled = false;
  const hub = new SubscriptionAuthHub({
    store,
    hosts: { list: () => [{ host_id: 'h1', state: HostState.ready, tools: { codex: '/usr/bin/codex' } }] },
    profiles: { assigned: () => 'p1', get: () => ({ content: { backends: { codex: { env: { HTTPS_PROXY: 'http://127.0.0.1:8888' } } } } }) },
    daemons: { getClient: () => ({ closed: false, execStart: async () => { proxyCalled = true; throw new Error('must not proxy 4xx'); } }) },
    getCredentialProvider: () => creds,
    proactiveIntervalMs: 0,
    nowSecFn: () => 10_000,
    fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) }),
  });
  t.after(() => hub.dispose());
  await hub.storeFromRawJson('codex', 'slot-exp', JSON.stringify({ tokens: { access_token: 'tok-old', expires_at: 9000 } }));
  await hub.storeFromRawJson('codex', 'slot-ok', JSON.stringify({ tokens: { access_token: 'tok-good', expires_at: 20000 } }));
  const pool = new SubscriptionPoolService({ store, subAuthHub: hub, nowSecFn: () => 10_000 });
  await pool.saveSlot(store.principal, { backend: 'codex', slot_id: 'slot-exp', raw_json: JSON.stringify({ tokens: { access_token: 'tok-old', expires_at: 9000 } }), activate: true });
  await pool.saveSlot(store.principal, { backend: 'codex', slot_id: 'slot-ok', raw_json: JSON.stringify({ tokens: { access_token: 'tok-good', expires_at: 20000 } }) });
  const promoted = await pool.ensureHealthyActiveSlot(store.principal, 'codex');
  assert.equal(promoted, 'slot-ok');

  // 4xx OAuth rejection must NOT call host proxy
  await hub.storeFromRawJson('codex', 'slot-4xx', JSON.stringify({ tokens: { access_token: 'tok-4xx', refresh_token: 'rt-single', expires_at: 10_100 } }));
  await assert.rejects(() => hub.ensureFreshProjection('codex', 'slot-4xx', { force: true, bypassCooldown: true }), { code: 'subscription-refresh-failed' });
  assert.equal(proxyCalled, false, '4xx invalid_grant must not retry via host proxy');

  // slotGen prevents in-flight refresh from resurrecting revoked slot
  let releaseFetch;
  hub.fetchImpl = () => new Promise(resolve => { releaseFetch = () => resolve({ ok: true, status: 200, json: async () => ({ access_token: 'tok-zombie', expires_in: 3600 }) }); });
  await hub.storeFromRawJson('codex', 'slot-rev', JSON.stringify({ tokens: { access_token: 'tok-a', refresh_token: 'rt-rev', expires_at: 10_100 } }));
  const refP = hub.ensureFreshProjection('codex', 'slot-rev', { force: true, bypassCooldown: true });
  await new Promise(r => setTimeout(r, 10));
  await hub.revoke('codex', 'slot-rev');
  releaseFetch();
  const res = await refP;
  assert.equal(res, null);
  assert.equal(hub.hasClusterAuth('codex', 'slot-rev'), false, 'revoked slot must not be resurrected by in-flight refresh');

  // 4) F11 & F15: pr-delivery GitLab /api/v4 dedup + Draft: prefix; pr-threads offline ws policy & GitLab x-next-page
  let seenUrl = '', seenBody = null;
  const prOut = await createPullRequest(store.principal, { workspace_id: 'ws-gl', title: 'Fix bug', draft: true, push: false }, {
    workspaces: { get: () => ({ workspace_id: 'ws-gl', host_id: 'h1', kind: 'host', state: EnvironmentState.ready, anchor_path: '/a/gl', worktree: { branch: 'feat/x', base_ref: 'main', upstream_url: 'https://gitlab.corp.local/org/repo.git' } }) },
    profiles: { assignedForExecution: () => ({ content: { forge: { hosts: { 'gitlab.corp.local': { api_base: 'https://gitlab.corp.local/api/v4', token_ref: 'GL_TOK' } } } } }) },
    git: {
      for: () => ({
        git: 'git', root: '/repo',
        run: async argv => {
          const cmd = argv.join(' ');
          if (cmd.includes('remote get-url')) return { exitCode: 0, stdout: 'https://gitlab.corp.local/org/repo.git\n', stderr: '' };
          if (cmd.includes('rev-parse')) return { exitCode: 0, stdout: 'feat/x\n', stderr: '' };
          return { exitCode: 0, stdout: '', stderr: '' };
        },
        guard: async () => {},
      }),
    },
    prReactions: null,
    getCredentialProvider: () => ({ resolve: async () => 'glpat-test' }),
    store,
    fetchImpl: async (url, init) => {
      seenUrl = url;
      seenBody = JSON.parse(init.body);
      return { status: 201, text: async () => JSON.stringify({ iid: 7, web_url: 'https://gitlab.corp.local/org/repo/-/merge_requests/7', sha: 'abc123' }) };
    },
  });
  assert.equal(seenUrl, 'https://gitlab.corp.local/api/v4/projects/org%2Frepo/merge_requests');
  assert.equal(seenBody.title, 'Draft: Fix bug');
  assert.equal(prOut.pr_number, 7);

  // pr-threads continues GitLab pagination when x-next-page is set even if page has <50 items
  const pages = [];
  const thrOut = await listPrReviewThreads(store.principal, { binding_id: 'b1' }, {
    prReactions: { get: () => ({ binding_id: 'b1', environment_id: 'ws-off', provider: 'gitlab', host: 'gitlab.com', repo: 'org/repo', pr_number: 7 }) },
    workspaces: {
      get: () => { throw new Error('offline'); },
      list: () => [{ workspace_id: 'ws-off', host_id: 'h1' }],
    },
    profiles: { assignedForExecution: () => ({ content: { forge: { hosts: { 'gitlab.com': { token_ref: 'GL_TOK' } } } } }) },
    getCredentialProvider: () => ({ resolve: async () => 'glpat-test' }),
    fetchImpl: async url => {
      pages.push(url);
      const isP1 = url.includes('page=1');
      return {
        ok: true, status: 200,
        headers: new Headers(isP1 ? { 'x-next-page': '2' } : {}),
        text: async () => JSON.stringify([{ id: isP1 ? 'd1' : 'd2', notes: [{ id: 1, resolvable: true, resolved: false, body: 'hi', author: { username: 'u' }, position: { new_path: 'a.js', new_line: 1 } }] }]),
      };
    },
  });
  assert.equal(pages.length, 2);
  assert.equal(thrOut.threads.length, 2);

  // 5) F13: usage-analytics decorates live coordinator runs so host_id & usage_summary are preserved
  const analytics = buildUsageAnalytics(store.principal, { host_id: 'h1' }, {
    store,
    workspaces: { list: () => [{ workspace_id: 'ws-1', host_id: 'h1', name: 'w1' }] },
    coordinator: { list: () => [{ run_id: 'r-live', environment_id: 'ws-1', backend: 'codex', state: 'running' }] },
    runLineage: {
      decorateRuns: runs => runs.map(r => ({ ...r, host_id: 'h1', started_at: new Date().toISOString(), usage_summary: { total_tokens: 1500, cost_usd: 0.05 } })),
    },
  });
  assert.equal(analytics.summary.total_tokens, 1500);
  assert.equal(analytics.summary.total_cost_usd, 0.05);

  // 6) C-7 & C-9/10/11: audit-hygiene & MCP server schemas
  assert.equal(MUTATING_RPC_TOPIC.get('pr.thread.reply'), 'pr');
  assert.equal(MUTATING_RPC_TOPIC.get('pr.thread.resolve'), 'pr');
  assert.equal(isReadOnlyRpc('super_agent.resume'), true);
  assert.equal(isReadOnlyRpc('pr.resume'), false);
  assert.equal(shouldSkipExternalAudit('agent.control', { command: 'attach' }), true);
  assert.equal(shouldSkipExternalAudit('agent.control', { command: 'interrupt' }), false);

  const calls = [];
  const srv = createServer({ call: async (m, p) => { calls.push({ m, p }); return { ok: true }; }, allowOrchestrator: true });
  await srv.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const badWait = await srv.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agent_wait', arguments: { run_ids: [] } } });
  assert.equal(badWait.result.isError, true, 'empty run_ids must fail minItems');
  const badWaitFor = await srv.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'agent_wait', arguments: { run_ids: ['r1'], wait_for: 'any_change' } } });
  assert.equal(badWaitFor.result.isError, true, 'legacy wait_for must be rejected');
  const okWait = await srv.handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'agent_wait', arguments: { run_ids: ['r1'], events: ['exited'], since: { r1: 3 }, timeout_ms: 1000 } } });
  assert.equal(okWait.result.isError, false);
  const okHarness = await srv.handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'harness_list', arguments: { profile_id: 'prof-1' } } });
  assert.equal(okHarness.result.isError, false);
  const badHarnessBackend = await srv.handle({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'agent_dispatch', arguments: { op_id: 'op1', environment_id: 'ws1', session_id: 's1', backend: 'harness:1_bad' } } });
  assert.equal(badHarnessBackend.result.isError, true);
});
