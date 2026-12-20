// End-to-end integration tests for v0.7:
// - Track 1 (M8): Declarative ACP/CLI Harness resolution, capability fail-closed & RPC/CLI
// - Track 2 (D6-B): SQLite Schema 19 RunJournal cross-restart tree/replay, target-side agent.diff,
//                   persisted mark_read, K11 pruning, and safe workspace.worktree.batch_remove
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, CURRENT_SCHEMA_VERSION, EnvironmentKind, EnvironmentState, Store } from '../store.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { RunLineageStore } from './run-lineage.mjs';
import { createRpcDispatcher } from './rpc-dispatch.mjs';
import { GitService } from '../git/git-service.mjs';
import { PHASE_B_COMMANDS } from './phase-b-commands.mjs';
import { parseArgs } from './args.mjs';
import { RUN_TEXT } from '../client/run-text.mjs';

function makeLocalGitService(root) {
  return new GitService({
    root,
    sandbox: false,
    run: (argv, { cwd, env, signal } = {}) => new Promise((resolve, reject) => {
      execFile(argv[0], argv.slice(1), { cwd, env, signal, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number') return reject(err);
        resolve({ exitCode: err ? err.code : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), truncated: false });
      });
    }),
  });
}

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function initGitRepo(dir) {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com',
  };
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
  writeFileSync(join(dir, 'app.txt'), 'line1\nline2\n', 'utf8');
  execFileSync('git', ['add', 'app.txt'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, env: gitEnv, encoding: 'utf8' }).trim();
}

describe('v0.7 Track 2 · D6-B Persistent Run Journal (Schema 19), Cross-Restart Tree, Replay & Diff', () => {
  it('persists parent->child runs & redacted events across restart, supports mark_read & K11 prune', async () => {
    const tmp = makeTempDir('as-v07-journal-');
    const dbPath = join(tmp.dir, 'studio.db');
    try {
      const store1 = new Store(dbPath);
      assert.equal(CURRENT_SCHEMA_VERSION, 19);
      const principal = store1.principal;
      const listeners = new Map();
      const fakeCoord = {
        runs: new Map(),
        subscribe: (runId, fn) => { listeners.set(runId, fn); return () => listeners.delete(runId); },
        get: (_p, id) => {
          const r = fakeCoord.runs.get(id);
          if (!r) throw new Error('run-not-found');
          return r;
        },
        list: () => [...fakeCoord.runs.values()],
      };
      const lineage1 = new RunLineageStore({ coordinator: fakeCoord, store: store1 });

      const parentRun = { run_id: 'run-parent', environment_id: 'ws-1', session_id: 's-1', backend: 'claude-code', model: 'claude-opus-4-6', state: RunState.running, last_seq: 0, created_at: '2026-12-20T00:00:00.000Z' };
      const childRun = { run_id: 'run-child', environment_id: 'ws-1', session_id: 's-2', backend: 'harness:muse-code', model: '', state: RunState.running, last_seq: 0, created_at: '2026-12-20T00:01:00.000Z' };
      fakeCoord.runs.set(parentRun.run_id, parentRun);
      fakeCoord.runs.set(childRun.run_id, childRun);

      lineage1.recordDispatched(principal, parentRun, { parent_session_id: 'orch-1', label: 'planner' });
      lineage1.recordDispatched(principal, childRun, { parent_session_id: 'orch-1', parent_run_id: 'run-parent', label: 'muse-worker' });
      lineage1.recordEvent('run-child', { seq: 1, kind: 'assistant_delta', data: { text: 'token sk-1234567890abcdef leaked? no!' } });
      lineage1.recordEvent('run-child', { seq: 2, kind: 'exited', data: { exit_code: 0, state: 'completed' } });
      lineage1.dispose();
      store1.close();

      // Simulate fresh central dsh restart on the exact same SQLite DB
      const store2 = new Store(dbPath);
      const lineage2 = new RunLineageStore({ store: store2 });
      const dispatch = createRpcDispatcher({
        store: store2,
        hosts: { list: () => [], get: () => { throw new Error('no'); } },
        workspaces: { list: () => [], get: () => { throw new Error('no'); } },
        profiles: { assigned: () => null },
        coordinator: { list: () => [] },
        runLineage: lineage2,
      });

      const tree = await dispatch('agent.history', { tree: true }, undefined, principal);
      assert.equal(tree.count, 2);
      assert.equal(tree.roots.length, 1);
      assert.equal(tree.roots[0].run_id, 'run-parent');
      assert.equal(tree.roots[0].children.length, 1);
      assert.equal(tree.roots[0].children[0].run_id, 'run-child');
      assert.equal(tree.roots[0].children[0].root_run_id, 'run-parent');
      assert.equal(tree.roots[0].children[0].state, RunState.completed);

      const replayed = await dispatch('agent.replay', { run_id: 'run-child', after_seq: 0 }, undefined, principal);
      assert.equal(replayed.events.length, 2);
      assert.equal(replayed.events[0].data.text.includes('sk-1234567890'), false, 'secrets must be redacted in run_events');
      assert.match(replayed.events[0].data.text, /\[REDACTED\]/);

      const marked = await dispatch('agent.mark_read', { run_id: 'run-child', read: true }, undefined, principal);
      assert.equal(marked.run.read, true);
      const unreadOnly = await dispatch('agent.history', { include_read: false }, undefined, principal);
      assert.equal(unreadOnly.runs.some(r => r.run_id === 'run-child'), false);

      // K11 retention pruning: backdate completed child run 40 days -> deleted + cascades run_events; running parent survives
      store2.db.prepare('UPDATE run_history SET finished_at=?, updated_at=? WHERE run_id=?').run('2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', 'run-child');
      const pruned = lineage2.journal.pruneOldHistory(30, Date.parse('2026-12-20T00:00:00.000Z'));
      assert.equal(pruned, 1);
      assert.equal(store2.db.prepare('SELECT COUNT(*) AS n FROM run_events WHERE run_id=?').get('run-child').n, 0, 'run_events must cascade delete');
      assert.ok(lineage2.journal.getRun(principal, 'run-parent'), 'active running run must not be pruned');
      lineage2.dispose();
      store2.close();
    } finally {
      tmp.cleanup();
    }
  });

  it('computes and caches target-side per-turn Git diff summary via agent.diff', async () => {
    const tmp = makeTempDir('as-v07-diff-');
    try {
      const repoDir = join(tmp.dir, 'repo');
      execFileSync('mkdir', ['-p', repoDir]);
      initGitRepo(repoDir);
      writeFileSync(join(repoDir, 'app.txt'), 'line1\nline2-edited\nline3-added\n', 'utf8');
      writeFileSync(join(repoDir, 'new-file.txt'), 'hello\n', 'utf8');

      const store = new Store(join(tmp.dir, 'studio.db'));
      const principal = store.principal;
      const gitSvc = makeLocalGitService(repoDir);
      const ws = { workspace_id: 'ws-diff', name: 'repo', host_id: 'h1', anchor_path: repoDir, state: EnvironmentState.ready, connection: { state: ChannelState.connected } };
      const lineage = new RunLineageStore({ store });
      lineage.recordDispatched(principal, { run_id: 'run-diff-1', environment_id: 'ws-diff', session_id: 's1', backend: 'codex', state: RunState.completed, last_seq: 3 });

      const dispatch = createRpcDispatcher({
        store,
        hosts: { list: () => [] },
        workspaces: { get: () => ws, list: () => [ws] },
        profiles: { assigned: () => null },
        git: { for: () => gitSvc },
        coordinator: { list: () => [] },
        runLineage: lineage,
      });

      const first = await dispatch('agent.diff', { run_id: 'run-diff-1' }, undefined, principal);
      assert.equal(first.cached, false);
      assert.equal(first.diff_summary.dirty, true);
      assert.equal(first.diff_summary.additions, 2);
      assert.equal(first.diff_summary.deletions, 1);
      assert.equal(first.diff_summary.total_files, 2);
      assert.equal(first.diff_summary.execution_location, 'host');

      const second = await dispatch('agent.diff', { run_id: 'run-diff-1' }, undefined, principal);
      assert.equal(second.cached, true);
      assert.equal(second.diff_summary.additions, 2);

      lineage.dispose();
      store.close();
    } finally {
      tmp.cleanup();
    }
  });

  it('safely dry-runs and batch-removes ONLY clean inactive managed worktrees (never dirty, active, or non-worktrees)', async () => {
    const tmp = makeTempDir('as-v07-prune-');
    try {
      const cleanDir = join(tmp.dir, 'wt-clean');
      const dirtyDir = join(tmp.dir, 'wt-dirty');
      const activeDir = join(tmp.dir, 'wt-active');
      const plainDir = join(tmp.dir, 'plain-dir');
      for (const d of [cleanDir, dirtyDir, activeDir, plainDir]) {
        execFileSync('mkdir', ['-p', d]);
      }
      const cleanHead = initGitRepo(cleanDir);
      const dirtyHead = initGitRepo(dirtyDir);
      writeFileSync(join(dirtyDir, 'app.txt'), 'dirty edit\n', 'utf8');
      const activeHead = initGitRepo(activeDir);

      const store = new Store(join(tmp.dir, 'studio.db'));
      const principal = store.principal;
      const wsList = [
        { workspace_id: 'ws-clean', name: 'task-clean', host_id: 'h1', kind: EnvironmentKind.host, anchor_path: cleanDir, state: EnvironmentState.ready, connection: { state: ChannelState.connected }, worktree: { branch: 'as/clean', base_commit: cleanHead, has_upstream: true } },
        { workspace_id: 'ws-dirty', name: 'task-dirty', host_id: 'h1', kind: EnvironmentKind.host, anchor_path: dirtyDir, state: EnvironmentState.ready, connection: { state: ChannelState.connected }, worktree: { branch: 'as/dirty', base_commit: dirtyHead, has_upstream: true } },
        { workspace_id: 'ws-active', name: 'task-active', host_id: 'h1', kind: EnvironmentKind.host, anchor_path: activeDir, state: EnvironmentState.ready, connection: { state: ChannelState.connected }, worktree: { branch: 'as/active', base_commit: activeHead, has_upstream: true } },
        { workspace_id: 'ws-plain', name: 'user-repo', host_id: 'h1', kind: EnvironmentKind.host, anchor_path: plainDir, state: EnvironmentState.ready, connection: { state: ChannelState.connected }, worktree: null },
      ];
      const removedIds = [];
      const dispatch = createRpcDispatcher({
        store,
        hosts: { list: () => [] },
        workspaces: {
          list: () => wsList,
          remove: async (_p, id) => { removedIds.push(id); },
        },
        profiles: { assigned: () => null },
        git: { for: anchor => makeLocalGitService(anchor), forget: () => {} },
        transfers: { forget: () => {} },
        coordinator: {
          list: () => [{ run_id: 'r-act', environment_id: 'ws-active', state: RunState.running }],
          pruneWorkspace: () => {},
        },
      });

      const dry = await dispatch('workspace.worktree.batch_remove', { dry_run: true }, undefined, principal);
      assert.equal(dry.dry_run, true);
      assert.deepEqual(dry.eligible.map(e => e.workspace_id), ['ws-clean']);
      assert.equal(dry.skipped.find(s => s.workspace_id === 'ws-dirty')?.reason, 'dirty');
      assert.equal(dry.skipped.find(s => s.workspace_id === 'ws-active')?.reason, 'active-run');
      assert.equal(dry.skipped.some(s => s.workspace_id === 'ws-plain'), false);
      assert.equal(removedIds.length, 0);

      const exec = await dispatch('workspace.worktree.batch_remove', { dry_run: false }, undefined, principal);
      assert.deepEqual(exec.removed.map(r => r.workspace_id), ['ws-clean']);
      assert.deepEqual(removedIds, ['ws-clean']);

      // CLI guard: `worktree prune` requires --yes unless --dry-run is passed
      const calls = [];
      const io = { call: async (m, p) => { calls.push({ m, p }); return {}; } };
      assert.throws(() => PHASE_B_COMMANDS['worktree prune'].run(parseArgs([], PHASE_B_COMMANDS['worktree prune'].spec), io), /--yes/);
      await PHASE_B_COMMANDS['worktree prune'].run(parseArgs(['--dry-run'], PHASE_B_COMMANDS['worktree prune'].spec), io);
      assert.equal(calls[0].m, 'workspace.worktree.batch_remove');
      assert.equal(calls[0].p.dry_run, true);

      store.close();
    } finally {
      tmp.cleanup();
    }
  });
});

describe('v0.7 Track 1 · M8 Declarative Harness Control-Plane Dispatch & Fail-Closed Capability', () => {
  it('resolves built-in & Profile harnesses on agent.dispatch and fails closed on legacy daemons', async () => {
    const tmp = makeTempDir('as-v07-m8-');
    try {
      const store = new Store(join(tmp.dir, 'studio.db'));
      const principal = store.principal;
      const startPayloads = [];
      let daemonInfo = { harness_support: true };
      const fakeDaemon = {
        get lastInfo() { return daemonInfo; },
        onEvent: () => () => {},
        startAgent: async payload => {
          startPayloads.push(payload);
          return { run_id: payload.run_id, state: 'running', backend: payload.backend, last_seq: 1 };
        },
        attachAgent: async runId => ({ run_id: runId, state: 'running', last_seq: 1, truncated: false, events: [] }),
      };
      const coord = new AgentRunCoordinator({
        store,
        resolveEnv: async () => ({ workdir: '/workspace', daemon: fakeDaemon }),
      });
      const ws = { workspace_id: 'ws-m8', name: 'm8-ws', host_id: 'h-m8', state: EnvironmentState.ready, connection: { state: ChannelState.connected } };
      const profileContent = {
        harnesses: {
          'custom-bot': { protocol: 'ndjson', executable: '/opt/bot/bin/bot', args: ['--json'], prompt_mode: 'stdin' },
        },
      };
      const dispatch = createRpcDispatcher({
        store,
        hosts: { get: () => ({ host_id: 'h-m8', name: 'node1', tools: { muse: '/usr/bin/muse', grok: '/usr/bin/grok' } }), list: () => [] },
        workspaces: { get: () => ws, list: () => [ws] },
        profiles: { assigned: () => 'p1', assignedForExecution: () => ({ content: profileContent }), get: () => ({ content: profileContent }) },
        daemons: { getClient: () => fakeDaemon },
        coordinator: coord,
      });

      const presets = await dispatch('harness.presets', {}, undefined, principal);
      assert.equal(presets.presets.length, 5);

      const listed = await dispatch('harness.list', { host_id: 'h-m8' }, undefined, principal);
      assert.equal(listed.harnesses.find(h => h.id === 'muse-code')?.installed, true);
      assert.equal(listed.harnesses.find(h => h.id === 'custom-bot')?.source, 'profile');

      // Dispatch built-in preset harness:muse-code (ACP)
      const r1 = await dispatch('agent.dispatch', {
        op_id: 'op-m8-1', environment_id: 'ws-m8', session_id: 's-m8', backend: 'harness:muse-code', prompt: 'hello',
      }, undefined, principal);
      assert.equal(r1.backend, 'harness:muse-code');
      assert.equal(startPayloads[0].harness.protocol, 'acp');
      assert.equal(startPayloads[0].harness.executable, 'muse');

      // Dispatch Profile custom harness:custom-bot
      await dispatch('agent.dispatch', {
        op_id: 'op-m8-2', environment_id: 'ws-m8', session_id: 's-m8', backend: 'harness:custom-bot', prompt: 'run',
      }, undefined, principal);
      assert.equal(startPayloads[1].harness.executable, '/opt/bot/bin/bot');
      assert.equal(startPayloads[1].harness.prompt_mode, 'stdin');

      // Unknown harness fails closed
      await assert.rejects(() => dispatch('agent.dispatch', {
        op_id: 'op-m8-3', environment_id: 'ws-m8', session_id: 's-m8', backend: 'harness:missing-bot',
      }, undefined, principal), { code: 'harness-not-found' });

      // Older daemon lacking harness_support fails closed
      daemonInfo = { harness_support: false };
      await assert.rejects(() => dispatch('agent.dispatch', {
        op_id: 'op-m8-4', environment_id: 'ws-m8', session_id: 's-m8', backend: 'harness:grok-build',
      }, undefined, principal), { code: 'daemon-harness-unsupported' });

      store.close();
    } finally {
      tmp.cleanup();
    }
  });

  it('keeps EN and ZH RUN_TEXT keys 1-to-1 aligned for all v0.7 UI strings', () => {
    const enKeys = Object.keys(RUN_TEXT.en).sort();
    const zhKeys = Object.keys(RUN_TEXT.zh).sort();
    assert.deepEqual(enKeys, zhKeys);
  });
});
