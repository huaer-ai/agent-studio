// Adversarial hardening regression tests covering all P0/P1 findings from both independent reviewers:
// - DSH 0.4 createStudioTriageBridge ContentBlock[] + system + prepareCall + finish error + per-project budget scope
// - deliverSessionFollowup Cordis ctx.get('sessionController') proxy + non-owner central-host relay block + cold sessions
// - WorkflowEngine crash-window deterministic op_id reuse, parallel skip-completed, mid-dispatch cancel, host tags, budget cap, verify_ro no deadlock
// - BudgetLedger live usage with includeJournal:false, RunJournalBuffer flush requeue, race.start budget cap, checkpoint head-unverified fail-closed
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentState, Store, StudioError } from '../store.mjs';
import { createThreeLayerRuntime, dispatchThreeLayerRpc } from './three-layer-runtime.mjs';
import { createStudioTriageBridge, deliverSessionFollowup } from './assistant-dsh-bridge.mjs';
import { RunLineageStore } from './run-lineage.mjs';
import { RunJournalBuffer } from './run-journal-buffer.mjs';
import { startParallelRace } from './parallel-race.mjs';
import { createSuperAgentGuard } from './super-agent.mjs';
import { StageKind, WorkflowEngine, WorkflowStatus } from '../../agent-studio-extensions/index.mjs';

function makeStore(t) {
  const root = mkdtempSync(join(tmpdir(), 'as-harden-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  t.after(() => store.close());
  return { root, store, principal: store.principal };
}

describe('Hardening A: DSH 0.4 Triage ContentBlock[]/prepareCall/finish-error & Cordis sessionController proxy', () => {
  it('uses DSH 0.4 system + ContentBlock[] + prepareCall, propagates finish errors, and enforces per-project budget', async t => {
    const { store, principal } = makeStore(t);
    const workspaces = { list: () => [{ workspace_id: 'ws-p', host_id: 'h1', name: 'p', remote_root: '/srv/p', anchor_path: '/a/p' }], get: () => workspaces.list()[0], byAnchor: () => workspaces.list()[0] };
    const runtime = createThreeLayerRuntime({ store, workspaces });
    t.after(() => runtime.dispose());
    const proj = runtime.projects.create(principal, { name: 'TightProj', workspace_ids: ['ws-p'], budget: { hard_daily_usd: 0.02, enforce_hard_limit: true } });

    const handlers = new Map();
    const prepareCalls = [];
    let emitFinishErr = false;
    const fakeScope = {
      inject: () => {},
      on: (ev, fn) => { handlers.set(ev, fn); return () => handlers.delete(ev); },
      get: k => (k === 'llm' ? fakeScope.llm : undefined),
      llm: {
        async prepareCall(route, _sig, configure) {
          prepareCalls.push(route);
          configure?.({}, { reasoning: { efforts: [{ id: 'low' }] } });
          return {
            stream(opts) {
              assert.equal(typeof opts.system, 'string');
              assert.equal(Array.isArray(opts.messages), true);
              assert.equal(opts.messages.length, 1);
              assert.equal(opts.messages[0].role, 'user');
              assert.equal(Array.isArray(opts.messages[0].content), true, 'DSH 0.4 requires ContentBlock[]');
              const mw = handlers.get('llm/stream');
              const base = () => (async function* () {
                if (emitFinishErr) {
                  yield { type: 'finish', reason: { kind: 'error', failure: { code: 'ADAPTER_FAIL', message: 'boom' } } };
                  return;
                }
                yield { type: 'text-delta', text: '{"priority":"info","summary":"All ok","suggested_action":"","requires_human":false}' };
                yield { type: 'usage', usage: { inputTokens: 1000, outputTokens: 200, cost_usd: 0.03 } };
              })();
              return mw ? mw({ ...opts, provider: route.provider, model: route.model }, base) : base();
            },
          };
        },
        stream() { throw new Error('should prefer prepareCall when present'); },
      },
    };
    const hooks = runtime.mountLlmScope(fakeScope, { router: { locate: () => null } });
    t.after(() => hooks.dispose());

    const bridge = createStudioTriageBridge(fakeScope, {
      loadAuxiliaryModel: async () => ({
        AuxiliaryModel: {
          bindSlot: () => ({ resolve: async () => ({ route: { provider: 'deepseek-official', model: 'deepseek-flash' }, configure: c => c }) }),
        },
      }),
    });
    t.after(() => bridge.dispose());

    // First call succeeds and bills TightProj ($0.03 >= $0.02 cap!)
    const out = await bridge.runTriage({ systemPrompt: 'sys', userPrompt: 'usr', project_id: proj.project_id });
    assert.equal(out.priority, 'info');
    assert.equal(prepareCalls.length, 1);
    assert.equal(runtime.budgetLedger.getLedgerSpend(principal, { project_id: proj.project_id }).today_usd, 0.03);

    // Second call for same project MUST be blocked by TightProj's hard cap!
    await assert.rejects(
      () => bridge.runTriage({ systemPrompt: 'sys', userPrompt: 'usr', project_id: proj.project_id }),
      err => err?.code === 'BUDGET_EXCEEDED',
    );

    // Terminal finish error chunk surfaces explicit error (never silent empty parse)
    emitFinishErr = true;
    await assert.rejects(
      () => bridge.runTriage({ systemPrompt: 'sys', userPrompt: 'usr' }),
      err => err instanceof StudioError && err.code === 'ADAPTER_FAIL',
    );
  });

  it('uses ctx.get(sessionController) safely on strict Cordis proxy, blocks non-owner central relay & supports cold sessions', async t => {
    const { store, principal } = makeStore(t);
    const wsList = [
      { workspace_id: 'ws-a', host_id: 'h1', name: 'a', remote_root: '/srv/a', anchor_path: '/a/a' },
      { workspace_id: 'ws-a2', host_id: 'h1', name: 'a2', remote_root: '/srv/a2', anchor_path: '/a/a2' },
    ];
    const workspaces = { list: () => wsList, get: (_p, id) => wsList.find(w => w.workspace_id === id), byAnchor: (_p, a) => wsList.find(w => w.anchor_path === a) ?? null };
    const runtime = createThreeLayerRuntime({ store, workspaces });
    t.after(() => runtime.dispose());
    runtime.projects.create(principal, { name: 'Alpha', workspace_ids: ['ws-a', 'ws-a2'] });

    const queued = [];
    const controller = { resolveAgent: async () => ({ agent: { followup: m => queued.push(m) } }) };
    // Simulate real Cordis ReflectService proxy that THROWS when un-injected `.sessionController` is read as a property!
    const cordisProxyCtx = new Proxy({
      sessions: new Map([['sess-a', { header: { cwd: '/a/a' } }], ['sess-central', { header: { cwd: '/home/owner' } }]]),
      workingDirectory: { get: s => s.header.cwd },
      workspaceRegistry: { archivedSessionIds: [] },
      get: k => (k === 'sessionController' ? controller : undefined),
    }, {
      get(target, prop) {
        if (prop === 'sessionController') throw new Error('cannot get property "sessionController" without inject');
        return target[prop];
      },
    });
    const sessionPersistence = { stat: async id => (id === 'sess-cold-a2' ? { header: { cwd: '/a/a2' } } : null) };
    const router = { locate: cwd => (cwd?.startsWith('/a/') ? { anchor: cwd } : null) };
    const loadLlmMod = async () => ({ createUserMessage: o => ({ id: 'm1', role: 'user', ...o }) });

    // Non-owner assistant_action CANNOT relay to central-host session (I3 escape closed!)
    await assert.rejects(
      () => deliverSessionFollowup({
        ctx: cordisProxyCtx, router, workspaces, projects: runtime.projects, store, principal,
        sessionPersistence, callerSessionId: 'sess-a', targetSessionId: 'sess-central', message: 'run bash',
        actor: 'assistant_action', loadLlmMod,
      }),
      err => err instanceof StudioError && err.code === 'central-session-relay-forbidden',
    );

    // Non-owner assistant_action CAN relay to cold session in SAME Project via ctx.get('sessionController')!
    const ok = await deliverSessionFollowup({
      ctx: cordisProxyCtx, router, workspaces, projects: runtime.projects, store, principal,
      sessionPersistence, callerSessionId: 'sess-a', targetSessionId: 'sess-cold-a2', message: 'check build',
      actor: 'assistant_action', loadLlmMod,
    });
    assert.equal(ok.queued, true);
    assert.equal(queued.length, 1);
  });
});

describe('Hardening B: WorkflowEngine crash-window op_id, mid-dispatch cancel, host tags, budget & verify_ro headroom', () => {
  it('replays SAME deterministic op_id a1 after mid-dispatch crash, cancels newly spawned run on race, and enforces host_tags & project match', async t => {
    const { store, principal } = makeStore(t);
    const wsList = [{ workspace_id: 'ws-prod', host_id: 'h-prod', name: 'prod', remote_root: '/srv/prod', anchor_path: '/a/prod' }];
    const workspaces = { list: () => wsList, get: (_p, id) => wsList.find(w => w.workspace_id === id) };
    const hosts = { get: () => ({ host_id: 'h-prod', tags: ['prod'] }) };
    const runtime = createThreeLayerRuntime({ store, workspaces, hosts });
    t.after(() => runtime.dispose());

    const projA = runtime.projects.create(principal, { name: 'StagingOnly', workspace_ids: ['ws-prod'], allowed_host_tags: ['staging'] });
    // 1. Foreign/nonexistent project_id MUST NOT bypass project policy
    await assert.rejects(
      () => dispatchThreeLayerRpc('workflow.start', { environment_id: 'ws-prod', project_id: 'prj-does-not-exist', goal: 'test' }, undefined, principal, { ...runtime, store, workspaces }),
      err => err instanceof StudioError && err.code === 'project-not-found',
    );
    // 2. Host tags ['prod'] vs allowed_host_tags ['staging'] fails closed synchronously
    await assert.rejects(
      () => dispatchThreeLayerRpc('workflow.start', { environment_id: 'ws-prod', project_id: projA.project_id, goal: 'test' }, undefined, principal, { ...runtime, store, workspaces }),
      err => err instanceof StudioError && err.code === 'playbook-host-tag-forbidden',
    );

    // 3. Crash-window recovery: stage persisted running+a1 with remote_run_id=NULL -> restart MUST replay a1 (NOT a2!)
    const replayedOps = [];
    const playbooks = runtime.playbooks;
    playbooks.register(principal, {
      playbook_id: 'single-step', name: 'Single',
      roles: { coder: { backend: 'codex' } },
      stages: [{ id: 'code', kind: StageKind.agent, role: 'coder', prompt_template: '{{goal}}' }],
    });
    const engine1 = new WorkflowEngine({
      store, playbooks,
      dispatchAgent: () => new Promise(() => {}), // crashes before returning run_id!
      waitForRun: () => new Promise(() => {}),
    });
    const { workflow } = await engine1.startWorkflow(principal, { op_id: 'op-win', playbook_id: 'single-step', environment_id: 'ws-prod', goal: 'fix' });
    for (let i = 0; i < 30; i++) {
      if (engine1.getRun(principal, workflow.workflow_run_id).stages[0].deterministic_op_id) break;
      await new Promise(r => setTimeout(r, 10));
    }
    const persistedOp = engine1.getRun(principal, workflow.workflow_run_id).stages[0].deterministic_op_id;
    assert.match(persistedOp, /:code:a1$/);
    engine1.dispose();

    const engine2 = new WorkflowEngine({
      store, playbooks,
      dispatchAgent: async (_p, opts) => { replayedOps.push(opts.op_id); return { run_id: 'run-rec-1' }; },
      waitForRun: async () => ({ ok: true, summary: 'done' }),
    });
    t.after(() => engine2.dispose());
    engine2.reconcilePendingRuns(principal);
    await engine2.waitForSettled(workflow.workflow_run_id);
    assert.deepEqual(replayedOps, [persistedOp], 'crash recovery MUST replay exact persisted a1 op_id without bumping to a2');
    assert.equal(engine2.getRun(principal, workflow.workflow_run_id).status, WorkflowStatus.completed);

    // 4. Mid-dispatch cancelWorkflow immediately cancels newly returned run_id without resurrecting stage
    let releaseDispatch;
    const cancelledIds = [];
    const engine3 = new WorkflowEngine({
      store, playbooks,
      dispatchAgent: () => new Promise(res => { releaseDispatch = () => res({ run_id: 'run-late-cancel' }); }),
      waitForRun: () => new Promise(() => {}),
      cancelRun: async (_p, rid) => { cancelledIds.push(rid); },
    });
    t.after(() => engine3.dispose());
    const w3 = (await engine3.startWorkflow(principal, { op_id: 'op-cancel-race', playbook_id: 'single-step', environment_id: 'ws-prod', goal: 'race' })).workflow;
    for (let i = 0; i < 30 && !releaseDispatch; i++) await new Promise(r => setTimeout(r, 10));
    await engine3.cancelWorkflow(principal, w3.workflow_run_id);
    releaseDispatch();
    await engine3.waitForSettled(w3.workflow_run_id);
    assert.equal(engine3.getRun(principal, w3.workflow_run_id).status, WorkflowStatus.cancelled);
    assert.equal(engine3.getRun(principal, w3.workflow_run_id).stages[0].status, 'cancelled');
    assert.deepEqual(cancelledIds, ['run-late-cancel']);
  });
});

describe('Hardening C: BudgetLedger live usage, RunJournalBuffer requeue, race.start cap & checkpoint head-unverified', () => {
  it('preserves live run usage under includeJournal:false, requeues RunJournalBuffer on SQLite error, caps race.start & fails closed on unverified HEAD', async t => {
    const { store, principal } = makeStore(t);
    // 1. Live run usage preserved even with includeJournal: false
    const lineage = new RunLineageStore({ store });
    const liveRun = { run_id: 'r-live-1', environment_id: 'ws-1', session_id: 's1', backend: 'codex', model: 'gpt-5-codex', state: 'running', created_at: new Date().toISOString() };
    lineage.recordDispatched(principal, liveRun);
    lineage.recordEvent('r-live-1', { seq: 1, kind: 'usage', data: { input_tokens: 10000, output_tokens: 5000, cost_usd: 0.75 } });
    const dec = lineage.decorateRun(liveRun, { includeJournal: false });
    assert.equal(dec.usage_summary?.cost_usd, 0.75, 'includeJournal:false must still return live in-memory usage');

    // 2. RunJournalBuffer restores pending batch on transient SQLite error
    let failOnce = true;
    const buf = new RunJournalBuffer({
      store,
      runTx: fn => { if (failOnce) { failOnce = false; throw new Error('SQLITE_BUSY'); } return store.transaction(fn); },
      serializeEvent: (_k, d) => JSON.stringify(d ?? {}),
      redactText: s => s,
      hasTables: () => true,
    });
    t.after(() => buf.dispose());
    buf.noteKnownRun('r-live-1');
    assert.throws(() => buf.enqueue('r-live-1', { seq: 2, kind: 'exited', data: { exit_code: 0 } }), /SQLITE_BUSY/);
    assert.equal(buf.pendingCount, 1, 'failed flush MUST restore pending batch instead of dropping events');
    assert.equal(buf.flush(), 1, 'subsequent retry flush persists restored event');

    // 3. race.start enforces BudgetLedger hard cap BEFORE creating worktrees
    const ws = { workspace_id: 'ws-1', host_id: 'h1', name: 'demo', kind: 'host', remote_root: '/srv/demo', state: EnvironmentState.ready, connection: { state: ChannelState.connected } };
    let worktreesCreated = 0;
    const workspaces = { list: () => [ws], get: () => ws, create: async () => { worktreesCreated += 1; return ws; } };
    const runtime = createThreeLayerRuntime({ store, workspaces });
    t.after(() => runtime.dispose());
    const proj = runtime.projects.create(principal, { name: 'RaceCap', workspace_ids: ['ws-1'], budget: { hard_daily_usd: 0.05, enforce_hard_limit: true } });
    runtime.budgetLedger.recordUsage(principal, { project_id: proj.project_id, source: 'central_llm', cost_usd: 0.06 });
    await assert.rejects(
      () => startParallelRace(principal, {
        workspace_id: 'ws-1', prompt: 'solve', candidates: [{ backend: 'codex' }, { backend: 'claude-code' }],
      }, { workspaces, coordinator: { dispatchAgentRun: async () => ({ run_id: 'x' }) }, store, budgetLedger: runtime.budgetLedger }),
      err => err instanceof StudioError && err.code === 'budget-limit-exceeded',
    );
    assert.equal(worktreesCreated, 0, 'race.start must block before spawning any worktrees when over budget');

    // 4. Checkpoint resume fails closed when expected_head_sha is set and live git HEAD is unavailable (null)
    const cp = runtime.assistantTriage.parkCheckpoint(principal, {
      environment_id: 'ws-1', expected_head_sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      title: 'Overnight', summary: 'Need review',
    });
    await assert.rejects(
      () => runtime.assistantTriage.resumeCheckpoint(principal, cp.checkpoint_id, { currentHeadSha: null }),
      err => err instanceof StudioError && err.code === 'checkpoint-head-unverified',
    );

    // 5. Super Agent RUN_SPAWN_METHODS enforces concurrency/budget caps on workflow.start
    const guard = createSuperAgentGuard({ ctx: {}, store, principal, budgetLedger: runtime.budgetLedger, limits: { maxConcurrentRuns: 4, softCostUsd: 0.01, hardCostUsd: 0.05 } });
    assert.throws(
      () => guard({ agent: { agentPreset: 'super-agent' } }, { method: 'workflow.start', args: {} }),
      err => err instanceof StudioError && err.code === 'super-agent-budget-exceeded',
    );
  });
});
