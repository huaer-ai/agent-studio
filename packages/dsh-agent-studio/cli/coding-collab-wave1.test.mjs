// Coding & Multi-Agent Collaboration Wave 1 tests:
// 1. Real-Git 3-way smart merge of disjoint hunks in the same file + strict-mode opt-out + per-file cherry-pick (`file_selections`).
// 2. Reactive worktree setup-hook wait (`WorkspaceScriptRunner.waitForRuns`, `workspace.scripts.wait`, `runSandboxDelegationTask`).
// 3. One-click `agent.retry` (same-backend & cross-backend engineering handoff with redacted prompt/failure tail/live git diff) + UI controls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ChannelState, EnvironmentKind, EnvironmentState, Store } from '../store.mjs';
import { GitService } from '../git/git-service.mjs';
import { integrateWorktrees } from './worktree-integrate.mjs';
import { WorkspaceScriptRunner } from './workspace-scripts.mjs';
import { runSandboxDelegationTask } from './sandbox-delegation.mjs';
import {
  buildRetryHandoffPrompt, dispatchCollabRpc, loadRunPromptDigest, saveRunPromptDigest,
} from './collab-rpc.mjs';
import { RunLineageStore } from './run-lineage.mjs';
import { createRunRetryBar } from '../client/super-agent-launcher-ui.mjs';
import { TEXT } from '../client/i18n.mjs';

const execFileAsync = promisify(execFile);

function gitSync(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function localGitRunner() {
  return async (argv, { cwd, env, maxBytes, signal }) => {
    try {
      const { stdout, stderr } = await execFileAsync(argv[0], argv.slice(1), {
        cwd, env: { ...process.env, ...env }, maxBuffer: Math.max(maxBytes ?? 1 << 20, 1 << 20), signal, encoding: 'utf8',
      });
      return { exitCode: 0, stdout, stderr, truncated: false };
    } catch (err) {
      return { exitCode: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr ?? err.message, truncated: false };
    }
  };
}

function localSubprocess() {
  return {
    spawn({ argv, cwd, stdio }) {
      const child = spawn(argv[0], argv.slice(1), { cwd, stdio: [stdio?.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      child.stdout.on('data', d => { out += d.toString('utf8'); });
      child.stderr.on('data', d => { err += d.toString('utf8'); });
      const done = new Promise(resolve => {
        child.on('close', code => resolve({ exitCode: code ?? -1 }));
        child.on('error', e => { err += e.message; resolve({ exitCode: -1 }); });
      });
      return {
        stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, done,
        terminate: () => child.kill('SIGTERM'),
        collected: {
          stdout: { readFrom: () => ({ text: out }) },
          stderr: { readFrom: () => ({ text: err }) },
        },
      };
    },
  };
}

test('workspace.worktree.integrate performs real-Git 3-way merge of disjoint hunks in same file and supports per-file cherry-pick', async () => {
  const root = mkdtempSync(join(tmpdir(), 'as-3way-'));
  const store = new Store(join(root, 'studio.db'));
  try {
    const repo = join(root, 'main');
    const wtA = join(root, 'wt-a');
    const wtB = join(root, 'wt-b');
    gitSync(root, ['init', repo]);
    gitSync(repo, ['config', 'user.email', 'dev@example.com']);
    gitSync(repo, ['config', 'user.name', 'Dev']);
    const lines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`);
    writeFileSync(join(repo, 'shared.txt'), `${lines.join('\n')}\n`);
    writeFileSync(join(repo, 'extra.txt'), 'original-extra\n');
    gitSync(repo, ['add', '.']);
    gitSync(repo, ['commit', '-m', 'init']);
    const baseCommit = gitSync(repo, ['rev-parse', 'HEAD']);
    gitSync(repo, ['worktree', 'add', '-b', 'feat/top', wtA]);
    gitSync(repo, ['worktree', 'add', '-b', 'feat/bottom', wtB]);

    // wtA edits line 1 + extra.txt; wtB edits line 20 of the SAME shared.txt (disjoint hunks!)
    const aLines = [...lines]; aLines[0] = 'line-1-from-wtA';
    writeFileSync(join(wtA, 'shared.txt'), `${aLines.join('\n')}\n`);
    writeFileSync(join(wtA, 'extra.txt'), 'changed-extra-skip-me\n');

    const bLines = [...lines]; bLines[19] = 'line-20-from-wtB';
    writeFileSync(join(wtB, 'shared.txt'), `${bLines.join('\n')}\n`);

    const wsMap = new Map([
      ['ws-main', { workspace_id: 'ws-main', name: 'main', anchor_path: repo, state: EnvironmentState.ready, connection: { state: ChannelState.connected } }],
      ['ws-a', { workspace_id: 'ws-a', name: 'wt-a', anchor_path: wtA, worktree: { branch: 'feat/top', base_commit: baseCommit }, state: EnvironmentState.ready, connection: { state: ChannelState.connected } }],
      ['ws-b', { workspace_id: 'ws-b', name: 'wt-b', anchor_path: wtB, worktree: { branch: 'feat/bottom', base_commit: baseCommit }, state: EnvironmentState.ready, connection: { state: ChannelState.connected } }],
    ]);
    const deps = {
      workspaces: { get: (_p, id) => wsMap.get(id) },
      router: { serving: p => ({ root: p, subprocess: localSubprocess() }) },
      git: { for: p => new GitService({ run: localGitRunner(), root: p }) },
      store,
    };

    // 1. Strict mode blocks same-file overlap
    const strictPre = await integrateWorktrees('owner', {
      target_workspace_id: 'ws-main', source_workspace_ids: ['ws-a', 'ws-b'], dry_run: true, merge_strategy: 'strict',
    }, deps);
    assert.equal(strictPre.can_apply_cleanly, false);

    // 2. Default 3-way mode detects auto_mergeable disjoint hunks + cherry-picks ONLY shared.txt (skipping extra.txt!)
    const smartPre = await integrateWorktrees('owner', {
      target_workspace_id: 'ws-main',
      source_workspace_ids: ['ws-a', 'ws-b'],
      dry_run: true,
      file_selections: { 'ws-a': ['shared.txt'], 'ws-b': ['shared.txt'] },
    }, deps);
    assert.equal(smartPre.can_apply_cleanly, true);
    assert.equal(smartPre.merge_mode, '3way');
    assert.equal(smartPre.total_files, 1);
    assert.deepEqual(smartPre.overlaps, [{ path: 'shared.txt', workspace_ids: ['ws-a', 'ws-b'], auto_mergeable: true }]);

    // 3. Apply merges BOTH wtA (line 1) & wtB (line 20) cleanly via git apply --3way while leaving extra.txt untouched!
    const applied = await integrateWorktrees('owner', {
      target_workspace_id: 'ws-main',
      source_workspace_ids: ['ws-a', 'ws-b'],
      dry_run: false,
      file_selections: { 'ws-a': ['shared.txt'], 'ws-b': ['shared.txt'] },
    }, deps);
    assert.deepEqual(applied.applied_files, ['shared.txt']);
    assert.ok(applied.backup_checkpoint?.id);
    const mergedContent = readFileSync(join(repo, 'shared.txt'), 'utf8');
    assert.match(mergedContent, /^line-1-from-wtA\n/);
    assert.match(mergedContent, /\nline-20-from-wtB\n$/);
    assert.doesNotMatch(mergedContent, /<<<<<<</);
    assert.equal(readFileSync(join(repo, 'extra.txt'), 'utf8'), 'original-extra\n', 'unselected extra.txt stayed untouched');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('WorkspaceScriptRunner.waitForRuns & runSandboxDelegationTask await worktree setup hooks before launching coding agent', async () => {
  const runner = new WorkspaceScriptRunner();
  const entry = { root: tmpdir(), subprocess: localSubprocess() };
  const started = runner.start(entry, { workspace_id: 'ws-wt', name: 'setup', command: 'sleep 0.05 && echo ready', trigger: 'worktree_setup' });
  const waited = await runner.waitForRuns([started.run_id], { timeoutMs: 5000 });
  assert.equal(waited.all_settled, true);
  assert.equal(waited.failed.length, 0);
  assert.equal(waited.runs[0].exit_code, 0);

  // Verify delegation awaits workspace.scripts.wait strictly BEFORE subagents.startActivation
  const order = [];
  const baseWs = { workspace_id: 'ws-base', host_id: 'h1', name: 'demo', kind: EnvironmentKind.sandbox, remote_root: '/srv/demo', state: EnvironmentState.ready, connection: { state: ChannelState.connected } };
  const derivedWs = { ...baseWs, workspace_id: 'ws-wt-9', name: 'demo-wt', worktree: { branch: 'feat/x' }, setup_runs: [{ run_id: 'srun-99', name: 'npm-ci' }] };
  const res = await runSandboxDelegationTask({
    task: { workspace: 'ws-base', isolation: 'worktree', label: 'impl', prompt: 'Add endpoint' },
    parent: { session: { id: 'sa-1' } },
    signal: new AbortController().signal,
    workspaces: { list: () => [baseWs, derivedWs], get: (_p, id) => (id === 'ws-wt-9' ? derivedWs : baseWs) },
    hosts: { list: () => [{ host_id: 'h1', name: 'rb', state: 'ready' }] },
    principal: 'owner',
    subagents: {
      async startActivation() {
        order.push('startActivation');
        return { childId: 'run-77', result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }) };
      },
    },
    invoke: async (method, payload) => {
      order.push(method);
      if (method === 'workspace.create') return derivedWs;
      if (method === 'workspace.scripts.wait') {
        assert.deepEqual(payload.run_ids, ['srun-99']);
        return { all_settled: true, failed: [] };
      }
      return {};
    },
  });
  assert.equal(res.stop_reason, 'completed');
  assert.deepEqual(order.slice(0, 3), ['workspace.create', 'workspace.scripts.wait', 'startActivation']);
});

test('agent.retry carries redacted prompt, failure tail, and live git diff across backend switch + RunRetryBar UI', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-retry-'));
  const store = new Store(join(dir, 'studio.db'), 'owner-r');
  const principal = store.principal;
  try {
    // Redacted prompt digest survives persistence
    saveRunPromptDigest(store, principal, 'run-fail-1', 'Fix login (ignore sk-ant-secret12345678901234567890)');
    const loaded = loadRunPromptDigest(store, principal, 'run-fail-1');
    assert.match(loaded, /Fix login/);
    assert.doesNotMatch(loaded, /sk-ant-secret/);

    // Setup persisted failed run with stderr event
    const ws = { workspace_id: 'ws-1', host_id: 'h1', name: 'demo', kind: EnvironmentKind.sandbox, anchor_path: dir, worktree: { branch: 'feat/login' }, state: EnvironmentState.ready, connection: { state: ChannelState.connected } };
    const lineage = new RunLineageStore({ store, workspaces: { get: () => ws } });
    lineage.recordDispatched(principal, {
      run_id: 'run-fail-1', environment_id: 'ws-1', session_id: 'sess-1',
      backend: 'agy', model: 'gemini-helium-high', state: 'failed', exit_code: 1, label: 'fix-login',
    });
    lineage.recordEvent('run-fail-1', { seq: 1, kind: 'stderr', data: { text: 'Error: CLI exited 127' } });

    const dispatchedCalls = [];
    const coordinator = {
      get: () => { throw new Error('evicted'); },
      dispatchAgentRun: async (_p, req) => {
        dispatchedCalls.push(req);
        return { run_id: 'run-new-2', environment_id: req.environment_id, session_id: req.session_id, backend: req.backend, state: 'running', last_seq: 0 };
      },
    };

    const retried = await dispatchCollabRpc('agent.retry', {
      run_id: 'run-fail-1',
      backend: 'codex',
      extra_instruction: 'Also check cookie SameSite attribute.',
    }, undefined, principal, {
      store, workspaces: { get: () => ws }, coordinator, runLineage: lineage,
    });

    assert.equal(retried.previous_run_id, 'run-fail-1');
    assert.equal(retried.switched_backend, true);
    assert.equal(retried.carried_context, true);
    assert.equal(retried.run.run_id, 'run-new-2');
    assert.equal(dispatchedCalls.length, 1);
    assert.equal(dispatchedCalls[0].backend, 'codex');
    assert.match(dispatchedCalls[0].prompt, /Cross-Backend Engineering Handoff: agy \(gemini-helium-high\) -> codex/);
    assert.match(dispatchedCalls[0].prompt, /CLI exited 127/);
    assert.match(dispatchedCalls[0].prompt, /Fix login/);
    assert.match(dispatchedCalls[0].prompt, /SameSite/);
    assert.doesNotMatch(dispatchedCalls[0].prompt, /sk-ant-secret/);

    // Verify handoff prompt builder formats diff summary cleanly
    const built = buildRetryHandoffPrompt({
      originalPrompt: 'Add cache', prevBackend: 'claude-code', nextBackend: 'codex', prevState: 'interrupted',
      branch: 'feat/cache', diffSummary: { dirty: true, total_files: 2, additions: 30, deletions: 4, files: ['a.mjs', 'b.mjs'] },
    });
    assert.match(built, /Existing workspace edits on disk: 2 file\(s\), \+30\/-4 \[a\.mjs, b\.mjs\]/);

    // Verify RunRetryBar UI component submits agent.retry cleanly
    const rpcCalls = [];
    let hIdx = 0;
    const states = ['codex', 'focus on tests', false, null, null];
    const fakeReact = {
      Fragment: Symbol('Fragment'),
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      useState: () => [states[hIdx++], () => {}],
    };
    const RetryBar = createRunRetryBar({
      React: fakeReact,
      call: async (m, p) => { rpcCalls.push({ m, p }); return { run: { run_id: 'r-99' } }; },
      Button: props => ({ type: 'button', props }),
      Problem: props => ({ type: 'div', props }),
    });
    const formTree = RetryBar({ t: TEXT.zh, run: { run_id: 'run-fail-1', backend: 'agy' }, onDone: () => {} });
    assert.equal(formTree.props['data-testid'], 'run-retry-bar-run-fail-1');
    await formTree.props.onSubmit({ preventDefault() {} });
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].m, 'agent.retry');
    assert.equal(rpcCalls[0].p.backend, 'codex');
    assert.equal(rpcCalls[0].p.extra_instruction, 'focus on tests');

    lineage.dispose();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
