// Exhaustive scenario matrix for Wave 2–3 MissionTracker, Collaborative Pipelines/Review Loops, SSE & Auto-Check.
// Covers principal isolation, retention bounds, corrupt KV recovery, multi-stage steer/failure, review exhaustion/budget stop,
// SSE topic publishing, worktree override/disable, commandOverride non-clobbering, timeout/abort, self-heal caps & daemon fallback.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { ChannelState, EnvironmentState, Store } from '../store.mjs';
import { MissionTracker, sharedMissionTracker } from './mission-tracker.mjs';
import { dispatchCollabRpc } from './collab-rpc.mjs';
import { createSandboxReviewLoopTool } from './sandbox-review-loop.mjs';
import { createSandboxPipelineTool } from './sandbox-pipeline-tool.mjs';
import { runSandboxDelegationTask } from './sandbox-delegation.mjs';
import { attachDirectTurnAutoCheck, clearWorkspaceAutoCheckCache } from './workspace-autocheck.mjs';
import { buildStudioEventSnapshot, wireOwnerEvents } from './owner-events-wire.mjs';

function makeSubprocess() {
  return {
    spawn({ argv, cwd, signal }) {
      let stdout = '';
      let stderr = '';
      const child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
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
        done,
        collected: {
          stdout: { readFrom: () => ({ text: stdout }) },
          stderr: { readFrom: () => ({ text: stderr }) },
        },
      };
    },
  };
}

describe('Area 4: MissionTracker, review_loop, pipeline & SSE exhaustive scenarios', () => {
  test('enforces principal isolation, finished-state rejection, idempotent abort, retention caps & corrupt KV resilience', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-m4-msn-'));
    const store = new Store(join(dir, 'state.sqlite'));
    try {
      const tracker = new MissionTracker();
      tracker.bindStore(store);

      const m1 = tracker.start({ principal: 'alice', kind: 'review_loop', title: 'Alice task', totalSteps: 2 });
      // Principal B cannot see, steer, or abort Alice's mission
      assert.deepEqual(tracker.list('bob', { includeFinished: true }), []);
      await assert.rejects(() => dispatchCollabRpc('mission.steer', { mission_id: m1.mission_id, text: 'hijack' }, undefined, 'bob', { missionTracker: tracker }), /not found/);
      await assert.rejects(() => dispatchCollabRpc('mission.abort', { mission_id: m1.mission_id }, undefined, 'bob', { missionTracker: tracker }), /not found/);

      // Empty / whitespace steer text rejected
      await assert.rejects(() => dispatchCollabRpc('mission.steer', { mission_id: m1.mission_id, text: '   ' }, undefined, 'alice', { missionTracker: tracker }), /invalid-input|text/);

      // Blackboard bounded to 12 entries
      for (let i = 1; i <= 15; i += 1) {
        tracker.update(m1.mission_id, { blackboard_entry: { round: i, verdict: 'request_changes', summary: `entry ${i}` } });
      }
      assert.equal(tracker.get('alice', m1.mission_id).blackboard.length, 12);
      assert.equal(tracker.get('alice', m1.mission_id).blackboard[0].round, 4);

      // Complete mission -> steer rejected with invalid-state, abort is idempotent
      tracker.complete(m1.mission_id, { state: 'approved', summary: 'done' });
      await assert.rejects(() => dispatchCollabRpc('mission.steer', { mission_id: m1.mission_id, text: 'too late' }, undefined, 'alice', { missionTracker: tracker }), /no longer running/);
      const idemAbort = tracker.abort('alice', m1.mission_id, 'late abort');
      assert.equal(idemAbort.state, 'approved');

      // Retention eviction: 1 active mission + 28 finished missions -> active mission NEVER evicted, persisted KV capped <= 10!
      const liveM = tracker.start({ principal: 'alice', kind: 'pipeline', title: 'Active Forever', totalSteps: 3 });
      for (let i = 0; i < 28; i += 1) {
        const tmp = tracker.start({ principal: 'alice', kind: 'pipeline', title: `Done ${i}`, totalSteps: 1 });
        tracker.complete(tmp.mission_id, { state: 'completed', summary: `ok ${i}` });
      }
      assert.equal(tracker.get('alice', liveM.mission_id).state, 'running');
      const rawKv = JSON.parse(store.db.prepare('SELECT value FROM deployment WHERE key=?').get('mission_history:alice').value);
      assert.ok(rawKv.length <= 10);

      // Corrupt KV JSON degrades gracefully without crashing
      store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run('mission_history:corrupt', '{not valid json!!!');
      const t2 = new MissionTracker();
      t2.bindStore(store);
      assert.deepEqual(t2.list('corrupt', { includeFinished: true }), []);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('covers pipeline Stage-2 steer + stage failure, review_loop max_rounds exhaustion, budget_stopped & live SSE mission events', async () => {
    const tracker = new MissionTracker();
    const ws = { workspace_id: 'ws-1', name: 'demo', state: EnvironmentState.ready, connection: { state: ChannelState.connected } };
    const wsRepo = { list: () => [ws] };

    // 1. Pipeline: mid-flight steer during stage 1 is injected into stage 2; stage 2 failure halts stage 3 & marks mission failed!
    const stagePrompts = [];
    const pipeSub = {
      async startActivation({ label, prompt }) {
        stagePrompts.push({ label, text: prompt[0].text });
        if (label === 's1-task') {
          const active = tracker.list('owner', { includeFinished: false })[0];
          tracker.addGuidance('owner', active.mission_id, 'Use strict mode in stage 2');
          return { childId: 'r-s1', result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'stage1 ok' }] }), async dispose() {} };
        }
        return { childId: 'r-s2', result: Promise.resolve({ stopReason: 'error', output: [], diagnostic: 'stage2 boom' }), async dispose() {} };
      },
    };
    const pipeTool = createSandboxPipelineTool({
      ctx: { subagents: pipeSub }, limits: { maxConcurrentRuns: 4, hardCostUsd: 25 },
      principal: 'owner', missionTracker: tracker, invoke: async () => ({}), workspaces: wsRepo, hosts: { list: () => [] },
    });
    const pOut = await pipeTool.execute({
      stages: [
        { name: 'build', tasks: [{ label: 's1-task', workspace: 'ws-1', prompt: 'build' }] },
        { name: 'test', tasks: [{ label: 's2-task', workspace: 'ws-1', prompt: 'test' }] },
        { name: 'ship', tasks: [{ label: 's3-task', workspace: 'ws-1', prompt: 'ship' }] },
      ],
    }, { agent: { id: 'sa' } });
    assert.equal(pOut.status, 'failed');
    assert.equal(pOut.stages[2].status, 'skipped');
    assert.ok(stagePrompts.find(p => p.label === 's2-task').text.includes('Use strict mode in stage 2'));
    assert.equal(tracker.get('owner', pOut.mission_id).state, 'failed');

    // 2. Review loop exhausting max_rounds without approval ends as changes_requested; budget cap ends as budget_stopped!
    const revNeverApprove = {
      async startActivation({ label }) {
        return {
          childId: `cid-${label}`,
          result: Promise.resolve({
            stopReason: 'completed', output: [{ type: 'text', text: 'ok' }],
            ...(label.startsWith('reviewer') ? { structured: { verdict: 'request_changes', summary: 'Still buggy', issues: [{ severity: 'major', detail: 'fix it' }] } } : {}),
          }),
          async dispose() {},
        };
      },
    };
    const revTool = createSandboxReviewLoopTool({
      ctx: { subagents: revNeverApprove }, limits: { maxConcurrentRuns: 4, hardCostUsd: 25 },
      principal: 'owner', missionTracker: tracker, invoke: async () => ({}), workspaces: wsRepo, hosts: { list: () => [] },
    });
    const exhausted = await revTool.execute({ workspace: 'ws-1', max_rounds: 2, coder: { prompt: 'code' }, reviewer: { prompt: 'rev' } }, { agent: { id: 'sa' } });
    assert.equal(exhausted.status, 'changes_requested');
    assert.equal(tracker.get('owner', exhausted.mission_id).state, 'changes_requested');
    assert.equal(tracker.get('owner', exhausted.mission_id).blackboard.length, 2);

    const budgetTool = createSandboxReviewLoopTool({
      ctx: { subagents: revNeverApprove }, limits: { maxConcurrentRuns: 4, hardCostUsd: 1 },
      collectMetrics: () => ({ activeRuns: 0, fleetCostUsd: 2.5 }),
      principal: 'owner', missionTracker: tracker, invoke: async () => ({}), workspaces: wsRepo, hosts: { list: () => [] },
    });
    const bOut = await budgetTool.execute({ workspace: 'ws-1', max_rounds: 2, coder: { prompt: 'code' }, reviewer: { prompt: 'rev' } }, { agent: { id: 'sa' } });
    assert.equal(bOut.status, 'budget_stopped');
    assert.equal(tracker.get('owner', bOut.mission_id).state, 'budget_stopped');

    // 3. Live wireOwnerEvents + buildStudioEventSnapshot: emits started/steered/completed and filters active_missions strictly!
    sharedMissionTracker.reset();
    const published = [];
    const unwire = wireOwnerEvents({ principal: 'owner', hub: { publish: ev => published.push(ev) } });
    try {
      const mLive = sharedMissionTracker.start({ principal: 'owner', kind: 'review_loop', title: 'SSE Live', totalSteps: 2 });
      const mOther = sharedMissionTracker.start({ principal: 'other', kind: 'pipeline', title: 'Other User', totalSteps: 1 });
      sharedMissionTracker.addGuidance('owner', mLive.mission_id, 'Keep it minimal');
      const snapWhileRunning = buildStudioEventSnapshot({ principal: 'owner' });
      assert.equal(snapWhileRunning.active_missions.length, 1);
      assert.equal(snapWhileRunning.active_missions[0].mission_id, mLive.mission_id);
      sharedMissionTracker.complete(mLive.mission_id, { state: 'approved', summary: 'ok' });
      sharedMissionTracker.complete(mOther.mission_id, { state: 'completed', summary: 'ok' });
      const snapAfter = buildStudioEventSnapshot({ principal: 'owner' });
      assert.equal(snapAfter.active_missions.length, 0);
      const actions = published.filter(e => e.topic === 'mission' && e.resource_id === mLive.mission_id).map(e => e.action);
      assert.deepEqual(actions, ['started', 'steered', 'completed']);
    } finally {
      unwire();
      sharedMissionTracker.reset();
    }
  });
});

describe('Area 5: workspace.autocheck, self-heal caps & direct-turn hook exhaustive scenarios', () => {
  test('handles worktree override/disable, commandOverride non-clobbering, validation, timeout abort & self-heal caps', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-m5-ac-'));
    const store = new Store(join(dir, 'state.sqlite'));
    clearWorkspaceAutoCheckCache();
    try {
      const rootWs = { workspace_id: 'ws-root', host_id: 'h1', name: 'root', remote_root: dir, anchor_path: '/a/r', state: EnvironmentState.ready, connection: { state: ChannelState.connected } };
      const wtWs = { workspace_id: 'ws-wt', host_id: 'h1', name: 'wt', remote_root: dir, anchor_path: '/a/w', state: EnvironmentState.ready, connection: { state: ChannelState.connected }, worktree: { parent_repo_root: dir, branch: 'feat/o' } };
      const wsMap = new Map([[rootWs.workspace_id, rootWs], [wtWs.workspace_id, wtWs]]);
      const workspaces = { get: (_p, id) => wsMap.get(id), list: () => [...wsMap.values()] };
      const router = { serving: () => ({ subprocess: makeSubprocess(), root: dir }) };
      const deps = { store, workspaces, router };

      // 1. Validation & disconnected workspace
      await assert.rejects(() => dispatchCollabRpc('workspace.autocheck.set', { workspace_id: 'ws-root', enabled: true, command: 'echo ok\nrm -rf /' }, undefined, 'owner', deps), err => err.code === 'invalid-input');
      await assert.rejects(() => dispatchCollabRpc('workspace.autocheck.set', { workspace_id: 'ws-root', enabled: true, command: 'x'.repeat(501) }, undefined, 'owner', deps), err => err.code === 'invalid-input');
      rootWs.connection.state = ChannelState.disconnected;
      await assert.rejects(() => dispatchCollabRpc('workspace.autocheck.run', { workspace_id: 'ws-root', command: 'echo hi' }, undefined, 'owner', deps), err => err.code === 'environment-unavailable');
      rootWs.connection.state = ChannelState.connected;

      // 2. Root enabled -> worktree explicitly overrides to disabled without deleting root config!
      await dispatchCollabRpc('workspace.autocheck.set', { workspace_id: 'ws-root', enabled: true, command: 'echo pass', max_auto_fix_rounds: 2 }, undefined, 'owner', deps);
      await dispatchCollabRpc('workspace.autocheck.set', { workspace_id: 'ws-wt', enabled: false, command: 'echo pass' }, undefined, 'owner', deps);
      const wtCfg = await dispatchCollabRpc('workspace.autocheck.get', { workspace_id: 'ws-wt' }, undefined, 'owner', deps);
      assert.equal(wtCfg.inherited, false);
      assert.equal(wtCfg.enabled, false);

      // 3. Ad-hoc commandOverride does NOT clobber cached last_result of saved command; changing saved command DOES invalidate cache!
      await dispatchCollabRpc('workspace.autocheck.run', { workspace_id: 'ws-root' }, undefined, 'owner', deps);
      const adhocFail = await dispatchCollabRpc('workspace.autocheck.run', { workspace_id: 'ws-root', command: 'exit 1' }, undefined, 'owner', deps);
      assert.equal(adhocFail.passed, false);
      const afterAdhoc = await dispatchCollabRpc('workspace.autocheck.get', { workspace_id: 'ws-root' }, undefined, 'owner', deps);
      assert.equal(afterAdhoc.last_result.passed, true);
      assert.equal(afterAdhoc.last_result.command, 'echo pass');

      await dispatchCollabRpc('workspace.autocheck.set', { workspace_id: 'ws-root', enabled: true, command: 'echo pass', max_auto_fix_rounds: 2 }, undefined, 'owner', deps);
      assert.equal((await dispatchCollabRpc('workspace.autocheck.get', { workspace_id: 'ws-root' }, undefined, 'owner', deps)).last_result.passed, true);
      await dispatchCollabRpc('workspace.autocheck.set', { workspace_id: 'ws-root', enabled: true, command: 'echo new-cmd', max_auto_fix_rounds: 2 }, undefined, 'owner', deps);
      assert.equal((await dispatchCollabRpc('workspace.autocheck.get', { workspace_id: 'ws-root' }, undefined, 'owner', deps)).last_result, null);

      // 4. AbortSignal kills slow command cleanly
      const ac = new AbortController();
      setTimeout(() => ac.abort('cancel-check'), 80);
      const slowRes = await dispatchCollabRpc('workspace.autocheck.run', { workspace_id: 'ws-root', command: 'sleep 5' }, ac.signal, 'owner', deps);
      assert.equal(slowRes.passed, false);

      // 5. Self-heal boundaries in runSandboxDelegationTask:
      // (a) max_auto_fix_rounds=0 -> 0 fix spawns; (b) max_auto_fix_rounds=2 exhausted -> 2 fix spawns & 3 disposals;
      // (c) hardCostUsd cap -> 0 fix spawns; (d) auto_check=false -> skipped; (e) coding failed -> skipped!
      const invoke = (m, p, s) => (m.startsWith('workspace.autocheck.') ? dispatchCollabRpc(m, p, s, 'owner', deps) : Promise.resolve({}));
      const runDelegCase = async ({ maxFix, cost, autoCheckOpt, coderStop = 'completed' }) => {
        await dispatchCollabRpc('workspace.autocheck.set', { workspace_id: 'ws-root', enabled: true, command: 'echo "always fails" >&2 && exit 1', max_auto_fix_rounds: maxFix }, undefined, 'owner', deps);
        let spawns = 0;
        let disposes = 0;
        const subagents = {
          async startActivation({ label }) {
            spawns += 1;
            return { childId: `c-${spawns}`, result: Promise.resolve({ stopReason: spawns === 1 ? coderStop : 'completed', output: [{ type: 'text', text: label }] }), async dispose() { disposes += 1; } };
          },
        };
        const res = await runSandboxDelegationTask({
          task: { label: 't', workspace: 'ws-root', prompt: 'hi', ...(autoCheckOpt !== undefined ? { auto_check: autoCheckOpt } : {}) },
          index: 0, fallbackLabel: 't', parent: { id: 'p' }, subagents, workspaces, hosts: { list: () => [] },
          router, principal: 'owner', invoke, limits: { maxConcurrentRuns: 4, hardCostUsd: 10 },
          collectMetrics: () => ({ activeRuns: 0, fleetCostUsd: cost }),
        });
        return { res, spawns, disposes };
      };

      const c0 = await runDelegCase({ maxFix: 0, cost: 0 });
      assert.equal(c0.spawns, 1); assert.equal(c0.res.auto_check.passed, false); assert.equal(c0.res.auto_check.fix_attempts, 0);

      const c2 = await runDelegCase({ maxFix: 2, cost: 0 });
      assert.equal(c2.spawns, 3); assert.equal(c2.disposes, 3); assert.equal(c2.res.auto_check.passed, false); assert.equal(c2.res.auto_check.fix_attempts, 2);

      const cBudget = await runDelegCase({ maxFix: 2, cost: 12 });
      assert.equal(cBudget.spawns, 1); assert.equal(cBudget.res.auto_check.fix_attempts, 0);

      const cOptOut = await runDelegCase({ maxFix: 2, cost: 0, autoCheckOpt: false });
      assert.equal(cOptOut.spawns, 1); assert.equal(cOptOut.res.auto_check, undefined);

      const cFailedCode = await runDelegCase({ maxFix: 2, cost: 0, coderStop: 'error' });
      assert.equal(cFailedCode.spawns, 1); assert.equal(cFailedCode.res.auto_check, undefined);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('attachDirectTurnAutoCheck dedupes run_id, guards concurrent in-flight runs, ignores failed runs & works via daemon fallback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-m5-hook-'));
    const store = new Store(join(dir, 'state.sqlite'));
    clearWorkspaceAutoCheckCache();
    try {
      const ws = { workspace_id: 'ws-d', host_id: 'h1', name: 'd', remote_root: dir, anchor_path: '/a/d', state: EnvironmentState.ready, connection: { state: ChannelState.connected } };
      const workspaces = { get: () => ws, list: () => [ws] };
      let spawnCount = 0;
      const baseSub = makeSubprocess();
      const router = { serving: () => ({ subprocess: { spawn: opts => { spawnCount += 1; return baseSub.spawn(opts); } }, root: dir }) };
      await dispatchCollabRpc('workspace.autocheck.set', { workspace_id: 'ws-d', enabled: true, command: 'sleep 0.12 && echo ok' }, undefined, 'owner', { store, workspaces, router });

      // 1. Coordinator path: failed run ignored, duplicate run_id deduped, overlapping run skipped while in-flight
      let listener = null;
      const published = [];
      const detach1 = attachDirectTurnAutoCheck({
        principal: 'owner', workspaces, router, store,
        coordinator: { subscribeAll: fn => { listener = fn; return () => { listener = null; }; } },
        hub: { publish: ev => published.push(ev) },
      });
      listener({ kind: 'exited', run: { run_id: 'r-fail', environment_id: 'ws-d', session_id: 's1', state: 'failed' } });
      listener({ kind: 'exited', run: { run_id: 'r-1', environment_id: 'ws-d', session_id: 's1', state: 'completed' } });
      listener({ kind: 'exited', run: { run_id: 'r-1', environment_id: 'ws-d', session_id: 's1', state: 'completed' } }); // dup
      listener({ kind: 'exited', run: { run_id: 'r-2', environment_id: 'ws-d', session_id: 's1', state: 'completed' } }); // concurrent in-flight
      for (let i = 0; i < 40 && published.length === 0; i += 1) await new Promise(r => setTimeout(r, 25));
      assert.equal(spawnCount, 1);
      assert.equal(published.length, 1);
      detach1();

      // 2. Daemon-client fallback path (no coordinator.subscribeAll)
      let daemonEvFn = null;
      const fakeClient = { onEvent: fn => { daemonEvFn = fn; return () => { daemonEvFn = null; }; } };
      const detach2 = attachDirectTurnAutoCheck({
        principal: 'owner', workspaces, router, store,
        coordinator: { get: (_p, id) => ({ run_id: id, environment_id: 'ws-d', session_id: 's2', state: 'completed' }) },
        daemons: { clients: new Map([['h1', fakeClient]]), onClient: () => () => {} },
        hub: { publish: ev => published.push(ev) },
      });
      daemonEvFn({ kind: 'exited', run_id: 'r-daemon-3' });
      for (let i = 0; i < 40 && published.length < 2; i += 1) await new Promise(r => setTimeout(r, 25));
      assert.equal(spawnCount, 2);
      assert.equal(published.length, 2);
      detach2();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
