import test from 'node:test';
import assert from 'node:assert/strict';
import { HostState } from '../store.mjs';
import { buildAttentionInbox } from './attention-inbox.mjs';
import { ibxIsSyntheticSession } from '../client/cockpit-inbox-drawer.mjs';
import { ssbComputeSessionBadgeState } from '../client/sidebar-session-badge.mjs';
import { ewUpdateTitleBadge } from '../client/event-widgets.mjs';
import { buildPaletteCommands } from '../client/command-palette.mjs';

test('Stage 9: buildAttentionInbox surfaces Autopilot awaiting_human and failed runs', () => {
  const res = buildAttentionInbox('owner', {}, {
    hosts: { list: () => [{ host_id: 'h1', name: 'arm64', state: HostState.ready }] },
    workspaces: { list: () => [{ workspace_id: 'w1', host_id: 'h1', name: 'demo', dsh_workspace_id: 'd1', kind: 'sandbox' }] },
    coordinator: { list: () => [] },
    runLineage: null,
    prReactions: { list: () => [] },
    autopilot: {
      listRuns: () => [
        { ap_run_id: 'ap-1', rule_id: 'r1', target_env_id: 'w1', state: 'awaiting_human', trigger_kind: 'cron', summary: 'Needs review', updated_at: '2026-12-24T09:00:00Z' },
        { ap_run_id: 'ap-2', rule_id: 'r1', target_env_id: 'w1', state: 'completed', trigger_kind: 'cron', updated_at: '2026-12-24T08:00:00Z' },
        { ap_run_id: 'ap-3', rule_id: 'r2', target_env_id: 'w1', state: 'failed', trigger_kind: 'webhook', error_code: 'verifier-failed', updated_at: '2026-12-24T08:30:00Z' },
      ],
    },
  });
  assert.equal(res.counts.autopilot, 2);
  assert.equal(res.counts.total_attention, 2);
  assert.equal(res.autopilot[0].ap_run_id, 'ap-1');
  assert.equal(res.autopilot[0].kind, 'autopilot');
  assert.equal(res.autopilot[1].ap_run_id, 'ap-3');
});

test('Stage 9: ibxIsSyntheticSession distinguishes synthetic background sessions from real user sessions', () => {
  assert.equal(ibxIsSyntheticSession('subagent-123'), true);
  assert.equal(ibxIsSyntheticSession('pr-fix-42'), true);
  assert.equal(ibxIsSyntheticSession('autopilot-abc'), true);
  assert.equal(ibxIsSyntheticSession('race-r1-c1'), true);
  assert.equal(ibxIsSyntheticSession('verifier-v9'), true);
  assert.equal(ibxIsSyntheticSession('sess-user-019abc'), false);
  assert.equal(ibxIsSyntheticSession(''), false);
});

test('Stage 9: ssbComputeSessionBadgeState computes pinned, offline, branch/dirty, and unread failed/done badges', () => {
  const st1 = ssbComputeSessionBadgeState({
    sessionId: 's1',
    ws: { host_id: 'h1', kind: 'sandbox', connection: { state: 'disconnected' }, worktree: { branch: 'feat/x' } },
    host: { host_id: 'h1', name: 'arm64', state: 'ready', daemon_online: false },
    runs: [],
    historyRuns: [{ session_id: 's1', state: 'failed', read_at: null }],
    sessionMeta: { pinned: true, branch: 'feat/x', diff_additions: 12, diff_deletions: 3 },
    pendingApprovals: [],
  });
  assert.equal(st1.pinned, true);
  assert.equal(st1.offline, true);
  assert.equal(st1.branch, 'feat/x');
  assert.equal(st1.dirty, true);
  assert.equal(st1.diffAdds, 12);
  assert.equal(st1.hasUnreadFailed, true);

  const st2 = ssbComputeSessionBadgeState({
    sessionId: 's2',
    ws: { host_id: 'h1', kind: 'host', connection: { state: 'connected' } },
    host: { host_id: 'h1', name: 'arm64', state: 'ready', daemon_online: true },
    runs: [],
    historyRuns: [{ session_id: 's2', state: 'completed', read_at: null }],
    sessionMeta: null,
    pendingApprovals: [],
  });
  assert.equal(st2.offline, false);
  assert.equal(st2.hasUnreadDone, true);
  assert.equal(st2.hasUnreadFailed, false);
});

test('Stage 9: ewUpdateTitleBadge adds, updates, and cleanly clears (N) browser tab badge', () => {
  const doc = { title: 'DeepSeek Harness' };
  ewUpdateTitleBadge(3, doc);
  assert.equal(doc.title, '(3) DeepSeek Harness');
  ewUpdateTitleBadge(1, doc);
  assert.equal(doc.title, '(1) DeepSeek Harness');
  ewUpdateTitleBadge(0, doc);
  assert.equal(doc.title, 'DeepSeek Harness');
});

test('Stage 9: Cmd+K command palette exposes secondary Workbench tools directly', () => {
  const opened = [];
  const cmds = buildPaletteCommands({
    data: {},
    isZh: true,
    handlers: { openWorkbenchSection: sec => opened.push(sec) },
  });
  for (const id of ['wb-scripts', 'wb-race', 'wb-worktree', 'wb-preview', 'wb-terminal']) {
    const item = cmds.find(c => c.id === id);
    assert.ok(item, `Cmd+K must include ${id}`);
    item.run();
  }
  assert.deepEqual(opened, ['scripts', 'race', 'worktree', 'preview', 'terminal']);
});
