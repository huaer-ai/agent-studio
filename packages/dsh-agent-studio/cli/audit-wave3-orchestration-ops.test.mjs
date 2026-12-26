// Wave 3 Multi-Agent Audit Remediation Regression Tests:
// Covers P0-11, P0-12, O-P1-1..O-P1-5, O-P1-7, A-P1-3, A-P1-5, A-P1-6, A-P2, Q-P1-3, Q-P1-4, Q-P2-2..Q-P2-4.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentKind, EnvironmentState, HostArch, HostState, Store, StudioError, now } from '../store.mjs';
import { createSuperAgentGuard, getSuperAgentStatus } from './super-agent.mjs';
import { buildReviewerPrompt, createSandboxReviewLoopTool } from './sandbox-review-loop.mjs';
import { createSandboxPipelineTool } from './sandbox-pipeline-tool.mjs';
import { dispatchCollabRpc } from './collab-rpc.mjs';
import { MissionTracker } from './mission-tracker.mjs';
import { RunLineageStore } from './run-lineage.mjs';
import { dispatchAgentRpc } from './agent-wait.mjs';
import { SubscriptionPoolService } from './subscription-pool.mjs';
import { SubscriptionAuthHub } from './subscription-auth-hub.mjs';
import { createModelSyncAndCodeAgents } from './code-agents-wire.mjs';
import { listSessionPromptQueue, mutateSessionPromptQueue } from './prompt-queue.mjs';
import { listLibraryItems, saveLibraryItem } from './skills-templates.mjs';
import { readUsageBudget, saveUsageBudget } from './usage-analytics.mjs';
import { dispatchPhaseBRpc } from './autopilot-rpc.mjs';
import { cliPaths, validateDispatchArgs } from './rpc-validators.mjs';
import { formatResult } from './output.mjs';
import { execute } from './commands.mjs';
import { UsageError } from './args.mjs';
import { createServer } from './mcp-server.mjs';
import { upgradeHostDaemon } from './fleet-ops.mjs';
import { renderBootstrapScript } from '../hosts/bootstrap-script.mjs';
import { listAuditEvents, runScheduledBackupIfDue, setBackupSchedule } from './ops-audit-rpc.mjs';
import { handleHostGitClone } from './host-onboarding-rpc.mjs';

const OWNER = 'local-owner';

test('Wave 3 P0-11: Super Agent hard_cost_usd enforces estimated + reported fleet spend', () => {
  const coordinator = {
    list: () => [{
      run_id: 'r-codex-1',
      backend: 'codex',
      model: 'gpt-5',
      state: 'running',
      usage_summary: { input_tokens: 1_000_000, output_tokens: 500_000, total_tokens: 1_500_000, cost_usd: 0, estimated_cost_usd: 12.5 },
    }],
  };
  const status = getSuperAgentStatus({ coordinator, principal: OWNER, limits: { maxConcurrentRuns: 4, softCostUsd: 5, hardCostUsd: 10 } });
  assert.equal(status.effective_cost_usd, 12.5);
  assert.equal(status.hard_budget_reached, true);

  const guard = createSuperAgentGuard({ ctx: {}, coordinator, principal: OWNER, limits: { maxConcurrentRuns: 4, softCostUsd: 5, hardCostUsd: 10 } });
  assert.throws(
    () => guard({ agent: { agentPreset: 'super-agent' } }, { method: 'agent.dispatch', toolName: 'studio_agent_dispatch' }),
    err => err?.code === 'super-agent-budget-exceeded',
  );
});

test('Wave 3 P0-12: 429 failover wires via daemons.onClient fallback, isolates per-run slot_id, and proactiveRenewTick checks all pool slots', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-w3-sub-'));
  const store = new Store(join(dir, 'studio.db'));
  try {
    let nowSec = 1_700_000_000;
    const refreshed = [];
    const secrets = new Map();
    const creds = {
      async resolve(ref) { return secrets.get(ref) ?? null; },
      async set(ref, val) { secrets.set(ref, val); },
    };
    const subHub = new SubscriptionAuthHub({
      store,
      getCredentialProvider: () => creds,
      nowSecFn: () => nowSec,
      proactiveIntervalMs: 0,
      fetchImpl: async () => ({
        ok: true,
        async text() {
          return JSON.stringify({ access_token: 'new-tok', refresh_token: 'new-ref', expires_in: 3600 });
        },
      }),
    });
    const makeJwt = exp => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ exp, email: 'u@example.com' })).toString('base64url')}.sig`;
    const pool = new SubscriptionPoolService({ store, subAuthHub: subHub, nowSecFn: () => nowSec });
    await pool.saveSlot(OWNER, { backend: 'codex', label: 'Slot A', slot_id: 'slot-a', activate: true, raw_json: JSON.stringify({ tokens: { access_token: makeJwt(nowSec + 300), refresh_token: 'ref-a' } }) });
    await pool.saveSlot(OWNER, { backend: 'codex', label: 'Slot B', slot_id: 'slot-b', raw_json: JSON.stringify({ tokens: { access_token: makeJwt(nowSec + 300), refresh_token: 'ref-b' } }) });
    subHub.setPoolResolvers({
      activeSlotResolver: b => pool.getActiveSlotId(b),
      slotListResolver: b => pool.listSlotIds(b),
    });

    const origEnsure = subHub.ensureFreshProjection.bind(subHub);
    subHub.ensureFreshProjection = async (b, inst, opts) => {
      refreshed.push(`${b}:${inst}`);
      return origEnsure(b, inst, opts);
    };
    await subHub.proactiveRenewTick();
    assert.ok(refreshed.includes('codex:slot-a'));
    assert.ok(refreshed.includes('codex:slot-b'));

    // Wire real daemon client listener through createModelSyncAndCodeAgents (coordinator has NO subscribeAll!)
    const listeners = new Set();
    const client = {
      closed: false,
      onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    };
    const daemons = {
      clients: new Map([['h1', client]]),
      onClient() { return () => {}; },
    };
    const wired = createModelSyncAndCodeAgents({
      ctx: { principal: OWNER },
      store,
      hosts: { list: () => [{ host_id: 'h1', state: HostState.ready }], onEvent: () => () => {} },
      profiles: { assigned: () => null },
      daemons,
      syncBoundHosts: async () => ({ all_synced: true, hosts: [] }),
      getCredentialProvider: () => creds,
      isDisposed: () => false,
    });
    const realNowSec = Math.floor(Date.now() / 1000);
    const wPool = wired.subPool;
    await wPool.saveSlot(OWNER, { backend: 'codex', label: 'Slot A', slot_id: 'slot-a', activate: true, raw_json: JSON.stringify({ tokens: { access_token: makeJwt(realNowSec + 7200), refresh_token: 'ref-a' } }) });
    await wPool.saveSlot(OWNER, { backend: 'codex', label: 'Slot B', slot_id: 'slot-b', raw_json: JSON.stringify({ tokens: { access_token: makeJwt(realNowSec + 7200), refresh_token: 'ref-b' } }) });
    await wPool.activateSlot(OWNER, { backend: 'codex', slot_id: 'slot-a' });
    const coordinator = {
      runs: new Map([
        ['r-1', { run_id: 'r-1', backend: 'codex', state: 'running' }],
        ['r-2', { run_id: 'r-2', backend: 'codex', state: 'running' }],
      ]),
      get(_p, id) { return this.runs.get(id); },
      async dispatchAgentRun(_p, req) {
        const id = req.op_id === 'op-1' ? 'r-1' : 'r-2';
        req.onRunRegistered?.(id);
        return this.runs.get(id);
      },
    };
    const workspaces = { get: () => ({ workspace_id: 'w1', host_id: 'h1' }) };
    wired.attachCoordinator(coordinator);

    // Dispatch r-1 and r-2 while slot-a is active so both bind to slot-a.
    await dispatchAgentRpc('agent.dispatch', { op_id: 'op-1', environment_id: 'w1', session_id: 's1', backend: 'codex', prompt: 'hi' }, null, OWNER, { coordinator, workspaces, ensureFreshSubscription: wired.ensureFreshSubscription });
    await dispatchAgentRpc('agent.dispatch', { op_id: 'op-2', environment_id: 'w1', session_id: 's1', backend: 'codex', prompt: 'hi2' }, null, OWNER, { coordinator, workspaces, ensureFreshSubscription: wired.ensureFreshSubscription });

    // First 429 on r-1 switches active slot from slot-a -> slot-b.
    for (const fn of listeners) fn({ run_id: 'r-1', kind: 'exited', data: { exit_code: 1, error: 'HTTP 429 rate limit exceeded' } });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(wPool.getActiveSlotId('codex'), 'slot-b');

    // Second concurrent 429 on r-2 (which ALSO ran on slot-a!) must NOT cascade-cooldown healthy slot-b!
    for (const fn of listeners) fn({ run_id: 'r-2', kind: 'exited', data: { exit_code: 1, error: 'HTTP 429 rate limit exceeded' } });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(wPool.getActiveSlotId('codex'), 'slot-b');
    const slotB = wPool.describeBackend('codex').slots.find(s => s.slot_id === 'slot-b');
    assert.equal(slotB.status, 'active');
    assert.equal(slotB.cooldown_until, 0);
    wired.dispose();
    subHub.dispose();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 3 O-P1-2, O-P1-3, O-P1-4, O-P1-5: verifier gates review loop & pipeline, inherited worktrees integrate, diff_summary formats paths & mission.steer reports delivery_mode', async () => {
  const seenPrompts = [];
  let idx = 0;
  const subagents = {
    async startActivation({ label, prompt }) {
      seenPrompts.push({ label, text: prompt[0].text });
      const childId = `c-${++idx}`;
      if (label.startsWith('reviewer')) {
        return {
          childId,
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{ type: 'text', text: 'approved' }],
            structured: { verdict: 'approve', summary: 'Clean', issues: [] },
          }),
          async dispose() {},
        };
      }
      return { childId, result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }), async dispose() {} };
    },
  };
  const workspaces = {
    list: () => [{ workspace_id: 'ws-1', name: 'demo', host_id: 'h1', remote_root: '/repo', state: EnvironmentState.ready, connection: { state: ChannelState.connected } }],
  };
  const runLineage = {
    decorateRun: () => ({ diff_summary: { total_files: 1, additions: 4, deletions: 1, files: [{ path: 'src/app.mjs', additions: 4, deletions: 1 }] } }),
  };

  // Review loop with failing :ro Verifier must NOT report status: 'approved'
  const reviewTool = createSandboxReviewLoopTool({
    ctx: { subagents },
    principal: OWNER,
    runLineage,
    workspaces,
    hosts: { list: () => [] },
    invoke: async m => (m === 'verifier.run' ? { verdict: 'fail', summary: 'tests failed', findings: [] } : {}),
  });
  const revOut = await reviewTool.execute({
    workspace: 'ws-1',
    max_rounds: 1,
    verify: true,
    coder: { prompt: 'Edit app' },
    reviewer: { prompt: 'Check app' },
  }, { agent: { id: 'sa' } });
  assert.equal(revOut.status, 'verifier_failed');
  const formattedRevPrompt = buildReviewerPrompt({
    customPrompt: 'Check app',
    round: 1,
    maxRounds: 2,
    coderResult: { diff_summary: { total_files: 1, additions: 4, deletions: 1, files: [{ path: 'src/app.mjs', additions: 4, deletions: 1 }] } },
  });
  assert.ok(formattedRevPrompt.includes('src/app.mjs'), 'reviewer prompt should include file path');
  assert.ok(!formattedRevPrompt.includes('[object Object]'), 'reviewer prompt must never render [object Object]');

  // Pipeline: failing verifier blocks stage.integrate_into; passing verifier integrates inherited worktree!
  const integrated = [];
  const wsMap = new Map([
    ['ws-1', { workspace_id: 'ws-1', name: 'main', kind: EnvironmentKind.sandbox, host_id: 'h1', remote_root: '/repo', state: EnvironmentState.ready, connection: { state: ChannelState.connected } }],
  ]);
  let wtCounter = 0;
  let verifierVerdict = 'fail';
  const pipeTool = createSandboxPipelineTool({
    ctx: { subagents },
    principal: OWNER,
    limits: { maxConcurrentRuns: 4, hardCostUsd: 25 },
    workspaces: { list: () => [...wsMap.values()] },
    hosts: { list: () => [] },
    invoke: async (m, p) => {
      if (m === 'workspace.create') {
        const id = `wt-${++wtCounter}`;
        wsMap.set(id, { workspace_id: id, name: p.name, kind: EnvironmentKind.sandbox, host_id: p.host_id, remote_root: `/wt/${id}`, worktree: { parent_repo_root: '/repo' }, state: EnvironmentState.ready, connection: { state: ChannelState.connected } });
        return wsMap.get(id);
      }
      if (m === 'verifier.run') return { verdict: verifierVerdict, summary: verifierVerdict };
      if (m === 'workspace.worktree.integrate') {
        if (p.dry_run) return { can_apply_cleanly: true };
        integrated.push(...(p.source_workspace_ids ?? []));
        return { applied: true, integrated: true };
      }
      return {};
    },
  });
  const blockedPipe = await pipeTool.execute({
    stages: [
      { name: 'code', tasks: [{ label: 't1', workspace: 'ws-1', worktree: true, prompt: 'impl', verify: true }], integrate_into: 'ws-1' },
    ],
  }, { agent: { id: 'sa' } });
  assert.equal(blockedPipe.status, 'failed');
  assert.equal(integrated.length, 0, 'failed verifier must block stage.integrate_into');

  verifierVerdict = 'pass';
  const inheritedPipe = await pipeTool.execute({
    stages: [
      { name: 's1', tasks: [{ label: 't1', workspace: 'ws-1', worktree: true, prompt: 'step1' }] },
      { name: 's2', tasks: [{ label: 't2', inherit_workspace_from: 't1', prompt: 'step2', verify: true }], integrate_into: 'ws-1' },
    ],
  }, { agent: { id: 'sa' } });
  assert.equal(inheritedPipe.status, 'completed');
  assert.equal(integrated.length, 1, 'inherited derived worktree must be integrated by stage.integrate_into');

  // mission.steer reports delivery_mode & warning when stdin is closed on final step
  const tracker = new MissionTracker();
  const msn = tracker.start({ principal: OWNER, kind: 'pipeline', title: 'final', total_steps: 1 });
  tracker.update(msn.mission_id, { current_step: 1, active_run_ids: ['r-oneshot'] });
  const steerRes = await dispatchCollabRpc('mission.steer', { mission_id: msn.mission_id, text: 'focus on perf' }, null, OWNER, {
    missionTracker: tracker,
    coordinator: {
      get: () => ({ run_id: 'r-oneshot', state: 'running', pending_approval_id: null }),
      async controlAgentRun() { throw new StudioError('stdin-closed', 'stdin is closed'); },
    },
  });
  assert.equal(steerRes.delivery_mode, 'queued_next_step');
  assert.equal(steerRes.live_skipped?.[0]?.reason, 'stdin-closed');
  assert.ok(typeof steerRes.warning === 'string' && steerRes.warning.length > 0);
});

test('Wave 3 O-P1-5, O-P1-7 & KV isolation: journal parent fallback, atomic queue pop_next & principal-scoped KV', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-w3-kv-'));
  const store = new Store(join(dir, 'studio.db'));
  try {
    // RunLineageStore falls back to RunJournal when coordinator lost parent_run_id on restart
    const lineage = new RunLineageStore({
      store,
      coordinator: { get() { throw new StudioError('run-not-found', 'not in memory'); } },
    });
    lineage.journal.upsertRun(OWNER, { run_id: 'parent-hist-1', environment_id: 'w1', session_id: 's1', backend: 'codex', state: 'completed', last_seq: 5 });
    const meta = await lineage.validateDispatchLineage(OWNER, { parent_run_id: 'parent-hist-1' });
    assert.equal(meta.parent_run_id, 'parent-hist-1');
    lineage.dispose();

    // Prompt queue atomic pop_next + principal scoping
    mutateSessionPromptQueue('alice', { session_id: 's1', action: 'add', text: 'first task', mode: 'steer' }, { store });
    mutateSessionPromptQueue('alice', { session_id: 's1', action: 'add', text: 'second task', mode: 'queue' }, { store });
    assert.equal(listSessionPromptQueue('bob', { session_id: 's1' }, { store }).items.length, 0);
    const popped = mutateSessionPromptQueue('alice', { session_id: 's1', action: 'pop_next' }, { store });
    assert.equal(popped.popped?.text, 'first task');
    assert.equal(popped.popped?.mode, 'steer');
    assert.ok(popped.op_id?.startsWith('queue-pop-'));
    assert.equal(popped.items.length, 1);

    // Skills & usage budget principal scoping
    saveLibraryItem('alice', { name: 'Alice Rule', kind: 'rule', content: 'be strict' }, { store });
    assert.equal(listLibraryItems('bob', {}, { store }).items.some(i => i.name === 'Alice Rule'), false);
    saveUsageBudget('alice', { daily_usd: 15, monthly_usd: 200 }, { store });
    assert.equal(readUsageBudget(store, 'bob').daily_usd, 0);
    assert.equal(readUsageBudget(store, 'alice').daily_usd, 15);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 3 A-P1-3, A-P1-5, A-P1-6: unknown Phase B/C RPC throws unknown-method, validators bound inputs, CLI/MCP fixes hold', async () => {
  const deps = { prReactions: {}, previews: {}, autopilot: {}, notify: {} };
  for (const method of ['pr.bogus', 'preview.bogus', 'autopilot.bogus', 'notify.bogus']) {
    await assert.rejects(dispatchPhaseBRpc(method, {}, null, OWNER, deps), err => err?.code === 'unknown-method');
  }

  assert.throws(() => validateDispatchArgs({ argv: new Array(257).fill('x') }), err => err?.code === 'invalid-input');
  assert.throws(() => validateDispatchArgs({ env: Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`K_${i}`, 'v'])) }), err => err?.code === 'invalid-input');
  assert.throws(() => validateDispatchArgs({ prompt: 'abc\0def' }), err => err?.code === 'invalid-input');
  assert.throws(() => cliPaths({ claude: '/bin/claude\0evil' }), err => err?.code === 'invalid-executables');

  const harnessTable = formatResult(['harness', 'list'], { harnesses: [{ id: 'grok', protocol: 'acp', executable: 'grok', installed: true, description: 'Grok' }] }, 'table');
  assert.match(harnessTable, /grok.*yes/);
  const treeTable = formatResult(['agent', 'history'], {
    roots: [{ run_id: 'r1', backend: 'codex', model: 'm1', state: 'completed', children: [{ run_id: 'r2', backend: 'claude-code', model: 'm2', state: 'completed', children: [] }] }],
  }, 'table');
  assert.match(treeTable, /r1/);
  assert.match(treeTable, /└─ claude-code/);

  await assert.rejects(execute(['git', 'log', 'ws-1', '--limit', 'abc'], { call: async () => ({}) }), UsageError);

  const calls = [];
  const mcp = createServer({ allowOrchestrator: true, call: async (m, p) => { calls.push([m, p]); return { ok: true }; } });
  await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  const listed = (await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).result.tools.map(t => t.name);
  for (const name of ['agent_wait', 'harness_list', 'pr_list', 'preview_list', 'autopilot_list']) {
    assert.ok(listed.includes(name), `missing MCP tool ${name}`);
  }
  const okHarness = await mcp.handle({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'agent_dispatch', arguments: { op_id: 'o1', environment_id: 'w1', session_id: 's1', backend: 'harness:grok-build', prompt: 'hello' } },
  });
  assert.equal(okHarness.result.isError, false);
  const badNul = await mcp.handle({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'agent_dispatch', arguments: { op_id: 'o2', environment_id: 'w1', session_id: 's1', backend: 'codex', prompt: 'hi\0there' } },
  });
  assert.equal(badNul.result.isError, true);
});

test('Wave 3 Q-P1-3, Q-P1-4, Q-P2-2, Q-P2-4: unverified upgrade truth, bootstrap degraded systemd, upstream_proxy clone env & audit LIKE/redaction/retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-w3-ops-'));
  const store = new Store(join(dir, 'studio.db'));
  try {
    // Q-P1-3: upgradeHostDaemon must NOT fabricate verified: true or clobber daemon_sha256 when nextInfo omits sha256
    const binBuf = Buffer.from('#!/bin/sh\necho bin\n');
    const binPath = join(dir, 'daemon-bin');
    writeFileSync(binPath, binBuf);
    const binSha = createHash('sha256').update(binBuf).digest('hex');
    const oldSha = '2'.repeat(64);
    const at = now();
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,alias,transport,tags_json,identity,arch,daemon_sha256,docker_ready,tools_json,generation,state,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run('h1', OWNER, 'box1', 'u@box1', 'ssh', '[]', 'c'.repeat(64), HostArch.amd64, oldSha, 1, '{}', 1, HostState.ready, at, at);

    const listeners = new Set();
    const clientListeners = new Set();
    const clients = new Map();
    const nextClient = { closed: false, async info() { return { version: '0.8.0' }; } };
    const prevClient = {
      closed: false,
      onNotification(_m, fn) { listeners.add(fn); return () => listeners.delete(fn); },
      async info() { return { version: '0.7.0', sha256: oldSha }; },
      async fsUploadBegin() { return { upload_id: 'u1' }; },
      async fsUploadChunk() { return { written: 1 }; },
      async fsUploadCommit() { return { ok: true }; },
      async execStart(params) {
        const script = String(params.argv?.[2] ?? '');
        const isProbe = script.includes('readlink');
        queueMicrotask(() => {
          for (const fn of listeners) {
            fn({ id: params.id, kind: 'stdout', data_b64: Buffer.from(isProbe ? '/usr/local/bin/agent-studio-daemon\n' : 'restarting:systemd-user\n').toString('base64') });
            fn({ id: params.id, kind: 'exit', exit_code: 0 });
          }
          if (!isProbe) {
            setTimeout(() => {
              prevClient.closed = true;
              clients.set('h1', nextClient);
              for (const fn of clientListeners) fn('h1', nextClient);
            }, 20);
          }
        });
        return { started: true };
      },
    };
    clients.set('h1', prevClient);
    const upg = await upgradeHostDaemon(OWNER, { host_id: 'h1' }, {
      hosts: { get: () => ({ host_id: 'h1', name: 'box1', arch: HostArch.amd64, transport: 'daemon', state: HostState.ready, daemon_sha256: oldSha }) },
      daemons: {
        hasBinaryFor: () => true,
        artifactForArch: () => ({ path: binPath, sha256: binSha }),
        getClient: id => clients.get(id),
        onClient: fn => { clientListeners.add(fn); return () => clientListeners.delete(fn); },
      },
      store,
    });
    assert.equal(upg.verified, false);
    assert.equal(upg.sha256, null);
    assert.equal(store.db.prepare('SELECT daemon_sha256 FROM hosts WHERE host_id=?').get('h1').daemon_sha256, oldSha);

    // Q-P1-4: bootstrap script handles degraded systemd-user, escapes %, sets HOME, and avoids enable --now double-start
    const script = renderBootstrapScript(
      { origin: 'https://studio.example', name: 'box1', allow_insecure: false, digests: { [HostArch.amd64]: 'a'.repeat(64) } },
      't'.repeat(64),
    );
    assert.match(script, /is-system-running.*running\|degraded/);
    assert.match(script, /Environment="HOME=\$SD_HOME"/);
    assert.doesNotMatch(script, /enable --now/);

    // Q-P2-2: upstream_proxy profile rule injects proxy env into host.git.clone
    let seenCloneEnv = null;
    await handleHostGitClone(OWNER, { host_id: 'h1', repo_url: 'https://github.com/org/repo.git', parent_dir: '/srv' }, {
      hosts: { get: () => ({ host_id: 'h1', name: 'box1', state: HostState.ready, profile_id: 'p1' }) },
      profiles: {
        assignedForExecution: () => ({ content: { egress_rules: [{ action: 'upstream_proxy', match: '*', upstream: 'http://proxy.internal:8080' }] } }),
      },
      daemons: { getClient: () => ({ closed: false }) },
      store,
    }, async (_client, _argv, opts) => {
      seenCloneEnv = opts?.env ?? null;
      return { stdout: 'cloned\n', stderr: '', exitCode: 0 };
    });
    assert.equal(seenCloneEnv?.HTTPS_PROXY, 'http://proxy.internal:8080');

    // Q-P2-4: audit LIKE wildcard escaping, short secret redaction, and 1h backup failure retry
    store.audit(OWNER, 'host.test', 'res_100%_match', 'ok', { token: 'short123', ref_token: 'AGENT_STUDIO_OK' });
    store.audit(OWNER, 'host.test', 'resX100Ymatch', 'ok', {});
    const listed = listAuditEvents(OWNER, { query: '100%' }, { store });
    assert.equal(listed.events.length, 1);
    assert.equal(listed.events[0].resource_id, 'res_100%_match');
    assert.equal(listed.events[0].details.token, '[redacted]');
    assert.equal(listed.events[0].details.ref_token, 'AGENT_STUDIO_OK');

    const baseNow = Date.parse('2026-12-26T00:00:00.000Z');
    setBackupSchedule(OWNER, { enabled: true, interval_hours: 24, keep: 5 }, { store, clock: () => new Date(baseNow - 30 * 3_600_000) });
    const badStore = { db: store.db, path: join(dir, 'nonexistent', 'studio.db'), principal: OWNER, audit: () => {} };
    const failRes = runScheduledBackupIfDue({ store: badStore, clock: () => new Date(baseNow) });
    assert.equal(failRes.ran, true);
    assert.equal(failRes.schedule.last_status, 'failed');
    assert.equal(Date.parse(failRes.schedule.next_run_at) - baseNow, 3_600_000);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
