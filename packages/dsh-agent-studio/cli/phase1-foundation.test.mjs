// Phase 1 Foundation Tests (Q13-Q17): ProjectRegistry + Unified Full-Stack BudgetLedger +
// Zero-fork DSH 0.4 llm/stream synchronous hard breaker + dsh-llm-bridge non-user turn sources + Super Agent guardrails.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, StudioError } from '../store.mjs';
import { backupState, restoreState, verifyBackup } from './state.mjs';
import { ProjectRegistry } from './project-registry.mjs';
import { BudgetLedger, createSessionProjectResolver, effectiveRunCostUsd, installCentralBudgetGuard } from './budget-ledger.mjs';
import { dispatchProjectRpc } from './phase1-rpc.mjs';
import { RunJournal } from './run-journal.mjs';
import { estimateBudgetCostUsd, estimateTokenCostUsd } from './run-usage.mjs';
import { buildUsageAnalytics, checkBudgetCircuitBreaker, saveUsageBudget } from './usage-analytics.mjs';
import { extractLatestUserTurn } from './dsh-llm-bridge-format.mjs';
import { createSuperAgentGuard, getSuperAgentStatus } from './super-agent.mjs';
import { dispatchAgentRpc } from './agent-wait.mjs';

function makeStore(t) {
  const root = mkdtempSync(join(tmpdir(), 'as-phase1-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  t.after(() => store.close());
  return { root, store, principal: store.principal };
}

function makeFakeWorkspaces(list) {
  const byId = new Map(list.map(w => [w.workspace_id, w]));
  const byAnchor = new Map(list.filter(w => w.anchor_path).map(w => [w.anchor_path, w]));
  return {
    get: (_p, id) => {
      const ws = byId.get(id);
      if (!ws) throw new StudioError('workspace-not-found', `workspace ${id} not found`);
      return ws;
    },
    list: () => [...byId.values()],
    byAnchor: (_p, anchor) => byAnchor.get(anchor) ?? null,
  };
}

describe('Phase 1.1: ProjectRegistry, derived worktree inheritance, isolation & N2 backup', () => {
  it('supports CRUD, duplicate guard, derived worktree inheritance, cross-project isolation, and VACUUM INTO backup/restore', t => {
    const { root, store, principal } = makeStore(t);
    const projects = new ProjectRegistry({ store });
    const workspaces = makeFakeWorkspaces([
      { workspace_id: 'ws-app', host_id: 'h1', name: 'app', remote_root: '/srv/app', anchor_path: '/a/app' },
      { workspace_id: 'ws-app-wt', host_id: 'h1', name: 'app-wt', remote_root: '/srv/wt/1', anchor_path: '/a/app-wt', worktree: { parent_repo_root: '/srv/app', branch: 'feat/p1' } },
      { workspace_id: 'ws-app-wt2', host_id: 'h1', name: 'app-wt2', remote_root: '/srv/wt/2', anchor_path: '/a/app-wt2', worktree: { parent_workspace_id: 'ws-app', branch: 'feat/p2' } },
      { workspace_id: 'ws-game', host_id: 'h1', name: 'game', remote_root: '/srv/game', anchor_path: '/a/game' },
      { workspace_id: 'ws-unbound', host_id: 'h1', name: 'scratch', remote_root: '/srv/scratch', anchor_path: '/a/scratch' },
    ]);

    const app = dispatchProjectRpc('project.create', {
      name: 'Mobile App',
      description: 'Core iOS/Android product',
      allowed_host_tags: ['arm64', 'gpu'],
      allowed_playbooks: ['default-general', 'app-release'],
      budget: { daily_usd: 2, hard_daily_usd: 5 },
      workspace_ids: ['ws-app'],
    }, principal, { projects, workspaces, store }).project;
    assert.equal(app.name, 'Mobile App');
    assert.equal(app.budget.enforce_hard_limit, true);
    assert.deepEqual(app.workspace_ids, ['ws-app']);

    assert.throws(
      () => projects.create(principal, { name: 'mobile app' }),
      err => err instanceof StudioError && err.code === 'duplicate-project-name',
    );

    const game = projects.create(principal, { name: 'Game Engine', workspace_ids: ['ws-game'] });

    // Derived worktrees transparently inherit owning Project via parent_repo_root or parent_workspace_id
    assert.equal(projects.resolveForWorkspace(principal, 'ws-app-wt', { workspaces })?.project_id, app.project_id);
    assert.equal(projects.resolveForWorkspace(principal, 'ws-app-wt2', { workspaces })?.project_id, app.project_id);
    assert.equal(projects.resolveForWorkspace(principal, 'ws-unbound', { workspaces }), null);

    // Mechanical cross-project boundary (Q16)
    assert.equal(projects.assertSameProject(principal, { sourceProjectId: app.project_id, targetWorkspaceId: 'ws-app-wt', workspaces }).project_id, app.project_id);
    assert.throws(
      () => projects.assertSameProject(principal, { sourceProjectId: app.project_id, targetWorkspaceId: 'ws-game', workspaces }),
      err => err instanceof StudioError && err.code === 'cross-project-forbidden',
    );
    assert.throws(
      () => projects.assertSameProject(principal, { sourceProjectId: app.project_id, targetWorkspaceId: 'ws-unbound', workspaces }),
      err => err instanceof StudioError && err.code === 'cross-project-forbidden',
    );

    // Populate BudgetLedger row as well, then test N2 VACUUM INTO backup -> verify -> restore
    const ledger = new BudgetLedger({ store, projects, workspaces });
    ledger.recordUsage(principal, { environment_id: 'ws-app-wt', source: 'central_llm', provider: 'deepseek', model: 'deepseek-v4.1-flash', input_tokens: 10000, output_tokens: 5000 });
    const backupDir = join(root, 'snap-p1');
    const restoreDir = join(root, 'restored-state');
    const mf = backupState({ state: root, out: backupDir });
    assert.ok(mf.sha256 || mf.database?.sha256 || mf.format === 1);
    const verified = verifyBackup(backupDir);
    assert.ok(verified);
    restoreState({ from: backupDir, state: restoreDir });
    const restoredStore = new Store(restoreDir);
    t.after(() => restoredStore.close());
    const restoredProjects = new ProjectRegistry({ store: restoredStore });
    assert.equal(restoredProjects.list(principal).length, 2);
    assert.equal(restoredProjects.get(principal, app.project_id).workspace_ids[0], 'ws-app');
    const restoredLedger = new BudgetLedger({ store: restoredStore, projects: restoredProjects, workspaces });
    assert.ok(restoredLedger.getLedgerSpend(principal, { project_id: app.project_id }).today_usd > 0);

    // Unbind & archive
    assert.equal(dispatchProjectRpc('project.unbind_workspace', { workspace_id: 'ws-app' }, principal, { projects }).unbound, true);
    const archived = dispatchProjectRpc('project.archive', { project_id: game.project_id }, principal, { projects }).project;
    assert.equal(archived.state, 'archived');
    assert.equal(projects.list(principal).length, 1);
    assert.equal(projects.list(principal, { include_archived: true }).length, 2);
  });
});

describe('Phase 1.2: Pricing floor, >1000 run window, project caps & concurrency reservations (Q16)', () => {
  it('prices deepseek-flash, reasoning_tokens, and fail-closed unknown models without breaking legacy free/unknown estimation', () => {
    const flashCost = estimateTokenCostUsd({ model: 'deepseek-v4.1-flash', input_tokens: 1_000_000, output_tokens: 1_000_000 });
    assert.ok(flashCost > 0, 'deepseek-flash must not price as $0');

    const withReasoning = estimateTokenCostUsd({ model: 'o3-mini', input_tokens: 100_000, output_tokens: 100_000, reasoning_tokens: 500_000 });
    const withoutReasoning = estimateTokenCostUsd({ model: 'o3-mini', input_tokens: 100_000, output_tokens: 100_000 });
    assert.ok(withReasoning > withoutReasoning, 'reasoning_tokens must be billed');

    // Legacy estimateTokenCostUsd stays 0 for unknown models; fail-closed estimateBudgetCostUsd uses conservative floor
    assert.equal(estimateTokenCostUsd({ model: 'brand-new-frontier-99', input_tokens: 100_000, output_tokens: 50_000 }), 0);
    assert.ok(estimateBudgetCostUsd({ model: 'brand-new-frontier-99', input_tokens: 100_000, output_tokens: 50_000 }) > 0);
    assert.equal(estimateBudgetCostUsd({ model: 'ollama/llama3:8b', input_tokens: 100_000, output_tokens: 50_000 }), 0);

    // effectiveRunCostUsd honors Codex/Agy estimated_cost_usd when reported cost_usd is 0
    assert.equal(effectiveRunCostUsd({ model: 'gpt-5-codex', usage_summary: { cost_usd: 0, estimated_cost_usd: 0.42, total_tokens: 5000 } }), 0.42);
  });

  it('aggregates >1000 monthly RunJournal rows without LIMIT truncation and enforces per-project + concurrency caps', async t => {
    const { store, principal } = makeStore(t);
    const nowMs = Date.parse('2026-12-29T12:00:00.000Z');
    const workspaces = makeFakeWorkspaces([
      { workspace_id: 'ws-a', host_id: 'h1', name: 'proj-a', remote_root: '/srv/a' },
      { workspace_id: 'ws-a-wt', host_id: 'h1', name: 'proj-a-wt', remote_root: '/srv/wt/a1', worktree: { parent_repo_root: '/srv/a', branch: 'feat/1' } },
      { workspace_id: 'ws-b', host_id: 'h1', name: 'proj-b', remote_root: '/srv/b' },
    ]);
    const projects = new ProjectRegistry({ store });
    const projA = projects.create(principal, { name: 'Alpha', workspace_ids: ['ws-a'], budget: { hard_daily_usd: 11.0, enforce_hard_limit: true } });
    const projB = projects.create(principal, { name: 'Beta', workspace_ids: ['ws-b'], budget: { hard_daily_usd: 0.10, enforce_hard_limit: true } });

    const journal = new RunJournal({ store });
    const seedDay = '2026-12-29T08:00:00.000Z';
    const perRunEst = estimateTokenCostUsd({ model: 'gpt-5-codex', input_tokens: 2000, output_tokens: 1000 });
    assert.ok(perRunEst > 0, 'gpt-5-codex per-run estimate must be > 0');
    const expected1050 = Math.round(1050 * perRunEst * 1e6) / 1e6;
    const insertRun = store.db.prepare(`
      INSERT INTO run_history(
        run_id, principal_id, environment_id, session_id, backend, model, state, last_seq,
        read_at, started_at, finished_at, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    const insertEv = store.db.prepare(
      'INSERT INTO run_events(run_id, seq, kind, payload_json, created_at) VALUES(?,?,?,?,?)',
    );
    const usagePayload = JSON.stringify({ input_tokens: 2000, output_tokens: 1000, total_tokens: 3000 });
    store.transaction(() => {
      for (let i = 0; i < 1050; i++) {
        // Codex-style run: no reported cost_usd, only token counts -> estimated_cost_usd across 1,050 rows (> old LIMIT 1000!)
        const rid = `run-seed-${i}`;
        insertRun.run(rid, principal, 'ws-a', 'sess-seed', 'codex', 'gpt-5-codex', 'completed', 1, seedDay, seedDay, seedDay, seedDay, seedDay);
        insertEv.run(rid, 1, 'usage', usagePayload, seedDay);
      }
    });

    const projATarget = Math.round((expected1050 + 0.5) * 1e6) / 1e6;
    projects.update(principal, projA.project_id, { budget: { hard_daily_usd: projATarget, enforce_hard_limit: true } });

    const runLineage = { journal, decorateRuns: runs => runs };
    const ledger = new BudgetLedger({ store, projects, workspaces, runLineage, nowMsFn: () => nowMs });
    const remoteSpend = ledger.getRemoteRunSpend(principal, { project_id: projA.project_id, nowMs });
    assert.equal(remoteSpend.today_usd, expected1050, 'must count all 1,050 rows with estimated_cost_usd (no LIMIT 1000 dropoff)');

    // Add $0.60 central verifier spend into projA via derived worktree -> pushes projA over hard cap
    ledger.recordUsage(principal, { environment_id: 'ws-a-wt', source: 'verifier', model: 'claude-sonnet-4-6', cost_usd: 0.60 });
    const analytics = buildUsageAnalytics(principal, { days: 14 }, { store, workspaces, projects, budgetLedger: ledger, runLineage, nowMsFn: () => nowMs });
    assert.equal(analytics.summary.today_cost_usd, Math.round((expected1050 + 0.60) * 1e6) / 1e6);
    assert.equal(analytics.summary.central_and_verifier_month_usd, 0.6);
    assert.equal(analytics.by_project[0].project_id, projA.project_id);

    // ProjA blocked on derived worktree, ProjB still allowed
    const checkA = checkBudgetCircuitBreaker(principal, { store, runLineage, budgetLedger: ledger, projects, workspaces, environment_id: 'ws-a-wt', nowMsFn: () => nowMs });
    assert.equal(checkA.blocked, true);
    assert.equal(checkA.scope, 'project');
    assert.equal(checkA.project_id, projA.project_id);

    // Concurrency reservation holds on ProjB ($0.10 cap): two $0.05 holds allowed, 3rd blocked until one releases!
    const h1 = ledger.checkAndReserve(principal, { environment_id: 'ws-b', reserve_usd: 0.05 });
    assert.equal(h1.blocked, false);
    const h2 = ledger.checkAndReserve(principal, { environment_id: 'ws-b', reserve_usd: 0.05 });
    assert.equal(h2.blocked, false);
    const h3 = ledger.checkAndReserve(principal, { environment_id: 'ws-b', reserve_usd: 0.05 });
    assert.equal(h3.blocked, true);
    assert.equal(h3.scope, 'project');
    h1.release();
    const h4 = ledger.checkAndReserve(principal, { environment_id: 'ws-b', reserve_usd: 0.05 });
    assert.equal(h4.blocked, false);
    h2.release();
    h4.release();

    // Async agent.dispatch attaches reservation to live run_id so burst dispatches cannot slip past $0.10 cap
    const liveRuns = new Map();
    const coordinator = {
      list: () => [...liveRuns.values()],
      get: (_p, id) => liveRuns.get(id),
      dispatchAgentRun: async (_p, input) => {
        const run = { run_id: `run-live-${liveRuns.size + 1}`, environment_id: input.environment_id, backend: input.backend, state: 'running', started_at: seedDay };
        liveRuns.set(run.run_id, run);
        return run;
      },
    };
    ledger.bindRuntime({ coordinator });
    await dispatchAgentRpc('agent.dispatch', { op_id: 'op-1', environment_id: 'ws-b', session_id: 's1', backend: 'codex', prompt: 'hi 1' }, undefined, principal, { coordinator, store, workspaces, projects, budgetLedger: ledger });
    await dispatchAgentRpc('agent.dispatch', { op_id: 'op-2', environment_id: 'ws-b', session_id: 's2', backend: 'codex', prompt: 'hi 2' }, undefined, principal, { coordinator, store, workspaces, projects, budgetLedger: ledger });
    await assert.rejects(
      () => dispatchAgentRpc('agent.dispatch', { op_id: 'op-3', environment_id: 'ws-b', session_id: 's3', backend: 'codex', prompt: 'hi 3' }, undefined, principal, { coordinator, store, workspaces, projects, budgetLedger: ledger }),
      err => err instanceof StudioError && err.code === 'budget-limit-exceeded',
    );
    // Once run-live-1 completes, its reservation auto-prunes and a 3rd dispatch succeeds!
    liveRuns.get('run-live-1').state = 'completed';
    const third = await dispatchAgentRpc('agent.dispatch', { op_id: 'op-3', environment_id: 'ws-b', session_id: 's3', backend: 'codex', prompt: 'hi 3' }, undefined, principal, { coordinator, store, workspaces, projects, budgetLedger: ledger });
    assert.equal(third.run_id, 'run-live-3');
  });
});

describe('Phase 1.3: Zero-fork DSH llm/stream synchronous hard breaker (Q16)', () => {
  it('skips studio:* providers, meters central/auxiliary streams, and throws LlmError synchronously BEFORE returning iterable on cap breach', async t => {
    const { store, principal } = makeStore(t);
    const workspaces = makeFakeWorkspaces([{ workspace_id: 'ws-1', host_id: 'h1', name: 'w1', remote_root: '/srv/w1', anchor_path: '/a/w1' }]);
    const projects = new ProjectRegistry({ store });
    const proj = projects.create(principal, { name: 'CentralProj', workspace_ids: ['ws-1'], budget: { hard_daily_usd: 0.05, enforce_hard_limit: true } });
    saveUsageBudget(principal, { hard_daily_usd: 1.0, enforce_hard_limit: true }, { store });

    const ledger = new BudgetLedger({ store, projects, workspaces });
    let handler = null;
    const scope = { on: (ev, fn) => { if (ev === 'llm/stream') handler = fn; return () => { handler = null; }; } };
    class FakeLlmError extends Error {
      constructor(message, code) { super(message); this.code = code; this.name = 'LlmError'; }
    }
    const fakeCtx = {
      sessions: new Map([['sess-proj', { header: { cwd: '/a/w1/sub' } }]]),
      workingDirectory: { get: s => s.header.cwd },
    };
    const fakeRouter = { locate: cwd => (cwd.startsWith('/a/w1') ? { anchor: '/a/w1' } : null) };
    const guard = installCentralBudgetGuard(scope, {
      ledger, principal, store, LlmErrorCtor: FakeLlmError,
      resolveProjectId: createSessionProjectResolver({ ctx: fakeCtx, router: fakeRouter, workspaces, projects, principal }),
    });
    t.after(() => guard.dispose());

    // 1. studio:* provider bypasses central llm/stream metering (no double count)
    let nextCalls = 0;
    const remoteRes = handler({ provider: 'studio:claude-code', model: 'sonnet', sessionId: 'sess-proj' }, () => { nextCalls += 1; return 'remote-stream'; });
    assert.equal(remoteRes, 'remote-stream');
    assert.equal(nextCalls, 1);

    // 2. Central LLM stream consumes usage chunks and records settled cost into BudgetLedger under proj
    const stream = handler({ provider: 'deepseek', model: 'deepseek-v4.1-flash', sessionId: 'sess-proj' }, () => (async function* () {
      yield { type: 'text-delta', text: 'hello' };
      yield { type: 'usage', usage: { inputTokens: 100_000, outputTokens: 200_000, cost_usd: 0.06 } };
    })());
    const chunks = [];
    for await (const c of stream) chunks.push(c);
    assert.equal(chunks.length, 2);
    assert.equal(ledger.getLedgerSpend(principal, { project_id: proj.project_id }).today_usd, 0.06);

    // 3. Next call in same project MUST throw FakeLlmError('BUDGET_EXCEEDED') SYNCHRONOUSLY before calling next() or returning an iterable!
    let nextCalledWhenBlocked = false;
    assert.throws(
      () => handler({ provider: 'deepseek', model: 'deepseek-v4.1-flash', sessionId: 'sess-proj' }, () => { nextCalledWhenBlocked = true; return (async function* () {})(); }),
      err => err instanceof FakeLlmError && err.code === 'BUDGET_EXCEEDED',
    );
    assert.equal(nextCalledWhenBlocked, false);

    // 4. Auxiliary call without sessionId (global scope $1.00) still succeeds and records as auxiliary_triage
    const auxStream = handler({ provider: 'deepseek', model: 'deepseek-v4.1-flash' }, () => (async function* () {
      yield { type: 'usage', usage: { inputTokens: 1000, outputTokens: 500 } };
    })());
    for await (const _c of auxStream) { /* consume */ }
    assert.ok(ledger.getLedgerSpend(principal).by_source.auxiliary_triage?.count === 1);
  });
});

describe('Phase 1.4: dsh-llm-bridge non-user sources (Q14) & Super Agent governance tightening (Q16)', () => {
  it('accepts schedule and agent-message turns with provenance framing while skipping synthetic injections', () => {
    const sched = extractLatestUserTurn([
      { role: 'user', source: { kind: 'schedule' }, content: 'Check failed CI runs' },
      { role: 'user', source: { kind: 'context-injection' }, content: 'Injected telemetry' },
    ]);
    assert.equal(sched.turnSource?.kind, 'schedule');
    assert.match(sched.prompt, /^\[Scheduled Instruction\]\nCheck failed CI runs$/);

    const relay = extractLatestUserTurn([
      { role: 'user', source: { kind: 'agent-message', senderSessionId: 'sess-main-1' }, content: 'Run unit tests' },
      { role: 'user', source: { kind: 'retry' }, content: 'auto retry marker' },
    ]);
    assert.equal(relay.turnSource?.kind, 'agent-message');
    assert.match(relay.prompt, /^\[Relayed Session Message from sess-main-1\]\nRun unit tests$/);
  });

  it('blocks expanded governance RPCs and bypass_budget in Super Agent and includes central ledger spend in fleet hard cap', t => {
    const { store, principal } = makeStore(t);
    const ledger = new BudgetLedger({ store });
    const guard = createSuperAgentGuard({
      ctx: {}, store, principal, budgetLedger: ledger,
      limits: { maxConcurrentRuns: 4, softCostUsd: 1, hardCostUsd: 2 },
    });
    const superExec = { agent: { agentPreset: 'super-agent' } };

    for (const method of [
      'workspace.scripts.run', 'workspace.scripts.save', 'workspace.scripts.remove',
      'workspace.autocheck.set', 'workspace.worktree.settle', 'pr.create', 'pr.merge',
      'usage.budget.set', 'project.archive', 'notify.channel.create', 'notify.push.subscribe',
      'autopilot.create', 'autopilot.update', 'autopilot.remove', 'autopilot.pause', 'autopilot.resume',
    ]) {
      assert.throws(
        () => guard(superExec, { method, args: {} }),
        err => err instanceof StudioError && err.code === 'super-agent-governance-forbidden',
        `${method} must be blocked for super-agent`,
      );
    }

    assert.throws(
      () => guard(superExec, { method: 'agent.dispatch', args: { bypass_budget: true } }),
      err => err instanceof StudioError && err.code === 'super-agent-governance-forbidden',
    );

    // Central LLM + Verifier ledger spend trips Super Agent fleet hardCostUsd cap
    ledger.recordUsage(principal, { source: 'central_llm', model: 'claude-opus-4-6', cost_usd: 2.1 });
    const status = getSuperAgentStatus({ registered: true, budgetLedger: ledger, principal, limits: { maxConcurrentRuns: 4, softCostUsd: 1, hardCostUsd: 2 } });
    assert.equal(status.hard_budget_reached, true);
    assert.throws(
      () => guard(superExec, { method: 'agent.dispatch', args: { op_id: 'op-x' } }),
      err => err instanceof StudioError && err.code === 'super-agent-budget-exceeded',
    );
  });
});
