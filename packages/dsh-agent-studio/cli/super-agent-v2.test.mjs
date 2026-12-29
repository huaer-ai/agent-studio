// Super Agent v2 tests: structured studio_sandbox_delegate + studio_sandbox_batch (one-call worktree isolation,
// auto diff/usage enrichment, budget-guarded :ro Verifier, clean cleanup), real-Git multi-worktree
// studio_worktree_integrate (overlap preflight, checkpoint backup, atomic rollback), and live Fleet Cockpit Dock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, Store } from '../store.mjs';
import { GitService } from '../git/git-service.mjs';
import { ORCHESTRATOR_TOOL_NAMES } from './orchestrator-tools.mjs';
import {
  SUPER_AGENT_NATIVE_TOOLS, buildSuperAgentAllowlist, buildSuperAgentPresetDefinition,
} from './super-agent.mjs';
import {
  STUDIO_SANDBOX_DELEGATE_TOOL, aggregateBatchTotals, createSandboxDelegateTool,
} from './sandbox-delegation.mjs';
import { createSandboxBatchTool } from './sandbox-batch-tool.mjs';
import { createSuperAgentSlotTracker, getStructuredSandboxTarget } from './sandbox-subagent-helpers.mjs';
import { integrateWorktrees } from './worktree-integrate.mjs';
import { buildSuperAgentFleetOverview, isSuperAgentSession } from './super-agent-cockpit.mjs';
import { handleSessionCockpitStatus } from './studio-ux-cockpit-rpc.mjs';
import { createSessionCockpit } from '../client/session-cockpit.mjs';

const execFileAsync = promisify(execFile);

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
        stdin: child.stdin,
        done,
        collected: {
          stdout: { readFrom: () => ({ text: out }) },
          stderr: { readFrom: () => ({ text: err }) },
        },
      };
    },
  };
}

test('Super Agent preset allowlist includes studio_sandbox_delegate, studio_sandbox_batch, and studio_worktree_integrate while blocking central writes', () => {
  assert.ok(SUPER_AGENT_NATIVE_TOOLS.includes(STUDIO_SANDBOX_DELEGATE_TOOL));
  assert.ok(ORCHESTRATOR_TOOL_NAMES.includes('studio_worktree_integrate'));
  const allow = buildSuperAgentAllowlist(ORCHESTRATOR_TOOL_NAMES);
  assert.ok(allow.includes('studio_sandbox_delegate'));
  assert.ok(allow.includes('studio_sandbox_batch'));
  assert.ok(allow.includes('studio_worktree_integrate'));
  assert.equal(allow.includes('bash'), false);
  assert.equal(allow.includes('write'), false);
  assert.equal(allow.includes('studio_profile_apply'), false);
  const preset = buildSuperAgentPresetDefinition({ studioToolNames: ORCHESTRATOR_TOOL_NAMES });
  assert.equal(preset.id, 'super-agent');
});

test('studio_sandbox_delegate supports one-call worktree isolation, diff/usage enrichment, budget-guarded :ro Verifier, and clean cleanup', async () => {
  const createdWorkspaces = [];
  const invoked = [];
  const startCalls = [];
  const baseWs = {
    workspace_id: 'ws-base', host_id: 'host-1', name: 'demo-app', kind: 'sandbox',
    remote_root: '/srv/demo-app', image: 'studio-sandbox:latest', state: 'ready',
  };
  const wsMap = new Map([[baseWs.workspace_id, baseWs]]);
  const workspaces = { list: () => [...wsMap.values()] };
  const hosts = { list: () => [{ host_id: 'host-1', name: 'rb-arm64' }] };

  let fleetCost = 0.2;
  const subagents = {
    async startActivation(req) {
      startCalls.push({ ...req, capturedTarget: getStructuredSandboxTarget() });
      return {
        childId: `run-${startCalls.length}`,
        result: Promise.resolve({
          stopReason: 'completed',
          output: [{ type: 'text', text: 'Implemented feature cleanly.' }],
        }),
        dispose: async () => {},
      };
    },
  };

  const invoke = async (method, payload) => {
    invoked.push({ method, payload });
    if (method === 'workspace.create') {
      const ws = {
        workspace_id: `ws-wt-${createdWorkspaces.length + 1}`,
        host_id: payload.host_id,
        name: payload.name,
        kind: payload.kind,
        remote_root: `/srv/.worktrees/${payload.name}`,
        state: 'ready',
        worktree: { branch: payload.worktree?.branch ?? `studio/${payload.name}` },
      };
      createdWorkspaces.push(ws);
      wsMap.set(ws.workspace_id, ws);
      return ws;
    }
    if (method === 'agent.diff') {
      return { diff_summary: { dirty: true, total_files: 2, additions: 35, deletions: 4, files: ['src/auth.mjs', 'test/auth.test.mjs'] } };
    }
    if (method === 'agent.usage') {
      return { usage_summary: { total_tokens: 4200, cost_usd: 0.042, tool_calls: 3, duration_ms: 8500 } };
    }
    if (method === 'verifier.run') {
      return { verdict: 'pass', run_id: 'ver-1', summary: 'All 12 tests passed in :ro sandbox.' };
    }
    if (method === 'workspace.worktree.status') {
      return { dirty: false, ahead: 0 };
    }
    if (method === 'workspace.remove') {
      wsMap.delete(payload.workspace_id);
      return { removed: true };
    }
    return {};
  };

  const tool = createSandboxDelegateTool({
    ctx: { get: k => (k === 'subagents' ? subagents : null) },
    limits: { maxConcurrentRuns: 4, softCostUsd: 5, hardCostUsd: 10 },
    principal: 'owner',
    workspaces,
    hosts,
    invoke,
    collectMetrics: () => ({ activeRuns: 0, fleetCostUsd: fleetCost }),
    slotTracker: createSuperAgentSlotTracker(),
  });

  // 1. One-call isolation='worktree' + verify=true + auto diff/usage
  const res = await tool.execute({
    label: 'impl-auth',
    workspace: 'demo-app',
    backend: 'claude-code',
    model: 'claude-sonnet',
    isolation: 'worktree',
    branch: 'feat/auth',
    verify: true,
    prompt: 'Implement JWT middleware',
  }, { agent: { id: 'parent-1', session: { id: 'sess-super' } } });

  assert.equal(res.stop_reason, 'completed');
  assert.equal(res.derived_worktree, true);
  assert.equal(res.workspace_id, 'ws-wt-1');
  assert.equal(res.branch, 'feat/auth');
  assert.equal(res.diff_summary.additions, 35);
  assert.equal(res.usage_summary.total_tokens, 4200);
  assert.deepEqual(res.verifier, { verdict: 'pass', run_id: 'ver-1', summary: 'All 12 tests passed in :ro sandbox.' });
  assert.equal(startCalls[0].capturedTarget?.workspace, 'ws-wt-1');
  assert.equal(startCalls[0].capturedTarget?.backend, 'claude-code');
  assert.doesNotMatch(startCalls[0].prompt[0].text, /\[studio-target:/);

  // 2. Hard budget cap blocks verify=true from spawning verifier.run
  fleetCost = 12;
  const resBudget = await tool.execute({
    label: 'audit-clean',
    workspace: 'demo-app',
    isolation: 'worktree',
    verify: true,
    cleanup_if_clean: true,
    prompt: 'Audit auth boundaries',
  }, { agent: { id: 'parent-1', session: { id: 'sess-super' } } });
  assert.equal(resBudget.verifier.verdict, 'skipped');
  assert.match(resBudget.verifier.reason, /budget cap reached/);
  assert.equal(resBudget.cleaned_up, true, 'clean derived worktree removed when cleanup_if_clean=true');
  assert.equal(wsMap.has('ws-wt-2'), false);
});

test('studio_sandbox_batch returns aggregated batch totals and cleans up orphan derived worktree on pre-start error', async () => {
  const removedIds = [];
  const baseWs = { workspace_id: 'ws-1', host_id: 'h-1', name: 'repo', kind: 'host', remote_root: '/srv/repo', state: 'ready' };
  const workspaces = { list: () => [baseWs] };
  let callN = 0;
  const subagents = {
    async startActivation() {
      callN += 1;
      if (callN === 2) throw new Error('budget exceeded');
      return {
        childId: `run-b-${callN}`,
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }),
        dispose: async () => {},
      };
    },
  };
  const invoke = async (method, payload) => {
    if (method === 'workspace.create') return { workspace_id: `ws-derived-${callN + 1}`, host_id: 'h-1', name: payload.name, kind: 'host', state: 'ready', worktree: { branch: 'b' } };
    if (method === 'workspace.remove') { removedIds.push(payload.workspace_id); return { removed: true }; }
    if (method === 'agent.diff') return { diff_summary: { dirty: true, total_files: 1, additions: 10, deletions: 2 } };
    if (method === 'agent.usage') return { usage_summary: { total_tokens: 1500, cost_usd: 0.015 } };
    return {};
  };

  const batch = createSandboxBatchTool({
    ctx: { get: k => (k === 'subagents' ? subagents : null) },
    limits: { maxConcurrentRuns: 4, softCostUsd: 5, hardCostUsd: 25 },
    principal: 'owner',
    workspaces,
    invoke,
  });

  const out = await batch.execute({
    max_concurrency: 1,
    tasks: [
      { label: 't1', workspace: 'ws-1', prompt: 'Task 1' },
      { label: 't2', workspace: 'ws-1', isolation: 'worktree', prompt: 'Task 2 fails before activation' },
    ],
  }, { agent: { id: 'p-1', session: { id: 's-super' } } });

  assert.equal(out.total, 2);
  assert.equal(out.completed, 1);
  assert.equal(out.failed, 1);
  assert.deepEqual(out.totals, { total_tokens: 1500, cost_usd: 0.015, files_changed: 1, additions: 10, deletions: 2 });
  assert.equal(removedIds.length, 1, 'empty derived worktree is cleaned up if startActivation throws');
  assert.deepEqual(aggregateBatchTotals([]), { total_tokens: 0, cost_usd: 0, files_changed: 0, additions: 0, deletions: 0 });
});

test('workspace.worktree.integrate performs real-Git overlap preflight, checkpoint-backed integration, and atomic rollback on conflict', async () => {
  const base = mkdtempSync(join(tmpdir(), 'as-wt-int-'));
  const targetDir = join(base, 'main-repo');
  const wt1Dir = join(base, 'wt-1');
  const wt2Dir = join(base, 'wt-2');
  const wt3Dir = join(base, 'wt-3');
  const store = new Store(join(base, 'studio.db'));
  try {
    mkdirSync(targetDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main', targetDir], { stdio: 'ignore' });
    execFileSync('git', ['-C', targetDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
    execFileSync('git', ['-C', targetDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
    writeFileSync(join(targetDir, 'a.txt'), 'line1\nline2\n');
    writeFileSync(join(targetDir, 'b.txt'), 'hello\n');
    execFileSync('git', ['-C', targetDir, 'add', '-A'], { stdio: 'ignore' });
    execFileSync('git', ['-C', targetDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
    const baseCommit = execFileSync('git', ['-C', targetDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    execFileSync('git', ['-C', targetDir, 'worktree', 'add', '-b', 'studio/wt1', wt1Dir], { stdio: 'ignore' });
    execFileSync('git', ['-C', targetDir, 'worktree', 'add', '-b', 'studio/wt2', wt2Dir], { stdio: 'ignore' });
    execFileSync('git', ['-C', targetDir, 'worktree', 'add', '-b', 'studio/wt3', wt3Dir], { stdio: 'ignore' });

    // wt1 edits a.txt and adds new untracked file new1.txt (commits a.txt, leaves new1.txt untracked)
    writeFileSync(join(wt1Dir, 'a.txt'), 'line1-from-wt1\nline2\n');
    execFileSync('git', ['-C', wt1Dir, 'commit', '-am', 'wt1 change'], { stdio: 'ignore' });
    writeFileSync(join(wt1Dir, 'new1.txt'), 'untracked from wt1\n');

    // wt2 edits b.txt (non-overlapping with wt1)
    writeFileSync(join(wt2Dir, 'b.txt'), 'hello-from-wt2\n');

    // wt3 ALSO edits line1 of a.txt (conflicts with wt1!)
    writeFileSync(join(wt3Dir, 'a.txt'), 'line1-from-wt3-CONFLICT\nline2\n');

    const wsById = new Map([
      ['ws-target', { workspace_id: 'ws-target', name: 'main-repo', kind: EnvironmentKind.host, state: EnvironmentState.ready, anchor_path: '/a/target', remote_root: targetDir, connection: { state: ChannelState.connected } }],
      ['ws-wt1', { workspace_id: 'ws-wt1', name: 'wt-1', kind: EnvironmentKind.host, state: EnvironmentState.ready, anchor_path: '/a/wt1', remote_root: wt1Dir, worktree: { branch: 'studio/wt1', base_commit: baseCommit }, connection: { state: ChannelState.connected } }],
      ['ws-wt2', { workspace_id: 'ws-wt2', name: 'wt-2', kind: EnvironmentKind.host, state: EnvironmentState.ready, anchor_path: '/a/wt2', remote_root: wt2Dir, worktree: { branch: 'studio/wt2', base_commit: baseCommit }, connection: { state: ChannelState.connected } }],
      ['ws-wt3', { workspace_id: 'ws-wt3', name: 'wt-3', kind: EnvironmentKind.host, state: EnvironmentState.ready, anchor_path: '/a/wt3', remote_root: wt3Dir, worktree: { branch: 'studio/wt3', base_commit: baseCommit }, connection: { state: ChannelState.connected } }],
    ]);
    const dirByAnchor = new Map([
      ['/a/target', targetDir], ['/a/wt1', wt1Dir], ['/a/wt2', wt2Dir], ['/a/wt3', wt3Dir],
    ]);
    const deps = {
      workspaces: { get: (_p, id) => wsById.get(id) },
      git: { for: anchor => new GitService({ run: localGitRunner(), root: dirByAnchor.get(anchor) }) },
      router: { serving: anchor => ({ root: dirByAnchor.get(anchor), subprocess: localSubprocess() }) },
      store,
    };

    // 1. Overlapping preflight detects a.txt collision and blocks dry_run=false
    const overlapPre = await integrateWorktrees('owner', {
      target_workspace_id: 'ws-target',
      source_workspace_ids: ['ws-wt1', 'ws-wt3'],
      dry_run: true,
    }, deps);
    assert.equal(overlapPre.can_apply_cleanly, false);
    assert.deepEqual(overlapPre.overlaps, [{ path: 'a.txt', workspace_ids: ['ws-wt1', 'ws-wt3'] }]);
    await assert.rejects(
      () => integrateWorktrees('owner', { target_workspace_id: 'ws-target', source_workspace_ids: ['ws-wt1', 'ws-wt3'], dry_run: false }, deps),
      err => err.code === 'worktree-overlap-conflict',
    );

    // 2. Forced overlap that conflicts mid-apply triggers atomic rollback to checkpoint!
    await assert.rejects(
      () => integrateWorktrees('owner', { target_workspace_id: 'ws-target', source_workspace_ids: ['ws-wt1', 'ws-wt3'], dry_run: false, allow_overlap: true }, deps),
      err => err.code === 'worktree-integrate-failed' && /rolled back to checkpoint/.test(err.message),
    );
    assert.equal(readFileSync(join(targetDir, 'a.txt'), 'utf8'), 'line1\nline2\n', 'a.txt rolled back cleanly');
    assert.equal(existsSync(join(targetDir, 'new1.txt')), false, 'untracked file from wt1 cleaned up on rollback');

    // 3. Clean non-overlapping preflight + apply merges both wt1 and wt2 with undoable checkpoint
    const cleanPre = await integrateWorktrees('owner', {
      target_workspace_id: 'ws-target',
      source_workspace_ids: ['ws-wt1', 'ws-wt2'],
      dry_run: true,
    }, deps);
    assert.equal(cleanPre.can_apply_cleanly, true);
    assert.deepEqual(cleanPre.overlaps, []);
    assert.equal(cleanPre.total_files, 3);

    const applied = await integrateWorktrees('owner', {
      target_workspace_id: 'ws-target',
      source_workspace_ids: ['ws-wt1', 'ws-wt2'],
      dry_run: false,
    }, deps);
    assert.equal(applied.dry_run, false);
    assert.ok(applied.backup_checkpoint?.id);
    assert.deepEqual(applied.applied_files, ['a.txt', 'b.txt', 'new1.txt']);
    assert.equal(readFileSync(join(targetDir, 'a.txt'), 'utf8'), 'line1-from-wt1\nline2\n');
    assert.equal(readFileSync(join(targetDir, 'b.txt'), 'utf8'), 'hello-from-wt2\n');
    assert.equal(readFileSync(join(targetDir, 'new1.txt'), 'utf8'), 'untracked from wt1\n');
  } finally {
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('Super Agent session.cockpit.status returns live fleet telemetry even before the first child run while ordinary local sessions stay null', async () => {
  const ctx = {
    sessions: new Map([
      ['s-super', { header: { cwd: '/var/studio/super-agent', agentPreset: 'super-agent' } }],
      ['s-local', { header: { cwd: '/home/user/notes' } }],
    ]),
  };
  const hosts = { list: () => [{ host_id: 'h-1', name: 'rb-arm64', state: HostState.ready, daemon_online: true }] };
  const workspaces = {
    anchorsRoot: '/var/studio/anchors',
    list: () => [
      { workspace_id: 'ws-1', host_id: 'h-1', name: 'demo', kind: EnvironmentKind.sandbox, state: EnvironmentState.ready, connection: { state: ChannelState.connected }, dsh_workspace_id: 'dsh-ws-1', worktree: { branch: 'feat/x' } },
    ],
  };
  const getSuperAgentStatus = () => ({
    active_runs: 1, pending_approvals: 0, max_concurrent_runs: 6,
    fleet_tokens: 9000, fleet_cost_usd: 0.12, soft_cost_usd: 5, hard_cost_usd: 25,
    soft_budget_reached: false, hard_budget_reached: false,
  });

  assert.equal(isSuperAgentSession(ctx, 's-super', '/var/studio/super-agent'), true);
  assert.equal(isSuperAgentSession(ctx, 's-local', '/home/user/notes'), false);

  const fleet = buildSuperAgentFleetOverview('owner', { hosts, workspaces, getSuperAgentStatus });
  assert.equal(fleet.hosts_ready, 1);
  assert.equal(fleet.sandboxes_connected, 1);
  assert.equal(fleet.workspaces[0].branch, 'feat/x');

  const superStatus = await handleSessionCockpitStatus('owner', { session_id: 's-super' }, undefined, {
    ctx, router: { locate: () => undefined }, hosts, workspaces, coordinator: { list: () => [] }, getSuperAgentStatus,
  });
  assert.equal(superStatus.central_orchestrator, true);
  assert.equal(superStatus.is_super_agent, true);
  assert.equal(superStatus.fleet.hosts_ready, 1);
  assert.equal(superStatus.fleet.workspaces_connected, 1);
  assert.equal(superStatus.fleet.fleet_cost_usd, 0.12);

  const localStatus = await handleSessionCockpitStatus('owner', { session_id: 's-local' }, undefined, {
    ctx, router: { locate: () => undefined }, hosts, workspaces, coordinator: { list: () => [] }, getSuperAgentStatus,
  });
  assert.equal(localStatus, null, 'ordinary local session stays untouched');

  // Render Super Agent Fleet Command Dock directly (guards against ReferenceErrors like missing openStudioTab).
  const states = [
    { sessionId: 's-super', target: null },
    { sessionId: 's-super', data: superStatus },
    null,
    0,
  ];
  let stateIdx = 0;
  const fakeReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: init => {
      const i = stateIdx++;
      return [i < states.length ? states[i] : (typeof init === 'function' ? init() : init), () => {}];
    },
    useEffect: () => {},
    useRef: v => ({ current: v }),
    useMemo: fn => fn(),
  };
  let openedTab = null;
  const Comp = createSessionCockpit({
    React: fakeReact,
    call: async () => null,
    isZh: () => false,
    readTimeoutMs: 5000,
    pollMs: 3000,
    useGlobalEvents: () => ({ lastEventAt: 0, pendingApprovals: [] }),
    openStudioTab: tab => { openedTab = tab; },
    openRunsPanel: () => {},
  });
  const tree = Comp({ sessionId: 's-super' });
  assert.equal(tree?.props?.['data-testid'], 'super-agent-cockpit');
  const findByTestId = (node, id) => {
    if (!node || typeof node !== 'object') return null;
    if (node.props?.['data-testid'] === id) return node;
    for (const ch of node.children ?? []) {
      const hit = findByTestId(ch, id);
      if (hit) return hit;
    }
    return null;
  };
  const fleetBtn = findByTestId(tree, 'super-agent-fleet-link');
  assert.ok(fleetBtn, 'Fleet link button rendered');
  fleetBtn.props.onClick();
  assert.equal(openedTab, 'workspaces');
});
