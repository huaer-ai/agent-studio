// Wave 2 coding & multi-agent collaboration tests:
// 1. Live Collaborative Mission Tracker + mid-flight operator steer + abort + K9 SSE mission events.
// 2. Real-shell Workspace Post-Turn Auto-Check (`workspace.autocheck.*`), parent inheritance & self-heal loop.
// 3. Wave 2 UI rendering (`MissionBoardCard`, `AutoCheckConfigPanel`, `SuperAgentFleetCard`).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { ChannelState, EnvironmentState, Store } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { MissionTracker } from './mission-tracker.mjs';
import { dispatchCollabRpc } from './collab-rpc.mjs';
import { createSandboxReviewLoopTool } from './sandbox-review-loop.mjs';
import { createSandboxPipelineTool } from './sandbox-pipeline-tool.mjs';
import { runSandboxDelegationTask } from './sandbox-delegation.mjs';
import { buildStudioEventSnapshot, wireOwnerEvents } from './owner-events-wire.mjs';
import { createAutoCheckConfigPanel, createMissionBoardCard } from '../client/mission-board-ui.mjs';
import { createSuperAgentFleetCard } from '../client/worktree-integrate-ui.mjs';
import { ONBOARDING } from '../client/onboarding-text.mjs';

function makeLocalSubprocess() {
  return {
    spawn({ argv, cwd, signal }) {
      let stdout = '';
      let stderr = '';
      const child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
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

test('MissionTracker + mission.steer + mission.abort integrate with review loop, pipeline & approval guard', async () => {
  const tracker = new MissionTracker();
  const seenPrompts = [];
  const controlCalls = [];
  const liveRuns = new Map();
  const coordinator = {
    get(_p, id) { return liveRuns.get(id) ?? null; },
    async controlAgentRun(_p, req) { controlCalls.push(req); return { ok: true }; },
  };
  const principal = 'owner';

  // Review loop round 1: steer during coder run, verify live input skips approval-blocked run & injects into round 2.
  let roundCounter = 0;
  let capturedMissionId = null;
  const subagents = {
    async startActivation({ label, prompt, signal }) {
      const text = prompt[0].text;
      seenPrompts.push({ label, text });
      const childId = `run-${++roundCounter}`;
      const isCoderR1 = label.startsWith('coder-r1');
      liveRuns.set(childId, {
        run_id: childId,
        state: RunState.running,
        pending_approval_id: isCoderR1 ? null : 'ap-pending-1',
      });
      return {
        childId,
        result: (async () => {
          if (isCoderR1) {
            // Wait a microtask so onChildStarted updates active_run_ids, then operator steers mid-flight!
            await new Promise(r => setTimeout(r, 15));
            const listed = await dispatchCollabRpc('mission.list', {}, undefined, principal, { missionTracker: tracker });
            assert.equal(listed.missions.length, 1);
            capturedMissionId = listed.missions[0].mission_id;
            const steerRes = await dispatchCollabRpc('mission.steer', {
              mission_id: capturedMissionId,
              text: 'Also keep backward compatibility and never expose sk-ant-secret123456789012345',
            }, undefined, principal, { missionTracker: tracker, coordinator });
            assert.deepEqual(steerRes.delivered_live_runs, [childId]);
            // Also steer once more while simulating a pending approval on next run? Tested below.
          }
          if (signal?.aborted) return { stopReason: 'aborted', output: [] };
          liveRuns.set(childId, { run_id: childId, state: RunState.completed });
          if (label.startsWith('reviewer-r1')) {
            return {
              stopReason: 'completed',
              output: [{ type: 'text', text: 'needs fixes' }],
              structured: { verdict: 'request_changes', summary: 'Fix edge case', issues: [{ severity: 'major', file: 'a.js', detail: 'handle null' }] },
            };
          }
          if (label.startsWith('reviewer-r2')) {
            return {
              stopReason: 'completed',
              output: [{ type: 'text', text: 'looks good' }],
              structured: { verdict: 'approve', summary: 'All clean', issues: [] },
            };
          }
          return { stopReason: 'completed', output: [{ type: 'text', text: `done ${label}` }] };
        })(),
        async dispose() {},
      };
    },
  };

  const reviewTool = createSandboxReviewLoopTool({
    ctx: { subagents },
    limits: { maxConcurrentRuns: 4, hardCostUsd: 25 },
    principal,
    missionTracker: tracker,
    invoke: async () => ({}),
    workspaces: { list: () => [{ workspace_id: 'ws-1', name: 'demo', state: EnvironmentState.ready, connection: { state: ChannelState.connected } }] },
    hosts: { list: () => [] },
  });

  const out = await reviewTool.execute({
    workspace: 'ws-1',
    max_rounds: 2,
    coder: { prompt: 'Implement feature X' },
    reviewer: { prompt: 'Review carefully' },
  }, { agent: { id: 'sa' } });

  assert.equal(out.status, 'approved', `unexpected status: ${out.diagnostic || JSON.stringify(out)}`);
  assert.equal(out.mission_id, capturedMissionId);
  assert.equal(out.rounds_completed, 2);
  // Operator steer sent live input to coder-r1 AND redacted the secret before both live delivery and reviewer-r1 prompt injection!
  assert.equal(controlCalls.length, 1);
  assert.equal(controlCalls[0].command, 'input');
  assert.ok(controlCalls[0].text.includes('[Operator Mid-Flight Guidance]'));
  assert.ok(!controlCalls[0].text.includes('sk-ant-secret123456789012345'));
  const rev1Prompt = seenPrompts.find(p => p.label.startsWith('reviewer-r1'));
  assert.ok(rev1Prompt.text.includes('[Operator Mid-Flight Guidance]'));
  assert.ok(rev1Prompt.text.includes('backward compatibility'));
  assert.ok(!rev1Prompt.text.includes('sk-ant-secret123456789012345'));

  const finalView = tracker.get(principal, capturedMissionId);
  assert.equal(finalView.state, 'approved');
  assert.equal(finalView.blackboard.length, 2);

  // Now verify pending-approval guard on mission.steer (#162) AND mission.abort on a running pipeline!
  controlCalls.length = 0;
  let abortTargetId = null;
  const pipeSubagents = {
    async startActivation({ label, signal }) {
      const childId = `pipe-run-${label}`;
      liveRuns.set(childId, { run_id: childId, state: RunState.running, pending_approval_id: 'ap-99' });
      return {
        childId,
        result: new Promise(resolve => {
          const timer = setTimeout(() => resolve({ stopReason: 'completed', output: [] }), 5000);
          signal?.addEventListener?.('abort', () => {
            clearTimeout(timer);
            resolve({ stopReason: 'aborted', output: [] });
          }, { once: true });
          // Mid-flight steer (must NOT inject input into approval-blocked run) followed by abort!
          setTimeout(async () => {
            const listRes = await dispatchCollabRpc('mission.list', { include_finished: false }, undefined, principal, { missionTracker: tracker });
            abortTargetId = listRes.missions[0]?.mission_id;
            if (!abortTargetId) return;
            const st = await dispatchCollabRpc('mission.steer', { mission_id: abortTargetId, text: 'Wait for approval first' }, undefined, principal, { missionTracker: tracker, coordinator });
            assert.deepEqual(st.delivered_live_runs, []);
            const ab = await dispatchCollabRpc('mission.abort', { mission_id: abortTargetId, reason: 'user cancelled' }, undefined, principal, { missionTracker: tracker, coordinator });
            assert.equal(ab.mission.state, 'aborted');
            assert.deepEqual(ab.interrupted_runs, [childId]);
          }, 20);
        }),
        async dispose() {},
      };
    },
  };
  const pipeTool = createSandboxPipelineTool({
    ctx: { subagents: pipeSubagents },
    limits: { maxConcurrentRuns: 4, hardCostUsd: 25 },
    principal,
    missionTracker: tracker,
    invoke: async () => ({}),
    workspaces: { list: () => [{ workspace_id: 'ws-1', name: 'demo', state: EnvironmentState.ready, connection: { state: ChannelState.connected } }] },
    hosts: { list: () => [] },
  });

  const pipeOut = await pipeTool.execute({
    stages: [
      { name: 'build', tasks: [{ label: 'step1', workspace: 'ws-1', prompt: 'build' }] },
      { name: 'deploy', tasks: [{ label: 'step2', workspace: 'ws-1', prompt: 'deploy' }] },
    ],
  }, { agent: { id: 'sa' } });

  assert.equal(pipeOut.status, 'aborted');
  assert.equal(pipeOut.stages[1].status, 'skipped');
  assert.ok(controlCalls.some(c => c.command === 'interrupt' && c.run_id === 'pipe-run-step1'));
  assert.ok(!controlCalls.some(c => c.command === 'input'));

  // Verify buildStudioEventSnapshot & wireOwnerEvents publish mission events cleanly.
  const published = [];
  const unwire = wireOwnerEvents({ principal, hub: { publish: ev => published.push(ev) } });
  const snap = buildStudioEventSnapshot({ principal });
  assert.ok(Array.isArray(snap.active_missions));
  unwire();
});

test('workspace.autocheck.* persists, inherits to derived worktrees, runs real shell checks & drives bounded self-heal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-wave2-ac-'));
  const store = new Store(join(dir, 'state.sqlite'));
  try {
    const principal = 'owner';
    const rootWs = {
      workspace_id: 'ws-root', host_id: 'h1', name: 'app', remote_root: dir, anchor_path: '/a/root',
      state: EnvironmentState.ready, connection: { state: ChannelState.connected },
    };
    const wtWs = {
      workspace_id: 'ws-wt', host_id: 'h1', name: 'app-wt', remote_root: dir, anchor_path: '/a/wt',
      state: EnvironmentState.ready, connection: { state: ChannelState.connected },
      worktree: { parent_repo_root: dir, branch: 'feat/fix' },
    };
    const wsMap = new Map([[rootWs.workspace_id, rootWs], [wtWs.workspace_id, wtWs]]);
    const workspaces = {
      get: (_p, id) => { const w = wsMap.get(id); if (!w) throw new Error('not-found'); return w; },
      list: () => [...wsMap.values()],
    };
    const sub = makeLocalSubprocess();
    const router = { serving: () => ({ subprocess: sub, root: dir }) };
    const deps = { store, workspaces, router };

    // 1. Save auto-check on root workspace and confirm derived worktree inherits it.
    const saved = await dispatchCollabRpc('workspace.autocheck.set', {
      workspace_id: 'ws-root',
      enabled: true,
      command: 'test -f ok.flag || (echo "missing ok.flag with sk-ant-leak12345678901234567890" >&2 && exit 1)',
      timeout_sec: 15,
      max_auto_fix_rounds: 1,
    }, undefined, principal, deps);
    assert.equal(saved.enabled, true);
    assert.equal(saved.max_auto_fix_rounds, 1);

    const inherited = await dispatchCollabRpc('workspace.autocheck.get', { workspace_id: 'ws-wt' }, undefined, principal, deps);
    assert.equal(inherited.inherited, true);
    assert.equal(inherited.inherited_from, 'ws-root');
    assert.equal(inherited.enabled, true);

    // 2. Direct run fails before ok.flag exists and redacts secret from output_tail.
    const failRun = await dispatchCollabRpc('workspace.autocheck.run', { workspace_id: 'ws-wt' }, undefined, principal, deps);
    assert.equal(failRun.ran, true);
    assert.equal(failRun.passed, false);
    assert.equal(failRun.exit_code, 1);
    assert.ok(failRun.output_tail.includes('missing ok.flag'));
    assert.ok(!failRun.output_tail.includes('sk-ant-leak12345678901234567890'));

    // 3. runSandboxDelegationTask runs coding turn -> post-turn auto-check fails -> self-heal turn creates ok.flag -> re-check passes!
    let disposedCount = 0;
    const fixPrompts = [];
    const subagents = {
      async startActivation({ label, prompt }) {
        const text = prompt[0].text;
        if (label.endsWith('-fix1')) {
          fixPrompts.push(text);
          writeFileSync(join(dir, 'ok.flag'), 'ready\n');
        }
        return {
          childId: `cid-${label}`,
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }),
          async dispose() { disposedCount += 1; },
        };
      },
    };
    const invoke = (method, payload, signal) => {
      if (method.startsWith('workspace.autocheck.')) return dispatchCollabRpc(method, payload, signal, principal, deps);
      return Promise.resolve({});
    };
    const delOut = await runSandboxDelegationTask({
      task: { label: 'impl', workspace: 'ws-wt', prompt: 'Implement feature' },
      index: 0, fallbackLabel: 'impl', parent: { id: 'sa' }, subagents,
      workspaces, hosts: { list: () => [] }, router, principal, invoke,
      limits: { maxConcurrentRuns: 4, hardCostUsd: 25 },
      collectMetrics: () => ({ activeRuns: 0, fleetCostUsd: 0 }),
    });
    assert.equal(delOut.stop_reason, 'completed');
    assert.equal(delOut.auto_check.passed, true);
    assert.equal(delOut.auto_check.fix_attempts, 1);
    assert.equal(disposedCount, 2);
    assert.equal(fixPrompts.length, 1);
    assert.ok(fixPrompts[0].includes('[Post-Turn Auto-Check Failed — Self-Heal Attempt 1/1]'));

    // 4. Clearing command with empty string removes KV cleanly without throwing invalid-input.
    const cleared = await dispatchCollabRpc('workspace.autocheck.set', {
      workspace_id: 'ws-root', enabled: false, command: '',
    }, undefined, principal, deps);
    assert.equal(cleared.enabled, false);
    assert.equal(cleared.command, '');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 2 UI components render MissionBoardCard, AutoCheckConfigPanel & SuperAgentFleetCard cleanly in ZH/EN', () => {
  const Button = props => ({ type: 'button', props });
  const Problem = props => ({ type: 'problem', props });

  const React1 = makeFakeReact(['m1', '', 'm1', null, null, null]);
  const MissionBoardCard = createMissionBoardCard({ React: React1, call: async () => ({}), Button, Problem });
  const mbTree = MissionBoardCard({
    t: ONBOARDING.zh,
    missions: [{
      mission_id: 'm1', kind: 'review_loop', title: 'Auth refactor', state: 'running', phase: 'coding',
      current_step: 2, total_steps: 3, branch: 'feat/auth', guidance_count: 1,
      blackboard: [{ round: 1, verdict: 'changes_requested', summary: 'Fix token check', issues: [{ severity: 'major', file: 'auth.js', detail: 'verify exp' }] }],
    }],
  });
  const mbNodes = collectNodes(mbTree);
  assert.ok(mbNodes.some(n => n.props?.['data-testid'] === 'mb-mission-board'));
  assert.ok(mbNodes.some(n => n.props?.['data-testid'] === 'mb-steer-form-m1'));
  assert.ok(mbNodes.some(n => n.props?.['data-testid'] === 'mb-bb-list-m1'));

  const React2 = makeFakeReact(['ws-wt', false, true, 'pytest -q', 1, 45, 'app', null, null, null, { ran: true, passed: true, exit_code: 0, duration_ms: 88, output_tail: '3 passed' }]);
  const AutoCheckConfigPanel = createAutoCheckConfigPanel({ React: React2, call: async () => ({}), Button, Problem });
  const acTree = AutoCheckConfigPanel({
    t: ONBOARDING.zh,
    workspaces: [{ workspace_id: 'ws-wt', name: 'app-wt', branch: 'feat/auth' }],
  });
  const acNodes = collectNodes(acTree);
  assert.ok(acNodes.some(n => n.props?.['data-testid'] === 'ac-panel'));
  assert.ok(acNodes.some(n => n.props?.['data-testid'] === 'ac-run-result'));

  const React3 = makeFakeReact(['autocheck', false]);
  const SuperAgentFleetCard = createSuperAgentFleetCard({ React: React3, call: async () => ({}), Button, Problem });
  const fleetTree = SuperAgentFleetCard({
    t: ONBOARDING.en,
    fleet: { hosts_ready: 1, hosts_total: 1, workspaces_connected: 1, sandboxes_connected: 1, active_runs: 0, max_concurrent_runs: 4, fleet_cost_usd: 0, hard_cost_usd: 25, workspaces: [{ workspace_id: 'ws-1', name: 'demo', kind: 'sandbox' }] },
    resume: { missions: [{ mission_id: 'm1', kind: 'pipeline', title: 'CI Fix', state: 'running', phase: 'stage:test', current_step: 1, total_steps: 2, blackboard: [] }] },
    runScope: 'session',
    onScopeChange: () => {},
  });
  const fleetNodes = collectNodes(fleetTree);
  assert.ok(fleetNodes.some(n => n.props?.testId === 'sa-toggle-autocheck'));
});
