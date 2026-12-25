// v3.7 Live Tour Polish & Platform Closure Verification Suite:
// - Gap #2: Failed dispatch marks run_history terminal immediately; reconcileStaleRunning preserves last activity timestamp; decorateRun never leaks inflated running duration onto failed runs.
// - Gap #3: Command Palette binds Cmd/Ctrl+K in capture phase (works inside chat composer textarea).
// - Gap #4: Usage Analytics deduplicates provider-prefixed canonical model rows & tracks unpriced_tokens.
// - Gap #7: Clean UI copy (no internal #162 tags), symmetric EN/ZH dictionaries, 5-asset ESM bundle integrity.
// - Gap #8: Scheduled SQLite auto-backup RPCs (`state.backup.schedule.{get,set}` + `runScheduledBackupIfDue`).
// - Gap #9: Bilingual ZH/EN Mobile PWA with Fleet & Recent Activity overview.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, StudioError } from '../store.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { isRunNotFoundRpcError } from '../router/agent-run-helpers.mjs';
import { RunLineageStore } from './run-lineage.mjs';
import { dispatchAgentRpc } from './agent-wait.mjs';
import { buildUsageAnalytics } from './usage-analytics.mjs';
import {
  OPS_AUDIT_RPC_METHODS, dispatchOpsAuditRpc, readBackupSchedule, runScheduledBackupIfDue,
} from './ops-audit-rpc.mjs';
import { createMobileApprovalHttp } from '../../agent-studio-extensions/index.mjs';
import { AUTOMATION_TEXT } from '../client/automation-text.mjs';
import { INBOX_TEXT } from '../client/inbox-text.mjs';
import { ONBOARDING } from '../client/onboarding-text.mjs';
import { RUN_TEXT } from '../client/run-text.mjs';
import { installClientAssets } from '../client/assets.mjs';

const OWNER = 'owner';

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v37-'));
  const store = new Store(dir);
  return { dir, store, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('v3.7 Gap #2: failed dispatch stamps terminal run_history immediately and decorateRun never inflates duration', async () => {
  const { store, cleanup } = makeTempStore();
  try {
    const lineage = new RunLineageStore({ store });
    const coordinator = {
      runs: new Map(),
      get: () => { throw new StudioError('run-not-found'); },
      async dispatchAgentRun(_p, req) {
        req.onRunRegistered?.('run-fail-fast-1');
        throw new StudioError('subscription-token-expired', 'Antigravity short-lived token expired');
      },
    };
    await assert.rejects(
      () => dispatchAgentRpc('agent.dispatch', {
        op_id: 'op-fail-1', environment_id: 'ws-1', session_id: 'sess-1', backend: 'agy', model: 'subscription/gemini-helium-high',
      }, undefined, OWNER, { coordinator, runLineage: lineage }),
      err => err?.code === 'subscription-token-expired',
    );
    const saved = lineage.journal.getRun(OWNER, 'run-fail-fast-1');
    assert.equal(saved.state, RunState.failed);
    assert.ok(saved.finished_at, 'failed dispatch must persist finished_at');
    assert.match(saved.error ?? '', /expired/i);

    // Self-heal legacy stuck running row even when post-restart live view has a much later updated_at (no 3h duration leak).
    const owner = store.principal;
    const oldStart = '2026-12-24T10:00:00.000Z';
    const oldUpdate = '2026-12-24T10:00:04.000Z';
    const restartTime = '2026-12-24T13:15:00.000Z';
    store.db.prepare(`
      INSERT INTO run_history(run_id, principal_id, environment_id, session_id, backend, model, state, last_seq, started_at, finished_at, created_at, updated_at)
      VALUES('run-legacy-stuck', ?, 'ws-1', 'sess-1', 'agy', 'subscription/gemini-helium-high', 'running', 0, ?, NULL, ?, ?)
    `).run(owner, oldStart, oldStart, oldUpdate);
    const decorated = lineage.decorateRun({
      run_id: 'run-legacy-stuck', environment_id: 'ws-1', session_id: 'sess-1',
      backend: 'agy', model: 'subscription/gemini-helium-high', state: RunState.failed, last_seq: 0,
      created_at: oldStart, updated_at: restartTime,
    });
    assert.ok((decorated.usage_summary?.duration_ms ?? 0) <= 10_000, `expected <=10s duration, got ${decorated.usage_summary?.duration_ms}`);
    const healed = lineage.journal.getRun(owner, 'run-legacy-stuck');
    assert.equal(healed.state, RunState.failed);
    assert.equal(healed.finished_at, oldUpdate);

    // reconcileStaleRunning must use last real activity timestamp instead of now().
    store.db.prepare(`
      INSERT INTO run_history(run_id, principal_id, environment_id, session_id, backend, model, state, last_seq, started_at, finished_at, created_at, updated_at)
      VALUES('run-stale-1', ?, 'ws-1', 'sess-1', 'codex', 'gpt-5', 'running', 1, '2026-12-24T08:00:00.000Z', NULL, '2026-12-24T08:00:00.000Z', '2026-12-24T08:00:05.000Z')
    `).run(owner);
    assert.equal(lineage.journal.reconcileStaleRunning(owner, new Set(), { nowMs: Date.parse('2026-12-24T12:00:00.000Z') }), 1);
    const reconciled = lineage.journal.getRun(owner, 'run-stale-1');
    assert.equal(reconciled.state, RunState.interrupted);
    assert.equal(reconciled.finished_at, '2026-12-24T08:00:05.000Z');
    assert.equal(reconciled.usage_summary.duration_ms, 5000);
    lineage.dispose();
  } finally {
    cleanup();
  }
});

test('v3.7 Gap #4: usage analytics merges provider-prefixed canonical model duplicates and tracks unpriced tokens', () => {
  const { store, cleanup } = makeTempStore();
  try {
    const nowMs = Date.parse('2026-12-24T12:00:00.000Z');
    const history = [
      { run_id: 'r1', environment_id: 'ws-a', backend: 'opencode', model: 'hroze-anthropic/deepseek-v4.1-flash', state: 'completed', started_at: '2026-12-24T08:00:00.000Z', finished_at: '2026-12-24T08:00:05.000Z', usage_summary: { total_tokens: 77400, cost_usd: 0 } },
      { run_id: 'r2', environment_id: 'ws-a', backend: 'opencode', model: 'hroze-openai/deepseek-v4.1-flash', state: 'completed', started_at: '2026-12-24T09:00:00.000Z', finished_at: '2026-12-24T09:00:05.000Z', usage_summary: { total_tokens: 21900, cost_usd: 0 } },
      { run_id: 'r3', environment_id: 'ws-a', backend: 'claude-code', model: 'hroze-anthropic/deepseek-v4.1-flash', state: 'completed', started_at: '2026-12-24T10:00:00.000Z', finished_at: '2026-12-24T10:00:05.000Z', usage_summary: { total_tokens: 50000, cost_usd: 0.25 } },
    ];
    const report = buildUsageAnalytics(OWNER, { days: 14 }, {
      store,
      workspaces: { list: () => [{ workspace_id: 'ws-a', name: 'Sandbox' }] },
      runLineage: { journal: { hasTables: () => true, listHistory: () => history } },
      nowMsFn: () => nowMs,
    });
    const opencodeRows = report.by_model.filter(m => m.backend === 'opencode');
    assert.equal(opencodeRows.length, 1, 'opencode rows for same canonical model must be merged');
    assert.equal(opencodeRows[0].model, 'deepseek-v4.1-flash');
    assert.equal(opencodeRows[0].runs, 2);
    assert.equal(opencodeRows[0].tokens, 99300);
    assert.equal(opencodeRows[0].unpriced_tokens, 99300);
    assert.deepEqual(opencodeRows[0].routes, ['hroze-anthropic/deepseek-v4.1-flash', 'hroze-openai/deepseek-v4.1-flash']);
    assert.equal(report.summary.unpriced_tokens, 99300);
  } finally {
    cleanup();
  }
});

test('v3.7 Gap #8: scheduled automatic SQLite backup RPCs and due runner execute & verify backups', async () => {
  const { store, cleanup } = makeTempStore();
  try {
    assert.ok(OPS_AUDIT_RPC_METHODS.includes('state.backup.schedule.get'));
    assert.ok(OPS_AUDIT_RPC_METHODS.includes('state.backup.schedule.set'));
    const t0 = new Date('2026-12-24T10:00:00.000Z');
    const init = await dispatchOpsAuditRpc('state.backup.schedule.get', {}, OWNER, { store });
    assert.equal(init.schedule.enabled, false);
    assert.equal(runScheduledBackupIfDue({ store, clock: () => t0 }).reason, 'disabled');

    const saved = await dispatchOpsAuditRpc('state.backup.schedule.set', { enabled: true, interval_hours: 6, keep: 7 }, OWNER, { store, clock: () => t0 });
    assert.equal(saved.schedule.enabled, true);
    assert.equal(saved.schedule.interval_hours, 6);
    assert.equal(saved.schedule.keep, 7);
    assert.equal(saved.schedule.next_run_at, '2026-12-24T16:00:00.000Z');

    // Before due -> skipped
    const early = runScheduledBackupIfDue({ store, clock: () => new Date('2026-12-24T12:00:00.000Z') });
    assert.equal(early.ran, false);
    assert.equal(early.reason, 'not-due');

    // At due time -> creates verified backup & advances next_run_at
    const dueTime = new Date('2026-12-24T16:05:00.000Z');
    const dueRes = runScheduledBackupIfDue({ store, clock: () => dueTime });
    assert.equal(dueRes.ran, true);
    assert.match(dueRes.backup.backup_id, /-auto$/);
    assert.equal(dueRes.schedule.last_status, 'verified');
    assert.equal(dueRes.schedule.next_run_at, '2026-12-24T22:05:00.000Z');
    assert.equal(readBackupSchedule(store).last_backup_id, dueRes.backup.backup_id);

    const listed = await dispatchOpsAuditRpc('state.backup.list', {}, OWNER, { store });
    assert.equal(listed.schedule.enabled, true);
    assert.equal(listed.backups.length, 1);
  } finally {
    cleanup();
  }
});

test('v3.7 Gap #9 & #7: Mobile PWA serves bilingual ZH/EN overview, zero #162 leaks in UI copy & valid 5-asset ESM bundle', () => {
  const http = createMobileApprovalHttp({ notifyService: {}, admit: () => ({ ok: true }) });
  let html = '';
  let js = '';
  http.handlePwa({ method: 'GET', url: '/agent-studio-mobile/' }, { setHeader() {}, end(b) { html = String(b); } });
  http.handlePwa({ method: 'GET', url: '/agent-studio-mobile/app.mjs' }, { setHeader() {}, end(b) { js = String(b); } });
  assert.match(html, /id="lang-btn"/);
  assert.match(html, /id="overview"/);
  assert.match(js, /All clear — no pending approvals\./);
  assert.match(js, /随身审批/);
  assert.match(js, /主机状态与近期运行/);

  // Symmetric EN/ZH dictionaries + zero internal (#162) issue references in user-facing copy
  for (const dict of [AUTOMATION_TEXT, INBOX_TEXT, ONBOARDING, RUN_TEXT]) {
    assert.deepEqual(Object.keys(dict.en).sort(), Object.keys(dict.zh).sort());
    for (const lang of ['en', 'zh']) {
      for (const [k, v] of Object.entries(dict[lang])) {
        if (typeof v === 'string') assert.ok(!v.includes('#162'), `unexpected internal #162 in ${lang}.${k}: ${v}`);
      }
    }
  }

  // Command palette uses capture-phase keydown listener
  const cmdPaletteSrc = readFileSync(new URL('../client/command-palette.mjs', import.meta.url), 'utf8');
  assert.match(cmdPaletteSrc, /addEventListener\?\.\('keydown', onKey, true\)/);

  // 5-asset ESM bundle syntax check
  const routes = new Map();
  installClientAssets({ webServer: { register: r => { routes.set(r.path, r.handler); return () => {}; } }, admit: () => ({ ok: true }) });
  assert.equal(routes.size, 5);
  for (const [p, handler] of routes) {
    if (!p.endsWith('.mjs')) continue;
    let body = '';
    handler({ method: 'GET' }, { setHeader() {}, end(b) { body = b.toString('utf8'); } });
    const tmp = join(tmpdir(), `as-v37-${p.split('/').pop()}`);
    writeFileSync(tmp, body);
    execFileSync('node', ['--check', tmp]);
    unlinkSync(tmp);
  }
});

test('v3.7 Gap #1: isRunNotFoundRpcError treats run-replay-expired as evicted and stops reconcile retry loops', async () => {
  assert.equal(isRunNotFoundRpcError(new StudioError('daemon-rpc-error', 'agent.attach: run-not-found')), true);
  assert.equal(isRunNotFoundRpcError(new StudioError('daemon-rpc-error', 'agent.attach: run-replay-expired')), true);
  assert.equal(isRunNotFoundRpcError(new StudioError('daemon-rpc-error', 'agent.attach: busy')), false);
  assert.equal(isRunNotFoundRpcError(new StudioError('daemon-disconnected', 'run-replay-expired')), false);

  const { store, cleanup } = makeTempStore();
  try {
    const owner = store.principal;
    const envId = 'ws-evict-1';
    const runId = 'run-expired-ttl-1';
    store.db.prepare('INSERT INTO deployment(key, value) VALUES(?, ?)').run(
      `agent_run_binding:${runId}`,
      JSON.stringify({
        run_id: runId, op_id: 'op-expired-1', principal_id: owner,
        environment_id: envId, session_id: 'sess-1', backend: 'codex',
        model: 'gpt-5', dispatch_seq: 1, created_at: '2026-12-24T10:00:00.000Z', evicted: false,
      }),
    );
    let attachCalls = 0;
    const daemon = {
      onEvent: () => () => {},
      async attachActiveRuns() { return []; },
      async listAgents() { return []; },
      async attachAgent(id) {
        attachCalls += 1;
        assert.equal(id, runId);
        throw new StudioError('daemon-rpc-error', 'agent.attach: run-replay-expired');
      },
    };
    const coord = new AgentRunCoordinator({ store, resolveEnv: async () => ({ daemon }) });
    await coord.reconcileEnvironment(envId, daemon);
    assert.equal(attachCalls, 1);
    const saved = JSON.parse(store.db.prepare('SELECT value FROM deployment WHERE key=?').get(`agent_run_binding:${runId}`).value);
    assert.equal(saved.evicted, true, 'expired binding must be marked evicted');

    // Second reconcile must skip the evicted binding completely (zero repeated attach warnings).
    await coord.reconcileEnvironment(envId, daemon);
    assert.equal(attachCalls, 1);
  } finally {
    cleanup();
  }
});
