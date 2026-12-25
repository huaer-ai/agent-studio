// Exhaustive scenario matrix for Wave 1–3 Worktree Integration, Setup-Hook Readiness Wait & Agent Retry.
// Covers real-Git 3-way boundaries, dual-untracked & deletion resolutions, mid-apply rollback with untracked cleanup,
// fail-closed security/validation paths, timeout/abort/isolation for setup hooks, and retry guardrails.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ChannelState, EnvironmentState, Store } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { GitService } from '../git/git-service.mjs';
import { integrateWorktrees } from './worktree-integrate.mjs';
import { WorkspaceScriptRunner } from './workspace-scripts.mjs';
import { dispatchCollabRpc, loadRunPromptDigest, saveRunPromptDigest } from './collab-rpc.mjs';
import { createRpcDispatcher } from './rpc-dispatch.mjs';
import { dispatchAgentRpc } from './agent-wait.mjs';
import { resolveDefaultBackendModel } from './model-switch-helpers.mjs';
import { withDshModelSyncProfiles } from './dsh-model-sync-helpers.mjs';
import { assertValidSandboxBackend } from './sandbox-subagent-helpers.mjs';
import { runSandboxDelegationTask } from './sandbox-delegation.mjs';
import { RunLineageStore } from './run-lineage.mjs';
import { createSuperAgentGuard } from './super-agent.mjs';

const execFileAsync = promisify(execFile);

function makeSubprocess() {
  return {
    spawn({ argv, cwd, stdio, signal }) {
      let stdout = '';
      let stderr = '';
      const child = spawn(argv[0], argv.slice(1), { cwd, stdio: [stdio?.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', d => { stdout += d.toString('utf8'); });
      child.stderr.on('data', d => { stderr += d.toString('utf8'); });
      const onAbort = () => { try { child.kill('SIGKILL'); } catch (err) { void err; } };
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

function createRealWorktreeFixture(prefix) {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const repo = join(base, 'repo');
  const wtA = join(base, 'wt-a');
  const wtB = join(base, 'wt-b');
  const store = new Store(join(base, 'state.sqlite'));
  execFileSync('git', ['init', repo], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  writeFileSync(join(repo, 'app.txt'), lines);
  writeFileSync(join(repo, 'remove-me.txt'), 'original body\n');
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { stdio: 'ignore' });
  const baseCommit = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'feat/a', wtA, 'HEAD'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'feat/b', wtB, 'HEAD'], { stdio: 'ignore' });

  const mkWs = (id, name, root, branch, connected = true) => ({
    workspace_id: id, host_id: 'h1', name, remote_root: root, anchor_path: `/a/${id}`,
    state: EnvironmentState.ready,
    connection: { state: connected ? ChannelState.connected : ChannelState.disconnected },
    ...(branch ? { worktree: { branch, base_commit: baseCommit } } : {}),
  });
  const wsMap = new Map([
    ['ws-t', mkWs('ws-t', 'repo', repo, null)],
    ['ws-a', mkWs('ws-a', 'wt-a', wtA, 'feat/a')],
    ['ws-b', mkWs('ws-b', 'wt-b', wtB, 'feat/b')],
  ]);
  const sub = makeSubprocess();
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
            const { stdout, stderr } = await execFileAsync(argv[0], argv.slice(1), {
              cwd: opts.cwd || ws.remote_root, env: { ...process.env, ...(opts.env || {}) }, maxBuffer: opts.maxBytes || 8 * 1024 * 1024,
            });
            return { exitCode: 0, stdout, stderr };
          } catch (err) {
            return { exitCode: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr ?? err.message };
          }
        },
      });
    },
  };
  return {
    base, repo, wtA, wtB, store, wsMap,
    deps: { workspaces: { get: (_p, id) => { const w = wsMap.get(id); if (!w) throw new Error('missing'); return w; } }, router, git, store },
    cleanup() { store.close(); rmSync(base, { recursive: true, force: true }); },
  };
}

describe('Area 1: worktree.integrate exhaustive scenarios', () => {
  test('merge_strategy strict rejects disjoint hunks while adjacent hunks & dual untracked are always blocked until resolved', async () => {
    const fx = createRealWorktreeFixture('as-m1-');
    try {
      // Disjoint edits (line 1 vs line 12): 3way accepts, strict rejects!
      const orig = readFileSync(join(fx.repo, 'app.txt'), 'utf8').split('\n');
      const aLines = [...orig]; aLines[0] = 'LINE_1_A';
      const bLines = [...orig]; bLines[11] = 'LINE_12_B';
      writeFileSync(join(fx.wtA, 'app.txt'), aLines.join('\n'));
      writeFileSync(join(fx.wtB, 'app.txt'), bLines.join('\n'));

      const threeWayPre = await integrateWorktrees('owner', {
        target_workspace_id: 'ws-t', source_workspace_ids: ['ws-a', 'ws-b'], dry_run: true, merge_strategy: '3way',
      }, fx.deps);
      assert.equal(threeWayPre.can_apply_cleanly, true);
      assert.equal(threeWayPre.merge_mode, '3way');
      assert.equal(threeWayPre.overlaps[0].auto_mergeable, true);

      const strictPre = await integrateWorktrees('owner', {
        target_workspace_id: 'ws-t', source_workspace_ids: ['ws-a', 'ws-b'], dry_run: true, merge_strategy: 'strict',
      }, fx.deps);
      assert.equal(strictPre.can_apply_cleanly, false);
      assert.equal(strictPre.overlaps[0].auto_mergeable, undefined);

      // Adjacent lines (line 2 vs line 3 -> within +1 adjacency margin): MUST block even in 3way!
      const adjA = [...orig]; adjA[1] = 'ADJ_2_A';
      const adjB = [...orig]; adjB[2] = 'ADJ_3_B';
      writeFileSync(join(fx.wtA, 'app.txt'), adjA.join('\n'));
      writeFileSync(join(fx.wtB, 'app.txt'), adjB.join('\n'));
      const adjPre = await integrateWorktrees('owner', {
        target_workspace_id: 'ws-t', source_workspace_ids: ['ws-a', 'ws-b'], dry_run: true, merge_strategy: '3way',
      }, fx.deps);
      assert.equal(adjPre.can_apply_cleanly, false);
      assert.equal(adjPre.overlaps[0].auto_mergeable, undefined);

      // Dual untracked file creation + deletion resolution + 0-byte empty file resolution!
      writeFileSync(join(fx.wtA, 'app.txt'), orig.join('\n'));
      writeFileSync(join(fx.wtB, 'app.txt'), orig.join('\n'));
      writeFileSync(join(fx.wtA, 'dual.txt'), 'from A\n');
      writeFileSync(join(fx.wtB, 'dual.txt'), 'from B\n');
      writeFileSync(join(fx.wtA, 'empty.txt'), '');
      writeFileSync(join(fx.wtB, 'empty.txt'), 'non-empty\n');
      unlinkSync(join(fx.wtA, 'remove-me.txt'));
      writeFileSync(join(fx.wtB, 'remove-me.txt'), 'modified by B\n');

      const dualBlocked = await integrateWorktrees('owner', {
        target_workspace_id: 'ws-t', source_workspace_ids: ['ws-a', 'ws-b'], dry_run: true,
      }, fx.deps);
      assert.equal(dualBlocked.can_apply_cleanly, false);
      assert.equal(dualBlocked.overlaps.length, 3);

      const applied = await integrateWorktrees('owner', {
        target_workspace_id: 'ws-t',
        source_workspace_ids: ['ws-a', 'ws-b'],
        dry_run: false,
        file_resolutions: {
          'dual.txt': { action: 'use_source', workspace_id: 'ws-b' },
          'empty.txt': { action: 'use_source', workspace_id: 'ws-a' },
          'remove-me.txt': { action: 'use_source', workspace_id: 'ws-a' },
        },
      }, fx.deps);
      assert.ok(applied.backup_checkpoint?.id);
      assert.equal(readFileSync(join(fx.repo, 'dual.txt'), 'utf8'), 'from B\n');
      assert.equal(readFileSync(join(fx.repo, 'empty.txt'), 'utf8'), '');
      assert.equal(existsSync(join(fx.repo, 'remove-me.txt')), false);
    } finally {
      fx.cleanup();
    }
  });

  test('mid-apply failure atomically rolls back tracked files, unmerged index, and newly written untracked files', async () => {
    const fx = createRealWorktreeFixture('as-m1-rb-');
    try {
      const origApp = readFileSync(join(fx.repo, 'app.txt'), 'utf8');
      writeFileSync(join(fx.wtA, 'app.txt'), origApp.replace('line 2', 'COLLIDE_A'));
      writeFileSync(join(fx.wtA, 'brand-new.txt'), 'should be rolled back\n');
      writeFileSync(join(fx.wtB, 'app.txt'), origApp.replace('line 2', 'COLLIDE_B'));

      await assert.rejects(
        () => integrateWorktrees('owner', {
          target_workspace_id: 'ws-t', source_workspace_ids: ['ws-a', 'ws-b'], dry_run: false, allow_overlap: true,
        }, fx.deps),
        err => err.code === 'worktree-integrate-failed' && err.message.includes('atomically rolled back'),
      );
      assert.equal(readFileSync(join(fx.repo, 'app.txt'), 'utf8'), origApp);
      assert.equal(existsSync(join(fx.repo, 'brand-new.txt')), false);
      const status = execFileSync('git', ['-C', fx.repo, 'status', '--porcelain'], { encoding: 'utf8' }).trim();
      assert.equal(status, '');
    } finally {
      fx.cleanup();
    }
  });

  test('no-op integration creates no checkpoint and security/input validation fails closed', async () => {
    const fx = createRealWorktreeFixture('as-m1-val-');
    try {
      const noop = await integrateWorktrees('owner', {
        target_workspace_id: 'ws-t', source_workspace_ids: ['ws-a'], dry_run: false,
      }, fx.deps);
      assert.equal(noop.backup_checkpoint, null);
      assert.deepEqual(noop.applied_files, []);

      // Path traversal, absolute path, unknown winner, unsupported action, target===source, disconnected ws
      await assert.rejects(() => integrateWorktrees('owner', {
        target_workspace_id: 'ws-t', source_workspace_ids: ['ws-a'], dry_run: true,
        file_resolutions: { '../escape.txt': { action: 'keep_target' } },
      }, fx.deps), /invalid-input|invalid resolution path/);
      await assert.rejects(() => integrateWorktrees('owner', {
        target_workspace_id: 'ws-t', source_workspace_ids: ['ws-a'], dry_run: true,
        file_resolutions: { '/etc/passwd': { action: 'keep_target' } },
      }, fx.deps), /invalid-input|invalid resolution path/);
      await assert.rejects(() => integrateWorktrees('owner', {
        target_workspace_id: 'ws-t', source_workspace_ids: ['ws-a'], dry_run: true,
        file_resolutions: { 'app.txt': { action: 'use_source', workspace_id: 'ws-unknown' } },
      }, fx.deps), /not in source_workspace_ids/);
      await assert.rejects(() => integrateWorktrees('owner', {
        target_workspace_id: 'ws-t', source_workspace_ids: ['ws-a'], dry_run: true,
        file_resolutions: { 'app.txt': { action: 'nuke' } },
      }, fx.deps), /unsupported resolution action/);
      await assert.rejects(() => integrateWorktrees('owner', {
        target_workspace_id: 'ws-t', source_workspace_ids: ['ws-t'], dry_run: true,
      }, fx.deps), /cannot equal target_workspace_id/);

      fx.wsMap.get('ws-a').connection.state = ChannelState.disconnected;
      await assert.rejects(() => integrateWorktrees('owner', {
        target_workspace_id: 'ws-t', source_workspace_ids: ['ws-a'], dry_run: true,
      }, fx.deps), /must be connected/);
    } finally {
      fx.cleanup();
    }
  });
});

describe('Area 2: workspace.scripts.wait exhaustive scenarios', () => {
  test('handles failed hooks, already-finished hooks, timeouts, AbortSignal & cross-workspace isolation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-m2-wait-'));
    try {
      const sub = makeSubprocess();
      const runner = new WorkspaceScriptRunner();
      const ws1 = { workspace_id: 'ws-1', name: 'one', anchor_path: '/a/1', state: EnvironmentState.ready, connection: { state: ChannelState.connected } };
      const ws2 = { workspace_id: 'ws-2', name: 'two', anchor_path: '/a/2', state: EnvironmentState.ready, connection: { state: ChannelState.connected } };
      const workspaces = { get: (_p, id) => (id === 'ws-1' ? ws1 : ws2) };
      const entry = { subprocess: sub, root: dir };

      // 1. Failing setup hook completes with all_settled=true & failed list
      const failRun = runner.start(entry, { workspace_id: 'ws-1', script_id: 'fail', name: 'install', command: 'exit 2', trigger: 'worktree_setup' });
      const failWaited = await dispatchCollabRpc('workspace.scripts.wait', { workspace_id: 'ws-1', run_ids: [failRun.run_id], timeout_ms: 5000 }, undefined, 'owner', { workspaces, scriptRunner: runner });
      assert.equal(failWaited.all_settled, true);
      assert.equal(failWaited.failed.length, 1);
      assert.equal(failWaited.failed[0].exit_code, 2);

      // 2. Already-finished hook resolves immediately without hanging
      const alreadyDone = await runner.waitForRuns([failRun.run_id], { timeoutMs: 2000 });
      assert.equal(alreadyDone.all_settled, true);
      assert.equal(alreadyDone.failed.length, 1);

      // 3. Cross-workspace isolation: ws-2 cannot observe or wait on ws-1's run_id!
      const slowWs1 = runner.start(entry, { workspace_id: 'ws-1', script_id: 'slow', name: 'slow-hook', command: 'sleep 2', trigger: 'worktree_setup' });
      const isolated = await dispatchCollabRpc('workspace.scripts.wait', { workspace_id: 'ws-2', run_ids: [slowWs1.run_id], timeout_ms: 5000 }, undefined, 'owner', { workspaces, scriptRunner: runner });
      assert.deepEqual(isolated.runs, []);
      assert.deepEqual(isolated.failed, []);
      assert.equal(isolated.all_settled, true);

      // 4. Timeout boundary returns all_settled=false cleanly
      const timedOut = await runner.waitForRuns([slowWs1.run_id], { timeoutMs: 120 });
      assert.equal(timedOut.all_settled, false);

      // 5. AbortSignal stops waiting cleanly
      const ac = new AbortController();
      setTimeout(() => ac.abort('stop-wait'), 40);
      const aborted = await runner.waitForRuns([slowWs1.run_id], { timeoutMs: 5000, signal: ac.signal });
      assert.equal(aborted.all_settled, false);
      runner.stop(slowWs1.run_id);

      // 6. runSandboxDelegationTask proceeds cleanly (does not deadlock) when setup hook fails!
      const deleg = await runSandboxDelegationTask({
        task: { label: 'code', workspace: 'ws-1', isolation: 'worktree', prompt: 'hi' },
        index: 0, fallbackLabel: 'code', parent: { id: 'p' },
        subagents: { async startActivation() { return { childId: 'c1', result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }), async dispose() {} }; } },
        workspaces: { list: () => [ws1] }, hosts: { list: () => [] }, principal: 'owner',
        invoke: async (m) => {
          if (m === 'workspace.create') return { workspace_id: 'ws-derived', name: 'derived', state: EnvironmentState.ready, connection: { state: ChannelState.connected }, setup_runs: [{ run_id: failRun.run_id }] };
          if (m === 'workspace.scripts.wait') return { all_ok: false, failed: [{ name: 'install', exit_code: 2 }] };
          return {};
        },
      });
      assert.equal(deleg.stop_reason, 'completed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Area 3: agent.retry & Super Agent guardrails exhaustive scenarios', () => {
  test('validates running/missing/disconnected/unsupported states, model carry vs drop, carry_context=false & secret redaction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-m3-retry-'));
    const store = new Store(join(dir, 'state.sqlite'));
    try {
      const ws = { workspace_id: 'ws-1', name: 'demo', state: EnvironmentState.ready, connection: { state: ChannelState.connected }, worktree: { branch: 'feat/x' } };
      const runs = new Map([
        ['r-running', { run_id: 'r-running', environment_id: 'ws-1', backend: 'codex', model: 'gpt-5', state: RunState.running }],
        ['r-fail', { run_id: 'r-fail', environment_id: 'ws-1', session_id: 's1', backend: 'agy', model: 'subscription/gemini-helium-high', state: RunState.failed, exit_code: 1, error: 'failed with sk-ant-secret01234567890123456789' }],
        ['r-legacy', { run_id: 'r-legacy', environment_id: 'ws-1', session_id: 's1', backend: 'opencode', model: 'deepseek-v4.1', state: RunState.interrupted, label: 'legacy-task', error_code: 'timeout' }],
      ]);
      saveRunPromptDigest(store, 'owner', 'r-fail', 'Fix auth using token ghp_secret123456789012345678901234567890');
      const dispatched = [];
      const workspacesRepo = { get: (_p, id) => (id === 'ws-1' ? ws : (() => { throw new Error('missing'); })()) };
      const coordinator = {
        get: (p, id) => (p === 'owner' ? (runs.get(id) ?? null) : null),
        dispatchAgentRun: async (_p, req) => { dispatched.push(req); return { run_id: `new-${dispatched.length}`, ...req }; },
      };
      const runLineage = new RunLineageStore({ store, workspaces: workspacesRepo });
      const deps = { store, workspaces: workspacesRepo, coordinator, runLineage };

      // Fail-closed guards
      await assert.rejects(() => dispatchCollabRpc('agent.retry', { run_id: 'r-running' }, undefined, 'owner', deps), /still running/);
      await assert.rejects(() => dispatchCollabRpc('agent.retry', { run_id: 'r-fail' }, undefined, 'other-user', deps), /not found/);
      await assert.rejects(() => dispatchCollabRpc('agent.retry', { run_id: 'r-fail', backend: 'evil;rm' }, undefined, 'owner', deps), /unsupported backend/);

      ws.connection.state = ChannelState.disconnected;
      await assert.rejects(() => dispatchCollabRpc('agent.retry', { run_id: 'r-fail' }, undefined, 'owner', deps), /must be connected/);
      ws.connection.state = ChannelState.connected;

      // 1. Same-backend retry preserves prior.model; carry_context=false omits handoff preamble!
      const sameRes = await dispatchCollabRpc('agent.retry', {
        run_id: 'r-fail', backend: 'agy', carry_context: false, extra_instruction: 'Try again cleanly',
      }, undefined, 'owner', deps);
      assert.equal(sameRes.switched_backend, false);
      assert.equal(dispatched[0].model, 'subscription/gemini-helium-high');
      assert.ok(!dispatched[0].prompt.includes('[Retry / Takeover Handoff'));
      assert.ok(!dispatched[0].prompt.includes('ghp_secret123456789012345678901234567890'));
      assert.ok(dispatched[0].prompt.includes('Try again cleanly'));

      // 2. Cross-backend retry drops incompatible agy model & redacts secrets in failure tail + extra_instruction!
      const swRes = await dispatchCollabRpc('agent.retry', {
        run_id: 'r-fail', backend: 'codex', extra_instruction: 'Do not use sk-ant-extra12345678901234567890',
      }, undefined, 'owner', deps);
      assert.equal(swRes.switched_backend, true);
      assert.equal(dispatched[1].model, undefined);
      assert.ok(dispatched[1].prompt.includes('Cross-Backend Engineering Handoff: agy'));
      assert.ok(dispatched[1].prompt.includes('-> codex'));
      assert.ok(!dispatched[1].prompt.includes('sk-ant-secret01234567890123456789'));
      assert.ok(!dispatched[1].prompt.includes('sk-ant-extra12345678901234567890'));

      // 3. Legacy run without prompt digest still builds valid handoff prompt
      await dispatchCollabRpc('agent.retry', { run_id: 'r-legacy', backend: 'codex', model: 'gpt-5-codex' }, undefined, 'owner', deps);
      assert.equal(dispatched[2].model, 'gpt-5-codex');
      assert.ok(dispatched[2].prompt.includes('Continue and complete task: legacy-task'));

      // 4. Super Agent runtime guardrail: agent.retry MUST enforce concurrency cap & hard USD budget cap!
      const saExec = { agent: { agentPreset: 'super-agent' } };
      const concGuard = createSuperAgentGuard({
        ctx: {}, limits: { maxConcurrentRuns: 1, hardCostUsd: 25 },
        coordinator: { list: () => [{ run_id: 'busy-1', state: RunState.running }] },
        principal: 'owner',
      });
      assert.throws(() => concGuard(saExec, { method: 'agent.retry', args: { run_id: 'r-fail' } }), err => err.code === 'super-agent-concurrency-limit');
      const budgetGuard = createSuperAgentGuard({
        ctx: {}, limits: { maxConcurrentRuns: 4, hardCostUsd: 1 },
        coordinator: { list: () => [{ run_id: 'done-1', state: RunState.completed, usage_summary: { cost_usd: 1.5 } }] },
        principal: 'owner',
      });
      assert.throws(() => budgetGuard(saExec, { method: 'agent.retry', args: { run_id: 'r-fail' } }), err => err.code === 'super-agent-budget-exceeded');

      // 5. rpc-dispatch passes `store` to dispatchAgentRpc so live agent.dispatch persists redacted prompt digests for agent.retry!
      const rpcDispatch = createRpcDispatcher({
        store,
        workspaces: workspacesRepo,
        coordinator: {
          ...coordinator,
          dispatchAgentRun: async (_p, req) => ({ run_id: 'r-rpc-1', ...req, state: RunState.running, last_seq: 0 }),
        },
        runLineage,
      });
      await rpcDispatch('agent.dispatch', {
        op_id: 'op-rpc-prompt', environment_id: 'ws-1', session_id: 'sess-1', backend: 'codex',
        prompt: 'Fix auth token leak sk-ant-rpcsecret12345678901234567890 in middleware',
      }, undefined, 'owner');
      const savedPrompt = loadRunPromptDigest(store, 'owner', 'r-rpc-1');
      assert.ok(savedPrompt, 'rpc-dispatch agent.dispatch must persist prompt digest to SQLite deployment KV');
      assert.match(savedPrompt, /Fix auth token leak/);
      assert.ok(!savedPrompt.includes('sk-ant-rpcsecret12345678901234567890'), 'persisted prompt digest must redact secrets');
      assert.equal(loadRunPromptDigest(store, 'other-user', 'r-rpc-1'), null, 'prompt digest must be principal-scoped');

      // 6. DSH Unified Model Pool (dshModelSync) fills default model for agent.dispatch & Autopilot :ro Verifier even when SQLite profile has no model_config!
      let refreshed = false;
      const mockDshSync = {
        lastRefreshedAt: 0,
        async refresh() { refreshed = true; this.lastRefreshedAt = Date.now(); },
        getCachedProviders: () => refreshed
          ? [{ route: 'hroze-openai', api: 'openai-responses', baseURL: 'https://api.example/v1', models: ['deepseek-v4.1-flash'], routable: true, sync_enabled: true }]
          : [],
      };
      const poolDispatched = [];
      await dispatchAgentRpc('agent.dispatch', {
        op_id: 'op-pool-1', environment_id: 'ws-1', session_id: 's-1', backend: 'codex', prompt: 'verify unified pool',
      }, undefined, 'owner', {
        workspaces: workspacesRepo,
        profiles: { assignedForExecution: () => ({ content: { egress_rules: [] } }) },
        dshModelSync: mockDshSync,
        coordinator: { dispatchAgentRun: async (_p, req) => { poolDispatched.push(req); return { run_id: 'r-pool-1', ...req }; } },
      });
      assert.equal(refreshed, true);
      assert.equal(poolDispatched[0].model, 'hroze-openai/deepseek-v4.1-flash');
      const wrapped = withDshModelSyncProfiles({ assignedForExecution: () => ({ content: { sandbox_spec: { image: 'img' } } }) }, mockDshSync);
      assert.equal(resolveDefaultBackendModel(wrapped.assignedForExecution('owner', 'h-1').content, 'codex'), 'hroze-openai/deepseek-v4.1-flash');

      // 7. Reject backend "dsh" fail-closed on remote/sandbox dispatch, retry, and subagent providers (zero remote exit 127).
      await assert.rejects(() => dispatchAgentRpc('agent.dispatch', {
        op_id: 'op-dsh-reject', environment_id: 'ws-1', session_id: 's-1', backend: 'dsh', prompt: 'hi',
      }, undefined, 'owner', deps), err => err.code === 'invalid-backend');
      await assert.rejects(() => dispatchCollabRpc('agent.retry', { run_id: 'r-fail', backend: 'dsh' }, undefined, 'owner', deps), /unsupported backend: dsh/);
      assert.throws(() => assertValidSandboxBackend('dsh'), err => err.code === 'invalid-backend');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
