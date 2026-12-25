// Wave 3 UX Polish tests:
// 1. Direct 1-on-1 session post-turn Auto-Check background hook + last_result + Dock Pill & Failure Strip UI.
// 2. Durable MissionTracker blackboard persistence across restarts (including stale running -> interrupted normalization).
// 3. Real-Git zero-AI 1-click conflict resolution (`file_resolutions`: `use_source` / `keep_target`) under atomic checkpoint.
// 4. Visual micro-polishes: cross-workspace MissionBoardCard, failed run 1-line error hint, explicit backend on RunRetryBar, conflict buttons.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ChannelState, EnvironmentState, Store } from '../store.mjs';
import { GitService } from '../git/git-service.mjs';
import { MissionTracker } from './mission-tracker.mjs';
import { attachDirectTurnAutoCheck, clearWorkspaceAutoCheckCache } from './workspace-autocheck.mjs';
import { dispatchCollabRpc } from './collab-rpc.mjs';
import { integrateWorktrees } from './worktree-integrate.mjs';
import { createAutoCheckDockPill, createAutoCheckFailureStrip } from '../client/mission-board-ui.mjs';
import { createCockpitRunsDrawer } from '../client/cockpit-run-strip.mjs';
import { createRunRetryBar } from '../client/super-agent-launcher-ui.mjs';
import { createWorktreeIntegratePanel } from '../client/worktree-integrate-ui.mjs';
import { ONBOARDING } from '../client/onboarding-text.mjs';

const execFileAsync = promisify(execFile);

function makeLocalSubprocess() {
  return {
    spawn({ argv, cwd, stdio, signal }) {
      let stdout = '';
      let stderr = '';
      const child = spawn(argv[0], argv.slice(1), { cwd, stdio: [stdio?.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', d => { stdout += d.toString('utf8'); });
      child.stderr.on('data', d => { stderr += d.toString('utf8'); });
      const onAbort = () => { try { child.kill('SIGKILL'); } catch { /* ignore */ } };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      const done = new Promise(resolve => {
        child.on('close', code => {
          signal?.removeEventListener?.('abort', onAbort);
          resolve({ exitCode: code ?? -1 });
        });
      });
      return {
        stdin: child.stdin,
        done,
        collected: {
          stdout: { readFrom: () => ({ text: stdout }) },
          stderr: { readFrom: () => ({ text: stderr }) },
        },
      };
    },
  };
}

function makeFakeReact(states = []) {
  let idx = 0;
  return {
    Fragment: Symbol.for('react.fragment'),
    createElement(type, props, ...children) { return { type, props: props ?? {}, children }; },
    useState(init) {
      const i = idx++;
      const val = i < states.length ? states[i] : (typeof init === 'function' ? init() : init);
      return [val, () => {}];
    },
    useEffect() {},
    useRef(init) { return { current: init }; },
  };
}

function collectNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  out.push(node);
  if (Array.isArray(node.children)) {
    for (const c of node.children) collectNodes(c, out);
  }
  return out;
}

test('attachDirectTurnAutoCheck runs on direct completed runs, skips subagents, caches last_result & renders Dock UI', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-wave3-ac-'));
  const store = new Store(join(dir, 'state.sqlite'));
  clearWorkspaceAutoCheckCache();
  try {
    const principal = 'owner';
    const ws = {
      workspace_id: 'ws-direct', host_id: 'h1', name: 'direct-app', remote_root: dir, anchor_path: '/a/direct',
      state: EnvironmentState.ready, connection: { state: ChannelState.connected },
    };
    const workspaces = { get: (_p, id) => { if (id === ws.workspace_id) return ws; throw new Error('missing'); }, list: () => [ws] };
    const router = { serving: () => ({ subprocess: makeLocalSubprocess(), root: dir }) };
    const deps = { store, workspaces, router };

    await dispatchCollabRpc('workspace.autocheck.set', {
      workspace_id: ws.workspace_id, enabled: true, command: 'echo "lint error on line 7" >&2 && exit 1', timeout_sec: 15, max_auto_fix_rounds: 1,
    }, undefined, principal, deps);

    let subListener = null;
    const coordinator = { subscribeAll: fn => { subListener = fn; return () => { subListener = null; }; } };
    const published = [];
    const detach = attachDirectTurnAutoCheck({
      principal, workspaces, router, store, coordinator, hub: { publish: ev => published.push(ev) },
    });

    // Subagent run must be skipped by direct-turn hook.
    subListener({ kind: 'exited', run: { run_id: 'r-sub', environment_id: ws.workspace_id, session_id: 'subagent-1', state: 'completed' } });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(published.length, 0);

    // Direct session run triggers background Auto-Check and caches last_result!
    subListener({ kind: 'exited', run: { run_id: 'r-dir', environment_id: ws.workspace_id, session_id: 'sess-user-1', state: 'completed' } });
    for (let i = 0; i < 40 && published.length === 0; i += 1) await new Promise(r => setTimeout(r, 25));
    assert.equal(published.length, 1);
    assert.equal(published[0].topic, 'workspace');
    assert.equal(published[0].action, 'autocheck_finished');

    const got = await dispatchCollabRpc('workspace.autocheck.get', { workspace_id: ws.workspace_id }, undefined, principal, deps);
    assert.equal(got.last_result.passed, false);
    assert.equal(got.last_result.exit_code, 1);
    assert.ok(got.last_result.output_tail.includes('lint error on line 7'));
    detach();

    // Verify Dock Pill & Failure Strip UI + 1-click Fix prompt dispatch!
    const Button = props => ({ type: 'button', props });
    const Pill = createAutoCheckDockPill({ React: makeFakeReact([got, false]), call: async () => got });
    const pillNode = Pill({ t: ONBOARDING.zh, workspaceId: ws.workspace_id });
    assert.equal(pillNode.props['data-testid'], 'cockpit-autocheck-pill');
    assert.equal(pillNode.props['data-warn'], 'true');

    const sentPrompts = [];
    const Strip = createAutoCheckFailureStrip({ React: makeFakeReact([true, false]), Button });
    const stripNode = Strip({
      t: ONBOARDING.zh, result: got.last_result, running: false, onRunNow: () => {},
      onSendPrompt: (text, mode) => sentPrompts.push({ text, mode }), onDismiss: () => {},
    });
    const fixBtn = collectNodes(stripNode).find(n => n.props?.testId === 'ac-dock-fix-btn');
    assert.ok(fixBtn);
    fixBtn.props.onClick();
    assert.equal(sentPrompts.length, 1);
    assert.ok(sentPrompts[0].text.includes('lint error on line 7'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MissionTracker persists blackboards in SQLite deployment KV and normalizes stale running missions on restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-wave3-msn-'));
  const store = new Store(join(dir, 'state.sqlite'));
  try {
    const t1 = new MissionTracker();
    t1.bindStore(store);
    const mDone = t1.start({ principal: 'owner', kind: 'review_loop', title: 'Refactor auth', totalSteps: 2, branch: 'feat/auth' });
    t1.update(mDone.mission_id, {
      current_step: 1, phase: 'reviewing',
      blackboard_entry: { round: 1, verdict: 'approve', summary: 'Looks clean' },
    });
    t1.complete(mDone.mission_id, { state: 'approved', summary: 'Approved in 1 round' });

    const mStale = t1.start({ principal: 'owner', kind: 'pipeline', title: 'Live deploy', totalSteps: 3 });
    t1.update(mStale.mission_id, { blackboard_entry: { stage: 'build', verdict: 'completed', summary: '1/1' } });
    // Intentionally leave mStale running to simulate an abrupt process restart!

    const t2 = new MissionTracker();
    t2.bindStore(store);
    const hydrated = t2.list('owner', { includeFinished: true, limit: 10 });
    assert.equal(hydrated.length, 2);
    const restoredDone = hydrated.find(m => m.mission_id === mDone.mission_id);
    const restoredStale = hydrated.find(m => m.mission_id === mStale.mission_id);
    assert.equal(restoredDone.state, 'approved');
    assert.equal(restoredDone.blackboard.length, 1);
    assert.equal(restoredDone.blackboard[0].summary, 'Looks clean');
    assert.equal(restoredStale.state, 'interrupted');
    assert.equal(restoredStale.active_run_ids.length, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workspace.worktree.integrate supports zero-AI file_resolutions (use_source & keep_target) on real-Git colliding edits', async () => {
  const base = mkdtempSync(join(tmpdir(), 'as-wave3-res-'));
  const repo = join(base, 'repo');
  const wtA = join(base, 'wt-a');
  const wtB = join(base, 'wt-b');
  const store = new Store(join(base, 'state.sqlite'));
  try {
    execFileSync('git', ['init', repo], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
    writeFileSync(join(repo, 'shared.txt'), 'line 1\nline 2\nline 3\n');
    writeFileSync(join(repo, 'keep.txt'), 'target version\n');
    execFileSync('git', ['-C', repo, 'add', '.']);
    execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { stdio: 'ignore' });
    const baseCommit = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'feat/a', wtA, 'HEAD'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'feat/b', wtB, 'HEAD'], { stdio: 'ignore' });

    // Both worktrees collide on line 2 of shared.txt, and wt-a also edits keep.txt + adds extra.txt.
    writeFileSync(join(wtA, 'shared.txt'), 'line 1\nFROM_A\nline 3\n');
    writeFileSync(join(wtA, 'keep.txt'), 'wt-a overwrite\n');
    writeFileSync(join(wtA, 'extra.txt'), 'extra from a\n');
    writeFileSync(join(wtB, 'shared.txt'), 'line 1\nFROM_B\nline 3\n');

    const mkWs = (id, name, root, branch) => ({
      workspace_id: id, host_id: 'h1', name, remote_root: root, anchor_path: `/a/${id}`,
      state: EnvironmentState.ready, connection: { state: ChannelState.connected },
      ...(branch ? { worktree: { branch, base_commit: baseCommit } } : {}),
    });
    const wsMap = new Map([
      ['ws-target', mkWs('ws-target', 'repo', repo, null)],
      ['ws-a', mkWs('ws-a', 'wt-a', wtA, 'feat/a')],
      ['ws-b', mkWs('ws-b', 'wt-b', wtB, 'feat/b')],
    ]);
    const sub = makeLocalSubprocess();
    const router = {
      serving: anchor => {
        const ws = [...wsMap.values()].find(w => w.anchor_path === anchor);
        return ws ? { subprocess: sub, root: ws.remote_root } : null;
      },
    };
    const git = {
      for: anchor => {
        const ws = [...wsMap.values()].find(w => w.anchor_path === anchor);
        return new GitService({
          root: ws.remote_root,
          run: async (argv, opts = {}) => {
            try {
              const { stdout, stderr } = await execFileAsync(argv[0], argv.slice(1), { cwd: opts.cwd || ws.remote_root, env: { ...process.env, ...(opts.env || {}) }, maxBuffer: opts.maxBytes || 8 * 1024 * 1024 });
              return { exitCode: 0, stdout, stderr };
            } catch (err) {
              return { exitCode: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr ?? err.message };
            }
          },
        });
      },
    };
    const deps = { workspaces: { get: (_p, id) => wsMap.get(id) }, router, git, store };

    // 1. Without resolutions, colliding line 2 blocks clean integration.
    const blocked = await integrateWorktrees('owner', {
      target_workspace_id: 'ws-target', source_workspace_ids: ['ws-a', 'ws-b'], dry_run: true, include_diffs: true,
    }, deps);
    assert.equal(blocked.can_apply_cleanly, false);
    assert.equal(blocked.overlaps.length, 1);
    assert.equal(blocked.overlaps[0].path, 'shared.txt');

    // 2. With 1-click resolutions (use_source ws-b for shared.txt, keep_target for keep.txt), preflight flips clean & apply succeeds atomically!
    const resolutions = {
      'shared.txt': { action: 'use_source', workspace_id: 'ws-b' },
      'keep.txt': { action: 'keep_target' },
    };
    const preOk = await integrateWorktrees('owner', {
      target_workspace_id: 'ws-target', source_workspace_ids: ['ws-a', 'ws-b'], dry_run: true, file_resolutions: resolutions,
    }, deps);
    assert.equal(preOk.can_apply_cleanly, true);
    assert.equal(preOk.overlaps.length, 0);

    const applied = await integrateWorktrees('owner', {
      target_workspace_id: 'ws-target', source_workspace_ids: ['ws-a', 'ws-b'], dry_run: false, file_resolutions: resolutions,
    }, deps);
    assert.ok(applied.backup_checkpoint?.id);
    assert.equal(readFileSync(join(repo, 'shared.txt'), 'utf8'), 'line 1\nFROM_B\nline 3\n');
    assert.equal(readFileSync(join(repo, 'keep.txt'), 'utf8'), 'target version\n');
    assert.equal(readFileSync(join(repo, 'extra.txt'), 'utf8'), 'extra from a\n');
  } finally {
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('Wave 3 UI polishes render any-workspace MissionBoardCard, failed run reason, explicit retry backend & conflict buttons', () => {
  const Button = props => ({ type: 'button', props });
  const Problem = props => ({ type: 'problem', props });

  // 1. RunRetryBar shows explicit target backend name on switch.
  const RetryBar = createRunRetryBar({ React: makeFakeReact(['codex', '', false, null, null]), call: async () => ({}), Button, Problem });
  const retryTree = RetryBar({ t: ONBOARDING.zh, run: { run_id: 'r1', backend: 'agy' } });
  const submitBtn = collectNodes(retryTree).find(n => n.props?.testId === 'run-retry-submit-r1');
  assert.equal(submitBtn.props.label, '↻ 换 codex 接盘');

  // 2. CockpitRunsDrawer in non-Super-Agent workspace shows MissionBoardCard + 1-line error hint on failed run.
  const Drawer = createCockpitRunsDrawer({
    React: makeFakeReact([null, null, null, null, 'runs', 'session', null, [{ mission_id: 'm1', kind: 'review_loop', title: 'Fix API', state: 'running', phase: 'coding', current_step: 1, total_steps: 2, blackboard: [] }]]),
    call: async () => ({}), Button, Problem,
  });
  const drawerTree = Drawer({
    t: ONBOARDING.zh, fleet: null,
    sessionRuns: [{ run_id: 'r-fail', backend: 'agy', model: 'gemini', state: 'failed', error_code: 'subscription-token-expired:agy' }],
  });
  const drawerNodes = collectNodes(drawerTree);
  assert.ok(drawerNodes.some(n => n.props?.['data-testid'] === 'cockpit-run-err-r-fail'));
  assert.ok(drawerNodes.some(n => n.type?.name === 'MissionBoardCard'));

  // 3. WorktreeIntegratePanel renders 1-click Use source / Keep target buttons on colliding file rows.
  const Panel = createWorktreeIntegratePanel({
    React: makeFakeReact([
      'ws-t', ['ws-a', 'ws-b'], null, null,
      {
        can_apply_cleanly: false,
        overlaps: [{ path: 'shared.txt', workspace_ids: ['ws-a', 'ws-b'] }],
        conflicts: [],
        per_worktree: [{ workspace_id: 'ws-a', name: 'wt-a', files: ['shared.txt'], check_ok: true, file_diffs: [{ path: 'shared.txt', status: 'modified', additions: 1, deletions: 1, patch: '@@' }] }],
      },
      null, null, false, new Set(), {}, null,
    ]),
    call: async () => ({}), Button, Problem,
  });
  const panelTree = Panel({ t: ONBOARDING.zh, workspaces: [{ workspace_id: 'ws-t', name: 'main' }, { workspace_id: 'ws-a', name: 'wt-a', branch: 'feat/a' }] });
  const panelNodes = collectNodes(panelTree);
  assert.ok(panelNodes.some(n => n.props?.testId === 'wti-use-source-ws-a'));
  assert.ok(panelNodes.some(n => n.props?.testId === 'wti-keep-target-ws-a'));

  // 4. MissionTracker unwraps JSON error summaries & clips cleanly on word boundary with ellipsis.
  const mt = new MissionTracker();
  const started = mt.start({ principal: 'owner', kind: 'review_loop', title: 'Implement divide', totalSteps: 2 });
  const longText = `${'detailed review finding about test coverage '.repeat(14)}tailword`;
  mt.update(started.mission_id, { blackboard_entry: { round: 1, verdict: 'request_changes', summary: longText } });
  mt.complete(started.mission_id, { state: 'error', summary: '{"error":{"code":"model_not_found","message":"unknown provider for model gpt-5.6-sol"}}' });
  const mView = mt.get('owner', started.mission_id);
  assert.equal(mView.summary, 'model_not_found: unknown provider for model gpt-5.6-sol');
  assert.ok(mView.blackboard[0].summary.endsWith('…'));
  assert.ok(!mView.blackboard[0].summary.endsWith('tailwor…'));
});
