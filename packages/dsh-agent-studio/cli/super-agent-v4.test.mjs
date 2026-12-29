// Super Agent v4 tests:
// 1. Autonomous bounded Coder <-> Reviewer peer collaboration loop (`studio_sandbox_review_loop`) with shared blackboard,
//    budget stop, `:ro` Verifier gate, and checkpoint-backed integration.
// 2. Real-Git per-worktree file-level diff previews (`workspace.worktree.integrate` `include_diffs: true`) + UI rendering.
// 3. Real-time remote sandbox subagent progress over K9 SSE (`active_runs` + throttled step events) -> Better Sidebar 0.36 badges.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ChannelState, EnvironmentKind, EnvironmentState } from '../store.mjs';
import { GitService } from '../git/git-service.mjs';
import { ORCHESTRATOR_TOOL_NAMES } from './orchestrator-tools.mjs';
import { SUPER_AGENT_NATIVE_TOOLS, buildSuperAgentAllowlist } from './super-agent.mjs';
import {
  STUDIO_SANDBOX_REVIEW_LOOP_TOOL, createSandboxReviewLoopTool, normalizeReviewVerdict,
} from './sandbox-review-loop.mjs';
import { getStructuredSandboxTarget } from './sandbox-subagent-helpers.mjs';
import { buildWorktreeFileDiffs, integrateWorktrees } from './worktree-integrate.mjs';
import { OwnerEventHub, buildStudioEventSnapshot, wireOwnerEvents } from './owner-events.mjs';
import { formatAgentCardBadge } from '../client/sidebar-agent-badge.mjs';
import { createWorktreeIntegratePanel } from '../client/worktree-integrate-ui.mjs';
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

test('Super Agent allowlist includes studio_sandbox_review_loop while keeping central mutations blocked', () => {
  assert.ok(SUPER_AGENT_NATIVE_TOOLS.includes(STUDIO_SANDBOX_REVIEW_LOOP_TOOL));
  const allow = buildSuperAgentAllowlist(ORCHESTRATOR_TOOL_NAMES);
  assert.ok(allow.includes('studio_sandbox_review_loop'));
  assert.equal(allow.includes('bash'), false);
  assert.equal(allow.includes('workflow'), false);
});

test('studio_sandbox_review_loop runs multi-round Coder <-> Reviewer blackboard handoff, :ro Verifier, and checkpoint merge', async () => {
  const baseWs = {
    workspace_id: 'ws-base', host_id: 'h1', name: 'demo', kind: EnvironmentKind.sandbox,
    remote_root: '/srv/demo', state: EnvironmentState.ready, connection: { state: ChannelState.connected },
  };
  const derivedWs = {
    workspace_id: 'ws-wt-1', host_id: 'h1', name: 'demo-coder-ab12', kind: EnvironmentKind.sandbox,
    remote_root: '/srv/demo-wt', worktree: { branch: 'feat/auth-fix' },
    state: EnvironmentState.ready, connection: { state: ChannelState.connected },
  };
  const workspaces = {
    list: () => [baseWs, derivedWs],
    get: (_p, id) => (id === 'ws-wt-1' ? derivedWs : baseWs),
  };
  const hosts = { list: () => [{ host_id: 'h1', name: 'rb-arm64', state: 'ready' }] };

  const activations = [];
  const rpcCalls = [];
  let runSeq = 0;

  const subagents = {
    async startActivation(spec) {
      runSeq += 1;
      const childId = `run-${runSeq}`;
      const promptText = spec.prompt.map(b => b.text).join('\n');
      activations.push({ label: spec.label, promptText, hasSchema: Boolean(spec.outputSchema), capturedTarget: getStructuredSandboxTarget() });

      if (runSeq === 1) {
        // Round 1 Coder
        return { childId, result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Implemented token guard (ignore sk-ant-secret12345678901234567890).' }] }) };
      }
      if (runSeq === 2) {
        // Round 1 Reviewer -> request_changes
        return {
          childId,
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{ type: 'text', text: 'Found 1 blocking issue' }],
            structured: {
              verdict: 'request_changes',
              summary: 'Reject empty bearer tokens before signature verification.',
              issues: [{ severity: 'blocking', file: 'src/auth.mjs', detail: 'Trim empty token before parse.' }],
            },
          }),
        };
      }
      if (runSeq === 3) {
        // Round 2 Coder (must receive Reviewer blackboard feedback!)
        return { childId, result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Added empty-token guard and unit test.' }] }) };
      }
      // Round 2 Reviewer -> approve
      return {
        childId,
        result: Promise.resolve({
          stopReason: 'completed',
          output: [{ type: 'text', text: 'LGTM' }],
          structured: { verdict: 'approve', summary: 'All blocking issues resolved cleanly.', issues: [] },
        }),
      };
    },
  };

  const invoke = async (method, payload) => {
    rpcCalls.push({ method, payload });
    if (method === 'workspace.create') return derivedWs;
    if (method === 'agent.diff') return { diff_summary: { dirty: true, total_files: 1, additions: 14, deletions: 2, files: ['src/auth.mjs'] } };
    if (method === 'agent.usage') return { usage_summary: { total_tokens: 1500, cost_usd: 0.02 } };
    if (method === 'verifier.run') return { verdict: 'pass', run_id: 'ver-1', summary: 'pytest passed in :ro container' };
    if (method === 'workspace.worktree.integrate') {
      return payload.dry_run
        ? { dry_run: true, can_apply_cleanly: true, total_files: 1, overlaps: [], conflicts: [] }
        : { dry_run: false, applied_files: ['src/auth.mjs'], backup_checkpoint: { id: 'cp-42', short_oid: 'abc1234' } };
    }
    return {};
  };

  const tool = createSandboxReviewLoopTool({
    ctx: { get: k => (k === 'subagents' ? subagents : null) },
    limits: { maxConcurrentRuns: 6, softCostUsd: 5, hardCostUsd: 25 },
    workspaces, hosts, principal: 'owner', invoke,
    collectMetrics: () => ({ activeRuns: 0, fleetCostUsd: 0.1 }),
  });

  const res = await tool.execute({
    workspace: 'ws-base',
    isolation: 'worktree',
    max_rounds: 3,
    coder: { backend: 'codex', model: 'gpt-5', prompt: 'Fix auth token parsing.' },
    reviewer: { backend: 'claude-code', model: 'claude-sonnet', verify_commands: ['npm test'] },
    verify: true,
    integrate_into: 'ws-base',
  }, { agent: { session: { id: 'sa-root' } }, signal: new AbortController().signal });

  assert.equal(res.status, 'approved');
  assert.equal(res.rounds_completed, 2);
  assert.equal(res.final_verdict, 'approve');
  assert.equal(res.workspace_id, 'ws-wt-1');
  assert.equal(res.derived_worktree, true);
  assert.equal(res.verifier?.verdict, 'pass');
  assert.equal(res.integration?.applied, true);
  assert.equal(res.integration?.backup_checkpoint_id, 'cp-42');
  assert.equal(res.totals.total_tokens, 6000);
  // Only ONE worktree derived across both rounds
  assert.equal(rpcCalls.filter(c => c.method === 'workspace.create').length, 1);
  // Secret redacted in blackboard and Reviewer prompt
  assert.doesNotMatch(JSON.stringify(res.blackboard), /sk-ant-secret/);
  assert.match(activations[1].promptText, /STRICT READ-ONLY PEER REVIEW/);
  assert.match(activations[1].promptText, /npm test/);
  assert.equal(activations[1].hasSchema, true);
  // Round 2 Coder received Reviewer round 1 findings directly on the same worktree!
  assert.match(activations[2].promptText, /Peer Review Blackboard — Round 1 -> Round 2/);
  assert.match(activations[2].promptText, /Trim empty token before parse/);
  assert.equal(activations[2].capturedTarget?.workspace, 'ws-wt-1');
  assert.doesNotMatch(activations[2].promptText, /\[studio-target:/);
});

test('studio_sandbox_review_loop stops fail-closed when hard fleet USD budget is exceeded', async () => {
  const audits = [];
  const tool = createSandboxReviewLoopTool({
    ctx: { get: () => ({ startActivation: async () => { throw new Error('should not dispatch'); } }) },
    limits: { maxConcurrentRuns: 6, softCostUsd: 5, hardCostUsd: 10 },
    store: { audit: (...a) => audits.push(a) },
    principal: 'owner',
    collectMetrics: () => ({ activeRuns: 0, fleetCostUsd: 10.5 }),
  });

  const res = await tool.execute({
    workspace: 'ws-1',
    coder: { prompt: 'Refactor parser' },
  }, { agent: { session: { id: 'sa-root' } }, signal: new AbortController().signal });

  assert.equal(res.status, 'budget_stopped');
  assert.equal(res.rounds_completed, 0);
  assert.match(res.diagnostic, /budget cap reached/i);
  assert.equal(audits.length, 1);
  assert.equal(normalizeReviewVerdict({ output: 'plain text' }).ok, false);
});

test('workspace.worktree.integrate include_diffs returns real-Git per-file patches and WorktreeIntegratePanel renders them', async () => {
  const root = mkdtempSync(join(tmpdir(), 'as-wti-diff-'));
  try {
    const repo = join(root, 'main');
    const wtA = join(root, 'wt-a');
    const wtB = join(root, 'wt-b');
    gitSync(root, ['init', repo]);
    gitSync(repo, ['config', 'user.email', 'dev@example.com']);
    gitSync(repo, ['config', 'user.name', 'Dev']);
    writeFileSync(join(repo, 'app.txt'), 'line1\nline2\n');
    gitSync(repo, ['add', '.']);
    gitSync(repo, ['commit', '-m', 'init']);
    const baseCommit = gitSync(repo, ['rev-parse', 'HEAD']);
    gitSync(repo, ['worktree', 'add', '-b', 'feat/a', wtA]);
    gitSync(repo, ['worktree', 'add', '-b', 'feat/b', wtB]);

    // wtA edits tracked file + creates untracked file; wtB edits overlapping tracked file
    writeFileSync(join(wtA, 'app.txt'), 'line1\nline2-from-a\n');
    writeFileSync(join(wtA, 'added.txt'), 'hello new file\nsecond line\n');
    writeFileSync(join(wtB, 'app.txt'), 'line1\nline2-from-b\n');

    const map = new Map([
      ['ws-main', { workspace_id: 'ws-main', name: 'main', anchor_path: repo, state: EnvironmentState.ready, connection: { state: ChannelState.connected } }],
      ['ws-a', { workspace_id: 'ws-a', name: 'wt-a', anchor_path: wtA, worktree: { branch: 'feat/a', base_commit: baseCommit }, state: EnvironmentState.ready, connection: { state: ChannelState.connected } }],
      ['ws-b', { workspace_id: 'ws-b', name: 'wt-b', anchor_path: wtB, worktree: { branch: 'feat/b', base_commit: baseCommit }, state: EnvironmentState.ready, connection: { state: ChannelState.connected } }],
    ]);
    const router = { serving: p => ({ root: p, subprocess: localSubprocess() }) };
    const git = { for: p => new GitService({ run: localGitRunner(), root: p }) };
    const workspaces = { get: (_p, id) => map.get(id) };

    const plain = await integrateWorktrees('owner', {
      target_workspace_id: 'ws-main', source_workspace_ids: ['ws-a'], dry_run: true,
    }, { workspaces, router, git });
    assert.equal(plain.per_worktree[0].file_diffs, undefined);

    const withDiffs = await integrateWorktrees('owner', {
      target_workspace_id: 'ws-main', source_workspace_ids: ['ws-a', 'ws-b'], dry_run: true, include_diffs: true,
    }, { workspaces, router, git });
    assert.equal(withDiffs.can_apply_cleanly, false);
    assert.equal(withDiffs.overlaps.length, 1);
    assert.equal(withDiffs.overlaps[0].path, 'app.txt');
    const aDiffs = withDiffs.per_worktree[0].file_diffs;
    assert.equal(aDiffs.length, 2);
    const appDiff = aDiffs.find(d => d.path === 'app.txt');
    const newDiff = aDiffs.find(d => d.path === 'added.txt');
    assert.equal(appDiff.status, 'modified');
    assert.equal(appDiff.additions, 1);
    assert.equal(appDiff.deletions, 1);
    assert.match(appDiff.patch, /\+line2-from-a/);
    assert.equal(newDiff.status, 'untracked');
    assert.equal(newDiff.additions, 2);
    assert.match(newDiff.patch, /\+hello new file/);

    // Binary untracked file handled safely without raw garbage
    const binDiffs = buildWorktreeFileDiffs({ patch: '', untracked: [{ path: 'logo.bin', b64: Buffer.from([0, 1, 2, 3]).toString('base64') }] });
    assert.equal(binDiffs[0].binary, true);
    assert.match(binDiffs[0].patch, /binary new file/);

    // UI panel renders cleanly with preflight diffs expanded
    let hookIdx = 0;
    const states = ['ws-main', ['ws-a', 'ws-b'], null, null, withDiffs, null, 'ws-a:app.txt', false, new Set(), null];
    const fakeReact = {
      Fragment: Symbol('Fragment'),
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      useState: () => [states[hookIdx++], () => {}],
      useEffect: () => {},
    };
    const Panel = createWorktreeIntegratePanel({
      React: fakeReact, call: async () => ({}),
      Button: props => ({ type: 'button', props }),
      Problem: props => ({ type: 'div', props }),
    });
    const tree = Panel({
      t: TEXT.zh,
      workspaces: [
        { workspace_id: 'ws-main', name: 'main' },
        { workspace_id: 'ws-a', name: 'wt-a', branch: 'feat/a' },
        { workspace_id: 'ws-b', name: 'wt-b', branch: 'feat/b' },
      ],
    });
    const json = JSON.stringify(tree);
    assert.match(json, /wti-diff-preview/);
    assert.match(json, /line2-from-a/);
    assert.match(json, /重叠/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SSE snapshot & throttled step events feed live remote subagent activity into Better Sidebar 0.36 badges', () => {
  const snap = buildStudioEventSnapshot({
    principal: 'owner',
    hosts: { list: () => [{ host_id: 'h1', name: 'rb-arm64', state: 'ready', transport: 'daemon' }] },
    daemons: { getClient: () => ({ closed: false }) },
    workspaces: {
      list: () => [{
        workspace_id: 'w1', host_id: 'h1', name: 'rb-sandbox', state: 'ready',
        anchor_path: '/private/secret/anchor', remote_root: '/srv/secret/repo',
        connection: { state: 'connected' },
      }],
    },
    coordinator: {
      list: () => [{
        run_id: 'run-live-9', environment_id: 'w1', session_id: 'subagent-9',
        backend: 'codex', model: 'gpt-5', state: 'running',
        latest_step: { name: 'pytest', summary: '/srv/secret/repo/tests' },
        diff_summary: { additions: 12, deletions: 3 },
      }],
    },
  });

  // Sanitized active_runs present and zero private path leakage
  assert.equal(snap.active_runs.length, 1);
  assert.equal(snap.active_runs[0].latest_step_name, 'pytest');
  assert.equal(snap.active_runs[0].diff_adds, 12);
  assert.equal(snap.active_runs[0].diff_dels, 3);
  const serialized = JSON.stringify(snap);
  assert.equal(serialized.includes('/private/secret/anchor'), false);
  assert.equal(serialized.includes('/srv/secret/repo'), false);

  // OwnerEventHub snapshot + publish preserve active_runs; wireOwnerEvents throttles rapid tool_call events
  const hub = new OwnerEventHub({ buildSnapshot: () => snap });
  assert.equal(hub.snapshotPayload().active_runs.length, 1);
  let listener = null;
  const dispose = wireOwnerEvents({
    principal: 'owner',
    coordinator: { subscribeAll: fn => { listener = fn; return () => {}; } },
    hub,
  });
  listener({ type: 'event', kind: 'tool_call', run: { run_id: 'run-live-9', state: 'running' } });
  listener({ type: 'event', kind: 'tool_call', run: { run_id: 'run-live-9', state: 'running' } }); // throttled within 1s
  listener({ type: 'event', kind: 'exited', run: { run_id: 'run-live-9', state: 'completed' } }); // high-signal always fires
  assert.equal(hub.cursor, 2);
  dispose();

  // Better Sidebar 0.36 badge formats live step, generic running state, and approval priority
  const liveStep = formatAgentCardBadge(
    { kind: 'sandbox', host: 'rb-arm64', name: 'rb-sandbox', path: '/workspace' },
    { zh: true, activeRun: snap.active_runs[0] },
  );
  assert.equal(liveStep.text, '沙箱 · rb-arm64 · ⚙ pytest');
  assert.equal(liveStep.live, true);
  assert.match(liveStep.title, /codex · gpt-5 · ⚙ pytest · \+12\/-3/);

  const liveGeneric = formatAgentCardBadge(
    { kind: 'sandbox', host: 'rb-arm64', name: 'rb-sandbox', path: '/workspace' },
    { zh: false, activeRun: { run_id: 'run-2', backend: 'opencode' } },
  );
  assert.equal(liveGeneric.text, 'Sandbox · rb-arm64 · Running');
  assert.equal(liveGeneric.live, true);

  const approvalWins = formatAgentCardBadge(
    { kind: 'sandbox', host: 'rb-arm64', name: 'rb-sandbox', path: '/workspace' },
    { zh: true, hasApproval: true, activeRun: snap.active_runs[0] },
  );
  assert.equal(approvalWins.text, '沙箱 · rb-arm64 · 待审批');
  assert.equal(approvalWins.tone, 'bad');
  assert.equal(approvalWins.live, undefined);
});
