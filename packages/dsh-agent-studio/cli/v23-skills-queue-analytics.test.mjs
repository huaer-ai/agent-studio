// v2.3 Verification Tests:
// 1. P1-4 Unified Remote Skills / Rules / Prompt Templates Library & Real Subprocess Workspace Sync
// 2. P2-6A Structured In-Session Prompt Queue (add, edit, reorder, remove, clear, persistence)
// 3. P2-6B Daily / Project / Model Cost & Usage Trend Analytics + Soft Budget Alerts
// 4. EN/ZH copy symmetry, RPC dispatch & 5-asset ESM client bundle integrity
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentState, Store } from '../store.mjs';
import { STUDIO_UX_RPC_METHODS, dispatchStudioUxRpc } from './studio-ux-rpc.mjs';
import { normalizeSkillSlug } from './skills-templates.mjs';
import { buildUsageAnalytics } from './usage-analytics.mjs';
import { INBOX_TEXT } from '../client/inbox-text.mjs';
import { installClientAssets } from '../client/assets.mjs';

const OWNER = 'owner';

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v23-store-'));
  const store = new Store(dir);
  return { store, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function makeLocalSubprocess() {
  return {
    spawn: ({ argv, cwd }) => {
      const child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
      let errBuf = '';
      child.stderr.on('data', d => { errBuf += d.toString('utf8'); });
      const done = new Promise(resolve => child.on('close', exitCode => resolve({ exitCode: exitCode ?? 1 })));
      return {
        stdin: child.stdin,
        done,
        collected: { stderr: { readFrom: () => ({ text: errBuf }) } },
      };
    },
  };
}

test('v2.3 P1-4: Skills / Rules / Prompt Templates CRUD and zero-SSH subprocess sync to workspace', async () => {
  const { store, cleanup } = makeTempStore();
  const wsDir = mkdtempSync(join(tmpdir(), 'as-v23-ws-'));
  try {
    const ws = {
      workspace_id: 'ws-sync-1', name: 'demo', state: EnvironmentState.ready,
      connection: { state: ChannelState.connected }, anchor_path: wsDir, remote_root: wsDir,
    };
    const workspaces = { get: (_p, id) => (id === ws.workspace_id ? ws : null) };
    const router = { serving: () => ({ subprocess: makeLocalSubprocess(), root: wsDir }) };

    for (const m of ['skills.list', 'skills.save', 'skills.remove', 'skills.sync_workspace']) {
      assert.ok(STUDIO_UX_RPC_METHODS.has(m), `expected RPC ${m}`);
    }

    const initial = await dispatchStudioUxRpc('skills.list', { workspace_id: ws.workspace_id }, undefined, OWNER, { store, workspaces });
    assert.ok(initial.items.length >= 4);
    assert.equal(initial.counts.rule >= 1, true);

    const saved = await dispatchStudioUxRpc('skills.save', {
      name: 'API Contract Audit',
      kind: 'skill',
      description: 'Verify REST & RPC schema backwards compatibility',
      content: 'Check every RPC payload field and error code before shipping.',
    }, undefined, OWNER, { store, workspaces });
    assert.equal(saved.item.slug, 'api-contract-audit');
    assert.equal(saved.item.kind, 'skill');

    const syncRes = await dispatchStudioUxRpc('skills.sync_workspace', {
      workspace_id: ws.workspace_id,
      include_claude_commands: true,
    }, undefined, OWNER, { store, workspaces, router });
    assert.ok(syncRes.synced_count >= 3);
    assert.ok(existsSync(join(wsDir, '.agent-studio/skills/api-contract-audit.md')));
    assert.ok(existsSync(join(wsDir, '.claude/commands/api-contract-audit.md')));
    assert.ok(existsSync(join(wsDir, '.agent-studio/rules/safe-remote-ops.md')));
    assert.match(readFileSync(join(wsDir, '.agent-studio/skills/api-contract-audit.md'), 'utf8'), /API Contract Audit/);

    const listedAfter = await dispatchStudioUxRpc('skills.list', { workspace_id: ws.workspace_id }, undefined, OWNER, { store, workspaces });
    assert.equal(listedAfter.last_sync?.synced_count, syncRes.synced_count);

    // Built-ins cannot be removed; custom items can
    await assert.rejects(
      () => dispatchStudioUxRpc('skills.remove', { id: 'builtin:pr-security-review' }, undefined, OWNER, { store }),
      err => err?.code === 'invalid-input',
    );
    const rm = await dispatchStudioUxRpc('skills.remove', { id: saved.item.id }, undefined, OWNER, { store });
    assert.equal(rm.removed, true);

    assert.equal(normalizeSkillSlug('My Skill_01!'), 'my-skill_01');
  } finally {
    cleanup();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('v2.3 P2-6A: Structured In-Session Prompt Queue add, edit, reorder, remove & clear', async () => {
  const { store, cleanup } = makeTempStore();
  try {
    assert.ok(STUDIO_UX_RPC_METHODS.has('queue.list'));
    assert.ok(STUDIO_UX_RPC_METHODS.has('queue.mutate'));

    const r1 = await dispatchStudioUxRpc('queue.mutate', { session_id: 'sess-1', action: 'add', text: 'First follow-up' }, undefined, OWNER, { store });
    const r2 = await dispatchStudioUxRpc('queue.mutate', { session_id: 'sess-1', action: 'add', text: 'Second follow-up' }, undefined, OWNER, { store });
    assert.equal(r2.items.length, 2);

    const edited = await dispatchStudioUxRpc('queue.mutate', {
      session_id: 'sess-1', action: 'edit', item_id: r1.item.id, text: 'First follow-up (refined)',
    }, undefined, OWNER, { store });
    assert.equal(edited.items[0].text, 'First follow-up (refined)');

    const moved = await dispatchStudioUxRpc('queue.mutate', {
      session_id: 'sess-1', action: 'move', item_id: r2.item.id, direction: 'up',
    }, undefined, OWNER, { store });
    assert.equal(moved.items[0].id, r2.item.id);
    assert.equal(moved.items[1].id, r1.item.id);

    const listed = await dispatchStudioUxRpc('queue.list', { session_id: 'sess-1' }, undefined, OWNER, { store });
    assert.deepEqual(listed.items.map(i => i.id), [r2.item.id, r1.item.id]);

    const removed = await dispatchStudioUxRpc('queue.mutate', { session_id: 'sess-1', action: 'remove', item_id: r2.item.id }, undefined, OWNER, { store });
    assert.equal(removed.items.length, 1);

    const cleared = await dispatchStudioUxRpc('queue.mutate', { session_id: 'sess-1', action: 'clear' }, undefined, OWNER, { store });
    assert.equal(cleared.items.length, 0);
  } finally {
    cleanup();
  }
});

test('v2.3 P2-6B: Daily / Project / Model Usage Analytics & Soft Budget Alerts (ok / warn / over)', async () => {
  const { store, cleanup } = makeTempStore();
  try {
    assert.ok(STUDIO_UX_RPC_METHODS.has('usage.analytics'));
    assert.ok(STUDIO_UX_RPC_METHODS.has('usage.budget.set'));

    const nowMs = Date.parse('2026-12-23T12:00:00.000Z');
    const history = [
      { run_id: 'r1', environment_id: 'ws-a', backend: 'claude-code', model: 'claude-sonnet-4-6', state: 'completed', started_at: '2026-12-23T08:00:00.000Z', finished_at: '2026-12-23T08:01:00.000Z', usage_summary: { total_tokens: 12000, cost_usd: 4.2 } },
      { run_id: 'r2', environment_id: 'ws-a', backend: 'codex', model: 'gpt-5.4', state: 'failed', started_at: '2026-12-23T09:00:00.000Z', finished_at: '2026-12-23T09:00:30.000Z', usage_summary: { total_tokens: 3000, cost_usd: 1.0 } },
      { run_id: 'r3', environment_id: 'ws-b', backend: 'codex', model: 'gpt-5.4', state: 'completed', started_at: '2026-12-22T15:00:00.000Z', finished_at: '2026-12-22T15:02:00.000Z', usage_summary: { total_tokens: 8000, cost_usd: 2.5 } },
    ];
    const runLineage = { journal: { hasTables: () => true, listHistory: () => history } };
    const workspaces = { list: () => [{ workspace_id: 'ws-a', name: 'Frontend App' }, { workspace_id: 'ws-b', name: 'Backend API' }] };

    // Set soft daily budget $6 -> todayCost $5.2 => 87% ('warn')
    await dispatchStudioUxRpc('usage.budget.set', { daily_usd: 6, monthly_usd: 100 }, undefined, OWNER, { store });
    const warnReport = buildUsageAnalytics(OWNER, { days: 7 }, { store, workspaces, runLineage, nowMsFn: () => nowMs });
    assert.equal(warnReport.daily.length, 7);
    assert.equal(warnReport.summary.total_runs, 3);
    assert.equal(warnReport.summary.success_rate_pct, 67);
    assert.equal(warnReport.summary.total_tokens, 23000);
    assert.equal(warnReport.summary.total_cost_usd, 7.7);
    assert.equal(warnReport.summary.today_cost_usd, 5.2);
    assert.equal(warnReport.budget.status, 'warn');
    assert.equal(warnReport.by_workspace[0].name, 'Frontend App');
    assert.equal(warnReport.by_model[0].backend, 'claude-code');

    // Lower daily budget to $5 -> todayCost $5.2 => 104% ('over')
    await dispatchStudioUxRpc('usage.budget.set', { daily_usd: 5, monthly_usd: 100 }, undefined, OWNER, { store });
    const overReport = buildUsageAnalytics(OWNER, { days: 7 }, { store, workspaces, runLineage, nowMsFn: () => nowMs });
    assert.equal(overReport.budget.status, 'over');
  } finally {
    cleanup();
  }
});

test('v2.3 EN/ZH copy parity and 5-asset ESM bundle integrity', () => {
  assert.deepEqual(Object.keys(INBOX_TEXT.en).sort(), Object.keys(INBOX_TEXT.zh).sort());
  const routes = new Map();
  installClientAssets({ webServer: { register: r => { routes.set(r.path, r.handler); return () => {}; } }, admit: () => ({ ok: true }) });
  assert.equal(routes.size, 5);
  for (const [p, handler] of routes) {
    if (!p.endsWith('.mjs')) continue;
    let body = '';
    handler({ method: 'GET' }, { setHeader() {}, end(b) { body = b.toString('utf8'); } });
    const tmp = join(tmpdir(), `as-v23-${p.split('/').pop()}`);
    writeFileSync(tmp, body);
    execFileSync('node', ['--check', tmp]);
    unlinkSync(tmp);
    if (p.endsWith('workspaces-tab.mjs')) {
      for (const tok of [
        'createCockpitSkillsDrawer', 'createCockpitQueueDrawer', 'createRunsAnalyticsPanel',
        'scripts-subtab-skills', 'runs-subtab-queue', 'runs-view-analytics',
      ]) {
        assert.ok(body.includes(tok), `expected ${tok} in workspaces-tab.mjs`);
      }
    }
  }
});
