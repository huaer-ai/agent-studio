// Adversarial Review Regression Suite for PR #380 (P0-1..P0-3, P1-4..P1-8, P2-10).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { EnvironmentState, HostState, Store, StudioError } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { WorkflowEngine, runReadOnlyVerifier } from '../../agent-studio-extensions/index.mjs';
import { BudgetLedger } from './budget-ledger.mjs';
import { createThreeLayerRuntime, dispatchThreeLayerRpc } from './three-layer-runtime.mjs';
import { buildUsageAnalytics } from './usage-analytics.mjs';

function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-w1-rev-'));
  const store = new Store(join(dir, 'bindings.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store, principal: store.principal };
}

describe('PR #380 Adversarial Fixes: WorkflowEngine P0-1, P0-2, P1-4, P1-5 & case-insensitive host tags', () => {
  it('P0-1: fails fast on non-retryable stage errors and bounds pre-increment retries without livelock', async t => {
    const { store, principal } = makeStore(t);
    const runtime = createThreeLayerRuntime({ store, workspaces: { list: () => [] } });
    t.after(() => runtime.dispose());

    // 1. Non-retryable error (budget-limit-exceeded during stage execution) must fail on attempt 1 without retrying even when max_retries=3.
    let budgetCalls = 0;
    const eng1 = new WorkflowEngine({
      store,
      playbooks: runtime.playbooks,
      budgetGuard: {
        checkAndReserve: () => {
          budgetCalls += 1;
          if (budgetCalls === 1) return { release() {} }; // allow startWorkflow pre-check
          throw new StudioError('budget-limit-exceeded', 'cap reached');
        },
      },
      dispatchAgent: async () => ({ run_id: 'never' }),
      waitForRun: async () => ({ ok: true }),
    });
    t.after(() => eng1.dispose());
    runtime.playbooks.register(principal, {
      playbook_id: 'nr-test',
      name: 'NR Test',
      roles: { builder: { backend: 'codex' } },
      stages: [{ id: 's1', name: 'S1', kind: 'agent', role: 'builder', on_failure: 'retry_stage', max_retries: 3, prompt_template: '{{goal}}' }],
    });
    const { workflow: wf1 } = await eng1.startWorkflow(principal, { playbook_id: 'nr-test', environment_id: 'ws-1', goal: 'Go' });
    await eng1.waitForSettled(wf1.workflow_run_id);
    assert.equal(eng1.getRun(principal, wf1.workflow_run_id).status, 'failed');
    assert.equal(budgetCalls, 2, '1 startWorkflow pre-check + 1 stage check, non-retryable error must NEVER retry');

    // 2. Retryable pre-increment throw (dispatchAgent throws before recording stage attempt) must bound retries cleanly.
    let dispatchCalls = 0;
    const eng2 = new WorkflowEngine({
      store,
      playbooks: runtime.playbooks,
      dispatchAgent: async () => {
        dispatchCalls += 1;
        throw new StudioError('daemon-unreachable', 'temporary disconnect');
      },
      waitForRun: async () => ({ ok: true }),
    });
    t.after(() => eng2.dispose());
    runtime.playbooks.register(principal, {
      playbook_id: 'retry-bound',
      name: 'Retry Bound',
      roles: { builder: { backend: 'codex' } },
      stages: [{ id: 's1', name: 'S1', kind: 'agent', role: 'builder', on_failure: 'retry_stage', max_retries: 2, prompt_template: '{{goal}}' }],
    });
    const { workflow: wf2 } = await eng2.startWorkflow(principal, { playbook_id: 'retry-bound', environment_id: 'ws-1', goal: 'Go' });
    await eng2.waitForSettled(wf2.workflow_run_id);
    assert.equal(eng2.getRun(principal, wf2.workflow_run_id).status, 'failed');
    assert.equal(dispatchCalls, 3, 'initial attempt + 2 retries = 3 total dispatches, zero livelock');
  });

  it('P0-2: evicted daemon run recovery bumps attempt and uses a fresh deterministic_op_id', async t => {
    const { store, principal } = makeStore(t);
    const runtime = createThreeLayerRuntime({ store, workspaces: { list: () => [] } });
    t.after(() => runtime.dispose());
    const seenOpIds = [];
    let inspectCalls = 0;

    // First engine starts the run, then simulates process crash while stage is running.
    const eng1 = new WorkflowEngine({
      store,
      playbooks: runtime.playbooks,
      dispatchAgent: async (_p, req) => { seenOpIds.push(req.op_id); return { run_id: `run-${seenOpIds.length}` }; },
      waitForRun: () => new Promise(() => {}), // hangs until disposed (simulates crash)
    });
    runtime.playbooks.register(principal, {
      playbook_id: 'evict-recover',
      name: 'Evict Recover',
      roles: { builder: { backend: 'codex' } },
      stages: [{ id: 's1', name: 'Build', kind: 'agent', role: 'builder', prompt_template: '{{goal}}' }],
    });
    const { workflow } = await eng1.startWorkflow(principal, { playbook_id: 'evict-recover', environment_id: 'ws-1', goal: 'Build' });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(seenOpIds.length, 1);
    eng1.dispose();

    // Restarted engine sees inspectRun -> { missing: true }, MUST re-dispatch with a NEW op_id!
    const eng2 = new WorkflowEngine({
      store,
      playbooks: runtime.playbooks,
      inspectRun: async () => { inspectCalls += 1; return { missing: true }; },
      dispatchAgent: async (_p, req) => { seenOpIds.push(req.op_id); return { run_id: `run-${seenOpIds.length}` }; },
      waitForRun: async () => ({ ok: true, summary: 'recovered ok', costUsd: 0.02 }),
    });
    t.after(() => eng2.dispose());
    eng2.reconcilePendingRuns(principal, { environment_id: 'ws-1' });
    await eng2.waitForSettled(workflow.workflow_run_id);
    assert.equal(inspectCalls, 1);
    assert.equal(seenOpIds.length, 2);
    assert.notEqual(seenOpIds[1], seenOpIds[0], 'evicted-run recovery MUST rotate deterministic_op_id');
    assert.equal(eng2.getRun(principal, workflow.workflow_run_id).status, 'completed');
  });

  it('P1-4 & P1-5 & P2-10: immediate resume on workflow_sleeping, concurrent idempotency_key race, and case-insensitive host tags', async t => {
    const { store, principal } = makeStore(t);
    const runtime = createThreeLayerRuntime({ store, workspaces: { list: () => [] } });
    t.after(() => runtime.dispose());

    let resolveCtxCount = 0;
    const eng = new WorkflowEngine({
      store,
      playbooks: runtime.playbooks,
      resolveContext: async () => {
        resolveCtxCount += 1;
        await new Promise(r => setTimeout(r, 25)); // overlap concurrent startWorkflow calls
        return { project: null, profileBackends: null, hostTags: ['GPU-A100'], gitRef: 'main', headSha: 'a'.repeat(40) };
      },
      dispatchAgent: async () => ({ run_id: 'run-after-gate' }),
      waitForRun: async () => ({ ok: true, summary: 'done after gate', costUsd: 0.01 }),
    });
    t.after(() => eng.dispose());

    runtime.playbooks.register(principal, {
      playbook_id: 'gate-then-run',
      name: 'Gate Then Run',
      constraints: { allowed_host_tags: ['gpu-a100'] }, // lowercase vs host's GPU-A100 (P2-10)
      roles: { builder: { backend: 'codex' } },
      stages: [
        { id: 'g1', name: 'Gate', kind: 'human_gate', prompt_template: 'Approve {{goal}}' },
        { id: 's2', name: 'Run', kind: 'agent', role: 'builder', prompt_template: 'Run {{goal}}' },
      ],
    });

    // P1-4: Resume synchronously inside workflow_sleeping listener!
    let resumePromise = null;
    eng.onEvent(ev => {
      if (ev.type === 'workflow_sleeping' && !resumePromise) {
        resumePromise = eng.resumeWorkflow(principal, ev.workflow_run_id, { currentHeadSha: 'a'.repeat(40) });
      }
    });

    // P1-5: Race two startWorkflow calls with identical op_id.
    const [r1, r2] = await Promise.all([
      eng.startWorkflow(principal, { playbook_id: 'gate-then-run', environment_id: 'ws-1', goal: 'Ship', op_id: 'idem-race-1' }),
      eng.startWorkflow(principal, { playbook_id: 'gate-then-run', environment_id: 'ws-1', goal: 'Ship', op_id: 'idem-race-1' }),
    ]);
    assert.ok(resolveCtxCount >= 2);
    assert.equal(r1.workflow.workflow_run_id, r2.workflow.workflow_run_id);
    assert.ok(r1.idempotent_replay || r2.idempotent_replay, 'losing racer MUST return idempotent_replay: true');

    await eng.waitForSettled(r1.workflow.workflow_run_id);
    assert.ok(resumePromise, 'workflow_sleeping listener should have invoked resumeWorkflow immediately');
    await resumePromise;
    await eng.waitForSettled(r1.workflow.workflow_run_id);
    assert.equal(eng.getRun(principal, r1.workflow.workflow_run_id).status, 'completed');
  });
});

describe('PR #380 Adversarial Fixes: Checkpoint P0-3/P1-6 & Accounting/Project/Verifier P1-8', () => {
  it('P0-3 & P1-6: blocks checkpoint.park workflow_run_id & central-host native_session_id, rolls back onResume failure, uses profile backend & enforces allowed_host_tags', async t => {
    const { store, principal } = makeStore(t);
    const wsList = [
      { workspace_id: 'ws-a', host_id: 'h-gpu', name: 'A', remote_root: '/srv/a', anchor_path: '/anchors/a', state: EnvironmentState.ready },
      { workspace_id: 'ws-b', host_id: 'h-cpu', name: 'B', remote_root: '/srv/b', anchor_path: '/anchors/b', state: EnvironmentState.ready },
    ];
    const workspaces = {
      list: () => wsList,
      get: (_p, id) => wsList.find(w => w.workspace_id === id),
      byAnchor: (_p, a) => wsList.find(w => w.anchor_path === a) ?? null,
    };
    const hosts = {
      get: (_p, id) => (id === 'h-gpu' ? { host_id: 'h-gpu', tags: ['gpu'] } : { host_id: 'h-cpu', tags: ['cpu'] }),
    };
    const profiles = {
      assignedForExecution: (_p, hostId) => (hostId === 'h-gpu'
        ? { content: { model_config: { backend_bindings: { 'claude-code': { provider: 'anth', model: 'claude-sonnet-4-6' } }, providers: { anth: { api: 'anthropic-messages', models: ['claude-sonnet-4-6'] } } } } }
        : null),
    };
    const router = { locate: cwd => (cwd.startsWith('/anchors/') ? { anchor: cwd } : null) };
    const ctx = {
      sessions: new Map([
        ['sess-central', { header: { cwd: '/home/ubuntu/central' } }],
        ['sess-ws-a', { header: { cwd: '/anchors/a' } }],
        ['sess-ws-b', { header: { cwd: '/anchors/b' } }],
      ]),
      workingDirectory: { get: s => s.header.cwd },
    };
    const runtime = createThreeLayerRuntime({ store, workspaces, hosts, profiles });
    t.after(() => runtime.dispose());
    const projA = runtime.projects.create(principal, { name: 'ProjA', workspace_ids: ['ws-a'], allowed_host_tags: ['gpu'] });
    const projB = runtime.projects.create(principal, { name: 'ProjB', workspace_ids: ['ws-b'], allowed_host_tags: ['gpu'] });

    // 1. Reject workflow_run_id via external checkpoint.park
    await assert.rejects(
      () => dispatchThreeLayerRpc('checkpoint.park', { title: 'Spoof', summary: 'x', workflow_run_id: 'wf-victim' }, undefined, principal, { ...runtime, ctx, router, store, workspaces, hosts, profiles, via: 'orchestrator' }),
      err => err instanceof StudioError && err.code === 'workflow-checkpoint-internal',
    );

    // 2. Reject central-host native_session_id via checkpoint.park (blocks I3 deferred injection!)
    await assert.rejects(
      () => dispatchThreeLayerRpc('checkpoint.park', { title: 'Inject', summary: 'x', native_session_id: 'sess-central', resume_prompt: 'pwn' }, undefined, principal, { ...runtime, ctx, router, store, workspaces, hosts, profiles, via: 'mcp' }),
      err => err instanceof StudioError && err.code === 'central-session-relay-forbidden',
    );

    // 3. Reject cross-project native_session_id via checkpoint.park
    await assert.rejects(
      () => dispatchThreeLayerRpc('checkpoint.park', { title: 'Cross', summary: 'x', project_id: projA.project_id, native_session_id: 'sess-ws-b' }, undefined, principal, { ...runtime, ctx, router, store, workspaces, hosts, profiles, via: 'orchestrator' }),
      err => err instanceof StudioError && err.code === 'cross-project-forbidden',
    );

    // 4. Standalone checkpoint on ws-b (host h-cpu violates projB allowed_host_tags=['gpu']): resume fails AND rolls back state!
    const cpBadHost = runtime.assistantTriage.parkCheckpoint(principal, {
      project_id: projB.project_id, environment_id: 'ws-b', expected_head_sha: 'b'.repeat(40), title: 'Bad Host', summary: 'Wait', resume_prompt: 'Run',
    });
    const fakeCoord = { dispatchAgentRun: async () => ({ run_id: 'r-should-not-run' }) };
    await assert.rejects(
      () => dispatchThreeLayerRpc('checkpoint.resume', { checkpoint_id: cpBadHost.checkpoint_id, current_head_sha: 'b'.repeat(40) }, undefined, principal, { ...runtime, ctx, router, store, workspaces, hosts, profiles, coordinator: fakeCoord }),
      err => err instanceof StudioError && err.code === 'host-tag-forbidden',
    );
    assert.equal(runtime.assistantTriage.getCheckpoint(principal, cpBadHost.checkpoint_id).state, 'sleeping_awaiting_human', 'failed onResume MUST roll back checkpoint state');

    // 5. Standalone checkpoint on ws-a resolves workspace profile's configured backend ('claude-code'), NOT hardcoded 'codex'!
    const dispatched = [];
    const cpGood = runtime.assistantTriage.parkCheckpoint(principal, {
      project_id: projA.project_id, environment_id: 'ws-a', expected_head_sha: 'a'.repeat(40), title: 'Good Host', summary: 'Wait', resume_prompt: 'Ship it',
    });
    const res = await dispatchThreeLayerRpc('checkpoint.resume', { checkpoint_id: cpGood.checkpoint_id, current_head_sha: 'a'.repeat(40) }, undefined, principal, {
      ...runtime, ctx, router, store, workspaces, hosts, profiles,
      coordinator: { dispatchAgentRun: async (_p, req) => { dispatched.push(req); return { run_id: 'run-cc-1', state: RunState.running }; } },
    });
    assert.equal(res.outcome.mode, 'agent_dispatch');
    assert.equal(res.outcome.backend, 'claude-code');
    assert.equal(dispatched[0].backend, 'claude-code');
    assert.equal(dispatched[0].model, 'anth/claude-sonnet-4-6');
  });

  it('P1-8: sums cache+reasoning tokens, skips empty verifier usage rows, uses project budget in analytics, unbinds on project.archive, and normalizes trailing slashes in verifier', async t => {
    const { store, principal } = makeStore(t);
    const fixedNow = Date.parse('2026-12-20T12:00:00.000Z');
    const workspaces = {
      list: () => [{ workspace_id: 'ws-1', host_id: 'h1', name: 'Repo', remote_root: '/srv/repo/', state: EnvironmentState.ready }],
      get: (_p, id) => (id === 'ws-1' ? { workspace_id: 'ws-1', host_id: 'h1', name: 'Repo', remote_root: '/srv/repo/', state: EnvironmentState.ready } : null),
    };
    const runtime = createThreeLayerRuntime({ store, workspaces });
    t.after(() => runtime.dispose());

    const proj = runtime.projects.create(principal, {
      name: 'Alpha', workspace_ids: ['ws-1'],
      budget: { daily_usd: 2, hard_daily_usd: 2, enforce_hard_limit: true },
    });
    const ledger = new BudgetLedger({ store, projects: runtime.projects, workspaces, nowMsFn: () => fixedNow });

    // Cache + reasoning tokens MUST be included in ledger totals & usage analytics!
    ledger.recordUsage(principal, {
      project_id: proj.project_id, source: 'central_llm', model: 'deepseek-reasoner',
      input_tokens: 100, output_tokens: 50, cache_read_tokens: 400, cache_write_tokens: 20, reasoning_tokens: 300, cost_usd: 1.0,
    });
    const spend = ledger.getLedgerSpend(principal, { project_id: proj.project_id, nowMs: fixedNow });
    assert.equal(spend.tokens_today, 870);

    // summarizeAndRecordEvents with zero usage events MUST return null (no bogus $0 row).
    const port = ledger.createExtensionPort(principal);
    assert.equal(port.summarizeAndRecordEvents({ source: 'verifier', ref_id: 'v1', events: [{ kind: 'exited', data: { exit_code: 0 } }] }), null);

    // usage.analytics with project_id MUST use the project's budget ($2 -> 50% daily_pct), NOT unset global budget (0%).
    const analytics = buildUsageAnalytics(principal, { days: 7, project_id: proj.project_id }, { store, workspaces, projects: runtime.projects, budgetLedger: ledger, nowMsFn: () => fixedNow });
    assert.equal(analytics.summary.total_tokens, 870);
    assert.equal(analytics.budget.scope, 'project');
    assert.equal(analytics.budget.daily_usd, 2);
    assert.equal(analytics.budget.daily_pct, 50);

    // Verifier trailing-slash normalization: workspaceRoot '/srv/repo' matches workspace remote_root '/srv/repo/'!
    const seenEnv = [];
    let capturedNonce = '';
    const fakeDaemon = {
      createSandbox: async () => ({ container_id: 'c1', workspace_read_only: true }),
      removeSandbox: async () => ({}),
      startAgent: async p => { capturedNonce = /<verifier_verdict\s+nonce="([a-f0-9]+)">/.exec(String(p.prompt ?? ''))?.[1] ?? ''; return {}; },
      attachAndReplay: async runId => ({
        events: [
          { seq: 1, run_id: runId, kind: 'assistant_delta', data: { text: `<verifier_verdict nonce="${capturedNonce}">{"nonce":"${capturedNonce}","verdict":"pass","summary":"ok"}</verifier_verdict>` } },
          { seq: 2, run_id: runId, kind: 'exited', data: { exit_code: 0 } },
        ],
      }),
    };
    await runReadOnlyVerifier({
      store, hosts: { get: () => ({ host_id: 'h1', name: 'n1', state: HostState.ready, docker_ready: true, generation: 1 }) },
      workspaces, profiles: { assignedForExecution: () => ({ content: { sandbox_spec: { image: 'img:1' } } }) },
      daemons: { ensureConnected: async () => fakeDaemon },
      principal, hostId: 'h1', workspaceRoot: '/srv/repo', prompt: 'check',
      budgetGuard: {
        checkAndReserve: opts => { seenEnv.push(opts.environment_id); return { release() {} }; },
        summarizeAndRecordEvents: () => null,
      },
    });
    assert.deepEqual(seenEnv, ['ws-1']);

    // Archiving a project MUST unbind its workspaces so resolveForWorkspace returns null.
    runtime.projects.archive(principal, proj.project_id);
    assert.equal(runtime.projects.resolveForWorkspace(principal, 'ws-1', { workspaces }), null);
  });
});
