// Round 2 Multi-Agent Audit Wave 1 Regression Suite (P0-1, P0-2, F3 & Control-Plane Security).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ChannelState, EnvironmentState, Store } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { assertSafeCentralUrl } from '../profiles/host-guard.mjs';
import { createNotifyRuntime, wireOwnerEvents } from './owner-events-wire.mjs';
import { attachDirectTurnAutoCheck } from './workspace-autocheck.mjs';
import { createModelSyncAndCodeAgents } from './code-agents-wire.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';
import { mergeAndSortEvents } from './dsh-llm-bridge-format.mjs';
import { dispatchAgentRpc, waitForAgentRuns } from './agent-wait.mjs';
import { RunLineageStore } from './run-lineage.mjs';
import { listWorkspaceIssues, getWorkspaceIssue } from './issue-tracker.mjs';
import { listLibraryItems, saveLibraryItem, syncLibraryToWorkspace } from './skills-templates.mjs';
import { assertSafePatchContent, captureWorkspacePatch } from './worktree-handoff.mjs';
import { listAuditEvents, runStateBackup } from './ops-audit-rpc.mjs';
import { listSessionPromptQueue, mutateSessionPromptQueue } from './prompt-queue.mjs';
import { readUsageBudget, saveUsageBudget } from './usage-analytics.mjs';
import { cleanupParallelRace, getRaceCandidateDiff } from './parallel-race.mjs';
import { WorkspaceTerminalManager } from './workspace-terminal.mjs';

function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-r2w1-'));
  const store = new Store(join(dir, 'bindings.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store };
}

test('R2-P0-1: subscribeAll(ev, view) works across notify, ownerEvents SSE throttling, autocheck, and subscription failover', async t => {
  const { store } = makeStore(t);
  const subs = new Set();
  const coordinator = {
    subscribeAll(fn) { subs.add(fn); return () => subs.delete(fn); },
    emitAll(ev, view) { for (const fn of subs) fn(ev, view); },
  };

  // 1) wireOwnerEvents throttles assistant_delta and passes view + resource_id on approval_request/exited
  const published = [];
  const hub = { publish: ev => published.push(ev) };
  const unwire = wireOwnerEvents({ hub, coordinator });
  const view = { run_id: 'run-1', environment_id: 'ws-1', session_id: 's-1', backend: 'codex', state: RunState.running };
  coordinator.emitAll({ seq: 1, kind: 'assistant_delta', data: { delta: 'hi' } }, view);
  assert.equal(published.length, 0, 'assistant_delta must NOT trigger SSE broadcast storm');
  coordinator.emitAll({ seq: 2, kind: 'approval_request', data: { approval_id: 'ap-1' } }, view);
  coordinator.emitAll({ seq: 3, kind: 'exited', data: { state: RunState.completed, exit_code: 0 } }, { ...view, state: RunState.completed });
  assert.equal(published.length, 2);
  assert.equal(published[0].topic, 'run');
  assert.equal(published[0].action, 'approval_request');
  assert.equal(published[0].resource_id, 'run-1');
  assert.equal(published[0].detail.run_id, 'run-1');
  assert.equal(published[1].action, 'exited');
  unwire();

  // 2) createNotifyRuntime receives approval_request & clears on exited via two-arg subscribeAll(ev, view)
  const notifyRt = createNotifyRuntime({ store, hosts: null, workspaces: null, profiles: null, daemons: null, coordinator, runLineage: null });
  const dispatched = [];
  const cancelled = [];
  notifyRt.service.notifyApproval = async (_p, ev) => { dispatched.push(ev); };
  notifyRt.service.cancelPendingApproval = id => { cancelled.push(id); };
  coordinator.emitAll({ seq: 4, kind: 'approval_request', data: { approval_id: 'ap-9', tool: 'bash' } }, view);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].approval_id, 'ap-9');
  assert.equal(dispatched[0].run_id, 'run-1');
  coordinator.emitAll({ seq: 5, kind: 'exited', data: { state: RunState.completed } }, { ...view, state: RunState.completed });
  assert.deepEqual(cancelled, ['ap-9']);
  notifyRt.dispose();

  // 3) attachDirectTurnAutoCheck receives exited via two-arg subscribeAll(ev, view)
  const autoChecked = [];
  const wsReady = { workspace_id: 'ws-1', state: EnvironmentState.ready, connection: { state: ChannelState.connected }, anchor_path: '/a/ws-1' };
  const unAuto = attachDirectTurnAutoCheck({
    store,
    coordinator,
    workspaces: { get: () => wsReady },
    router: {
      serving: () => ({
        root: '/repo',
        subprocess: {
          spawn: () => {
            autoChecked.push('spawned');
            return {
              done: Promise.resolve({ exitCode: 0 }),
              collected: { stdout: { readFrom: () => ({ text: 'ok\n' }) }, stderr: { readFrom: () => ({ text: '' }) } },
            };
          },
        },
      }),
    },
    hub: { publish: ev => { if (ev?.action === 'autocheck_finished') autoChecked.push('published'); } },
    principal: store.principal,
  });
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?)').run(
    'workspace_autocheck:ws-1',
    JSON.stringify({ enabled: true, command: 'echo ok' }),
  );
  coordinator.emitAll({ seq: 6, kind: 'exited', data: { state: RunState.completed, exit_code: 0 } }, { ...view, state: RunState.completed });
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(autoChecked, ['spawned', 'published'], 'after_turn autocheck must trigger from subscribeAll(ev, view)');
  unAuto();

  // 4) code-agents-wire attachCoordinator triggers 429 rate-limit detection on stderr/error
  const wired = createModelSyncAndCodeAgents({
    ctx: {}, store, hosts: { list: () => [] }, profiles: {}, daemons: { clients: new Map() },
    getCredentialProvider: () => null, syncBoundHosts: async () => {}, isDisposed: () => false,
  });
  const rateHits = [];
  wired.subPool.handleFailedRunEvent = async (_p, ev) => { rateHits.push(ev); return { rotated: false }; };
  wired.attachCoordinator(coordinator);
  coordinator.emitAll({ seq: 7, kind: 'stderr', data: { text: 'HTTP 429 Too Many Requests rate limit exceeded' } }, view);
  await new Promise(r => setTimeout(r, 15));
  assert.equal(rateHits.length, 1);
  assert.equal(rateHits[0].backend, 'codex');
  assert.equal(rateHits[0].runId, 'run-1');
  wired.dispose();
});

test('R2-P0-2 & F3: synthetic exited events terminate DshLlmBridgeAdapter, wake waitForAgentRuns, update RunLineageStore, and bind subscription slots', async t => {
  const { store } = makeStore(t);

  // mergeAndSortEvents preserves synthetic exit sharing seq with real event
  const merged = mergeAndSortEvents(
    [{ seq: 5, kind: 'assistant_delta', data: { delta: 'hi' } }],
    [{ seq: 5, kind: 'exited', data: { synthetic: true, state: RunState.failed, error: 'lost' } }],
  );
  assert.equal(merged.length, 2);
  assert.equal(merged[0].kind, 'assistant_delta');
  assert.equal(merged[1].kind, 'exited');

  // 1) DshLlmBridgeAdapter finishes on synthetic exit at seq === deliveredSeq & binds subBinding.recordRun
  const runSubs = new Map();
  const recordedSlots = [];
  const fakeCoord = {
    runs: new Map(),
    get: () => ({ run_id: 'r-syn', state: RunState.running, last_seq: 1 }),
    subscribe(runId, fn) { runSubs.set(runId, fn); return () => runSubs.delete(runId); },
    async dispatchAgentRun(_p, req) {
      req.onRunRegistered?.('r-syn');
      return { run_id: 'r-syn', environment_id: 'ws-1', session_id: req.session_id, backend: req.backend, state: RunState.running, last_seq: 0 };
    },
    async controlAgentRun(_p, req) {
      if (req.command === 'attach') {
        return {
          run: { run_id: 'r-syn', state: RunState.running, last_seq: 1 },
          events: [{ seq: 1, kind: 'assistant_delta', data: { delta: 'hello' } }],
          truncated: false,
        };
      }
      return {};
    },
  };
  const bridge = new DshLlmBridgeAdapter({
    coordinator: fakeCoord,
    principal: store.principal,
    modelsForBackend: async () => [],
    resolveSessionEnv: async () => ({
      environment_id: 'ws-1',
      ensureFreshSubscription: async () => ({ slot_id: 'slot-a', recordRun: id => recordedSlots.push(id) }),
    }),
  });
  const chunks = [];
  const gen = bridge.stream({
    provider: 'studio:codex',
    model: 'subscription/codex',
    sessionId: 'sess-1',
    messages: [{ role: 'user', content: 'hi' }],
  });
  const reader = (async () => {
    for await (const ch of gen) chunks.push(ch);
  })();
  await new Promise(r => setTimeout(r, 20));
  runSubs.get('r-syn')?.({ seq: 1, kind: 'exited', data: { synthetic: true, state: RunState.failed, error: 'daemon vanished' } });
  await reader;
  assert.deepEqual(recordedSlots, ['r-syn']);
  const fin = chunks.at(-1);
  assert.equal(fin?.type, 'finish');
  assert.equal(fin?.reason?.kind, 'error');
  assert.match(fin?.reason?.failure?.message ?? '', /daemon vanished/);

  // 2) waitForAgentRuns wakes when synthetic exited has seq === since[runId]
  let runView = { run_id: 'r-wait', environment_id: 'ws-1', state: RunState.running, last_seq: 4 };
  let waitListener = null;
  const waitCoord = {
    runs: new Map([['r-wait', { view: () => runView }]]),
    get: () => runView,
    subscribe: (_id, fn) => { waitListener = fn; return () => { waitListener = null; }; },
  };
  const waitPromise = waitForAgentRuns(store.principal, { run_ids: ['r-wait'], since: { 'r-wait': 4 }, timeout_ms: 2000 }, { coordinator: waitCoord });
  await new Promise(r => setTimeout(r, 15));
  runView = { ...runView, state: RunState.failed, error: 'reconnect-lost', last_seq: 4 };
  waitListener?.({ seq: 4, kind: 'exited', data: { synthetic: true, state: RunState.failed, error: 'reconnect-lost' } });
  const waited = await waitPromise;
  assert.equal(waited.status, 'triggered');
  assert.equal(waited.triggered[0].event, 'exited');
  assert.equal(waited.triggered[0].seq, 5);

  // 3) RunLineageStore persists synthetic exit (even with seq=0) to run_history without pinning exit_seq
  const lineage = new RunLineageStore({ coordinator: waitCoord, store });
  lineage.recordDispatched(store.principal, {
    run_id: 'r-wait', environment_id: 'ws-1', session_id: 's1', backend: 'codex', model: '', state: RunState.running, last_seq: 0,
  });
  lineage.recordEvent('r-wait', { seq: 0, kind: 'exited', data: { synthetic: true, state: RunState.failed, error: 'lost-on-reconnect' } });
  assert.equal(lineage.seqStateOf('r-wait').exit_seq, 0);
  const histRow = lineage.journal.getRun(store.principal, 'r-wait');
  assert.equal(histRow?.state, RunState.failed);
  assert.equal(histRow?.error, 'lost-on-reconnect');
  lineage.dispose();

  // 4) F3: dispatchAgentRpc skips ensureFreshSubscription for explicit BYOK provider/model routes
  let refreshCalls = 0;
  await dispatchAgentRpc('agent.dispatch', {
    op_id: 'op-byok', environment_id: 'ws-1', session_id: 's1', backend: 'claude-code', model: 'anthropic/claude-sonnet-4-5', prompt: 'hi',
  }, undefined, store.principal, {
    coordinator: fakeCoord,
    workspaces: { get: () => ({ workspace_id: 'ws-1', host_id: 'h1' }) },
    ensureFreshSubscription: async () => { refreshCalls += 1; },
  });
  assert.equal(refreshCalls, 0, 'BYOK model must not trigger subscription refresh/slot rotation');
});

test('S2-P1-3/4/5 & S2-P2-1/2/3/5: security & tenant isolation hardening', async t => {
  const { store } = makeStore(t);

  // S2-P1-4: IMDS IPv4 (Alibaba) & IPv6 (AWS) blocked even when allowPrivate: true
  await assert.rejects(() => assertSafeCentralUrl('https://100.100.100.200/latest/meta-data/', { allowPrivate: true, skipDns: true }), { code: 'forge-egress-denied' });
  await assert.rejects(() => assertSafeCentralUrl('https://[fd00:ec2::254]/latest/meta-data/', { allowPrivate: true, skipDns: true }), { code: 'forge-egress-denied' });
  await assert.rejects(() => assertSafeCentralUrl('https://metadata.azure.internal/metadata', { allowPrivate: true, skipDns: true }), { code: 'forge-egress-denied' });

  // S2-P1-4: issue-tracker refuses unconfigured private gitlab remote AND policy-denied hosts
  const fakeWs = { workspace_id: 'ws-1', host_id: 'h1', state: EnvironmentState.ready, connection: { state: ChannelState.connected }, anchor_path: '/a/ws-1', worktree: { upstream_url: 'https://10.0.0.5/org/repo.git' } };
  await assert.rejects(() => listWorkspaceIssues(store.principal, { workspace_id: 'ws-1' }, {
    workspaces: { get: () => fakeWs },
    profiles: { assignedForExecution: () => ({ content: { git_egress: { hosts: [{ host: 'github.com' }] } } }) },
    git: { for: () => null },
    store,
    fetchImpl: async () => { throw new Error('must not fetch'); },
  }), { code: 'forge-egress-denied' });
  const fakeGitlabLan = { ...fakeWs, worktree: { upstream_url: 'https://gitlab-10.0.0.5.example/org/repo.git' } };
  await assert.rejects(() => getWorkspaceIssue(store.principal, { workspace_id: 'ws-1', issue_number: 1 }, {
    workspaces: { get: () => ({ ...fakeGitlabLan, worktree: { upstream_url: 'https://10.0.0.5/gitlab/repo.git' } }) },
    profiles: { assignedForExecution: () => ({ content: {} }) },
    git: { for: () => null },
    fetchImpl: async () => { throw new Error('must not fetch private IP without hostSpec'); },
  }), { code: 'forge-egress-denied' });

  // S2-P1-3 / F4: syncLibraryToWorkspace executes hardened symlink-checking script (set -efu + readlink/pwd -P)
  let capturedArgv = null;
  await syncLibraryToWorkspace(store.principal, { workspace_id: 'ws-1', ids: ['builtin:safe-remote-ops'] }, {
    store,
    workspaces: { get: () => fakeWs },
    router: {
      serving: () => ({
        root: '/repo',
        subprocess: {
          spawn: ({ argv }) => {
            capturedArgv = argv;
            const stdin = new EventEmitter();
            stdin.write = () => {};
            stdin.end = () => {};
            return { stdin, done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } };
          },
        },
      }),
    },
  });
  assert.ok(Array.isArray(capturedArgv) && capturedArgv[2].includes('set -efu') && capturedArgv[2].includes('[ -L "$p" ]'));

  // S2-P2-1 / F12: assertSafePatchContent allows removed "-- .git" hunk line, blocks rename to .git & octal escapes
  assert.doesNotThrow(() => assertSafePatchContent('diff --git a/doc.md b/doc.md\n--- a/doc.md\n+++ b/doc.md\n@@ -1,2 +1,1 @@\n--- .git/hooks\n keep\n'));
  assert.throws(() => assertSafePatchContent('diff --git a/x b/y\nrename from x\nrename to .git/hooks/pre-commit\n'), { code: 'unsafe-patch' });
  assert.throws(() => assertSafePatchContent('diff --git "a/x" "b/\\056git/config"\n'), { code: 'unsafe-patch' });
  await assert.rejects(() => captureWorkspacePatch({
    git: 'git', root: '/repo',
    run: async () => ({ exitCode: 0, stdout: 'diff...', stderr: '', truncated: true }),
  }), { code: 'patch-too-large' });

  // S2-P2-3 & C-8: ops-audit-rpc redacts value secrets, truncates depth>4, prevents query oracle, widens BACKUP_ID_RE
  store.audit(store.principal, 'custom.test', 'res-1', 'ok', {
    note: 'Authorization Bearer supersecretvalue123456',
    nested: { a: { b: { c: { d: { e: 'deep-secret' } } } } },
  });
  const oracle = listAuditEvents(store.principal, { query: 'supersecretvalue123456' }, { store });
  assert.equal(oracle.events.length, 0, 'query must NOT match redacted secret substrings');
  const found = listAuditEvents(store.principal, { action: 'custom.test' }, { store });
  assert.equal(found.events.length, 1);
  assert.equal(found.events[0].details.note.includes('supersecretvalue123456'), false);
  assert.equal(found.events[0].details.nested.a.b.c.d, '[truncated]');
  const label32 = 'a'.repeat(32);
  const fixedClock = () => new Date('2026-12-26T00:00:00.000Z');
  const b1 = runStateBackup(store.principal, { label: label32 }, { store, clock: fixedClock });
  const b2 = runStateBackup(store.principal, { label: label32 }, { store, clock: fixedClock });
  assert.ok(b2.backup.backup_id.endsWith(`-${label32}-1`), '32-char label with collision suffix must pass BACKUP_ID_RE');
  assert.ok(b1.backup.backup_id !== b2.backup.backup_id);

  // S2-P2-5: legacy unscoped KV isolation, race ownership, strict terminal principal check
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?)').run('session_prompt_queue:s1', JSON.stringify([{ id: 'q1', text: 'owner secret prompt' }]));
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?)').run('studio_library_items', JSON.stringify([{ id: 'lib-1', slug: 'sec', name: 'Sec', kind: 'rule', content: 'owner rule' }]));
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?)').run('studio_usage_budget', JSON.stringify({ daily_usd: 99, monthly_usd: 999 }));
  assert.equal(listSessionPromptQueue('other-tenant', { session_id: 's1' }, { store }).items.length, 0);
  mutateSessionPromptQueue('other-tenant', { session_id: 's1', action: 'clear' }, { store });
  assert.equal(listSessionPromptQueue(store.principal, { session_id: 's1' }, { store }).items.length, 1, 'other tenant clear must not delete owner legacy queue');
  assert.equal(listLibraryItems('other-tenant', {}, { store }).items.some(i => i.id === 'lib-1'), false);
  saveLibraryItem('other-tenant', { name: 'Other', kind: 'rule', content: 'other' }, { store });
  assert.equal(listLibraryItems(store.principal, {}, { store }).items.some(i => i.id === 'lib-1'), true);
  assert.equal(readUsageBudget(store, 'other-tenant').daily_usd, 0);
  saveUsageBudget('other-tenant', { daily_usd: 10 }, { store });
  assert.equal(readUsageBudget(store, store.principal).daily_usd, 99);

  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?)').run('parallel_races:ws-owner', JSON.stringify([{ race_id: 'race-1', principal_id: store.principal, candidates: [] }]));
  const deniedWs = { get: () => { const e = new Error('not found'); e.code = 'workspace-not-found'; throw e; } };
  await assert.rejects(() => getRaceCandidateDiff('other-tenant', { workspace_id: 'ws-owner', race_id: 'race-1', candidate_id: 'c1' }, { workspaces: deniedWs, git: {}, store }), { code: 'workspace-not-found' });
  await assert.rejects(() => cleanupParallelRace('other-tenant', { workspace_id: 'ws-owner', race_id: 'race-1' }, { workspaces: deniedWs, git: {}, store }), { code: 'workspace-not-found' });

  const tm = new WorkspaceTerminalManager();
  t.after(() => tm.dispose());
  const term = await tm.open('owner-1', fakeWs, {
    root: '/repo',
    subprocess: { spawnTerminal: async () => ({ pid: 1, output: new EventEmitter(), done: new Promise(() => {}), terminate: async () => {} }) },
  });
  assert.throws(() => tm.read('', term.term_id), { code: 'terminal-not-found' });
  assert.equal(tm.list('').length, 0);
  assert.equal(tm.list('owner-2').length, 0);
  assert.equal(tm.list('owner-1').length, 1);
});
