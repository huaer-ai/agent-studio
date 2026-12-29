// Phase 2 Thin DSH 0.4 Layer 1 Adapter Seam tests (Q14, Q16, Q17):
// - dsh-auxiliary-model studio-triage slot (toolless, no studio:*, no primary fallback, metered in BudgetLedger)
// - Controlled studio_session_followup (agent.followup() never steer, Project boundary, triage write-block)
// - install-profile auxiliary-model-studio-triage overlay row & Super Agent tool allowlist/governance checks
// - N2 VACUUM INTO backup/restore with Layer 1 SQLite tables populated
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, StudioError } from '../store.mjs';
import { backupState, restoreState, verifyBackup } from './state.mjs';
import { createThreeLayerRuntime, dispatchThreeLayerRpc } from './three-layer-runtime.mjs';
import { createStudioTriageBridge, deliverSessionFollowup } from './assistant-dsh-bridge.mjs';
import { ORCHESTRATOR_TOOL_NAMES } from './orchestrator-tools.mjs';
import { buildSuperAgentAllowlist, createSuperAgentGuard } from './super-agent.mjs';
import { saveUsageBudget } from './usage-analytics.mjs';

function makeStore(t) {
  const root = mkdtempSync(join(tmpdir(), 'as-phase2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  t.after(() => store.close());
  return { root, store, principal: store.principal };
}

describe('Phase 2.3: DSH 0.4 auxiliary-model studio-triage bridge (Q14/Q16)', () => {
  it('binds studio-triage slot with tools:[], rejects studio:* & primary fallback, and meters via BudgetLedger', async t => {
    const { store, principal } = makeStore(t);
    const workspaces = { list: () => [], get: () => null, byAnchor: () => null };
    const runtime = createThreeLayerRuntime({ store, workspaces });
    t.after(() => runtime.dispose());

    let resolvedRoute = { provider: 'deepseek-official', model: 'deepseek-flash' };
    let resolveCalledWithPrimary = 'unset';
    const capturedStreamOpts = [];
    const handlers = new Map();
    const fakeLlmScope = {
      inject: () => {},
      on: (ev, fn) => { handlers.set(ev, fn); return () => handlers.delete(ev); },
      llm: {
        stream(opts) {
          capturedStreamOpts.push(opts);
          const mw = handlers.get('llm/stream');
          const base = () => (async function* () {
            yield { type: 'text-delta', text: '{"priority":"action","summary":"Build failed","suggested_action":"Check logs","requires_human":false}' };
            yield { type: 'usage', usage: { inputTokens: 2000, outputTokens: 200, cost_usd: 0.015 } };
          })();
          return mw ? mw(opts, base) : base();
        },
      },
    };
    const llmHooks = runtime.mountLlmScope(fakeLlmScope, { router: { locate: () => null } });
    t.after(() => llmHooks.dispose());

    const bridge = createStudioTriageBridge(fakeLlmScope, {
      loadAuxiliaryModel: async () => ({
        AuxiliaryModel: {
          bindSlot(_ctx, task, page) {
            assert.equal(task.id, 'studio-triage');
            assert.equal(page, 'builtin');
            return {
              async resolve(primary) {
                resolveCalledWithPrimary = primary;
                return { route: resolvedRoute };
              },
            };
          },
        },
      }),
    });
    t.after(() => bridge.dispose());
    await new Promise(r => setTimeout(r, 10));
    assert.equal(bridge.isBound(), true);
    runtime.assistantTriage.setTriageRunner(bridge.runTriage);

    // 1. Valid lightweight auxiliary model -> toolless stream + BudgetLedger metering under auxiliary_triage
    const ingested = await dispatchThreeLayerRpc('triage.ingest', {
      source_kind: 'ci_event', title: 'CI red', payload: 'unit test failed',
    }, undefined, principal, { ...runtime, store, workspaces });
    assert.equal(resolveCalledWithPrimary, undefined, 'must never pass primary fallback to studio-triage');
    assert.equal(capturedStreamOpts[0].tools, undefined, 'studio-triage stream MUST omit tools (zero tools, no empty tools:[] wire array)');
    assert.equal(ingested.item.triage_model, 'deepseek-official/deepseek-flash');
    assert.equal(runtime.budgetLedger.getLedgerSpend(principal).by_source.auxiliary_triage?.cost_usd, 0.015);

    // 2. Rejects studio:* provider fail-closed (never boots remote coding CLI for triage)
    resolvedRoute = { provider: 'studio:claude-code', model: 'claude-sonnet-4-6' };
    await assert.rejects(
      () => bridge.runTriage({ systemPrompt: 's', userPrompt: 'u' }),
      err => err instanceof StudioError && err.code === 'triage-invalid-provider',
    );

    // 3. Hard global budget cap blocks auxiliary triage synchronously via llm/stream breaker
    resolvedRoute = { provider: 'deepseek-official', model: 'deepseek-flash' };
    saveUsageBudget(principal, { hard_daily_usd: 0.01, enforce_hard_limit: true }, { store });
    await assert.rejects(
      () => bridge.runTriage({ systemPrompt: 's', userPrompt: 'u' }),
      err => err?.code === 'BUDGET_EXCEEDED' || err?.code === 'budget-limit-exceeded',
    );
  });
});

describe('Phase 2.4: Controlled cross-session followup (agent.followup, Project ACL, non-triage)', () => {
  it('queues via agent.followup() within same Project, never steer(), and blocks cross-project/triage/self/archived', async t => {
    const { store, principal } = makeStore(t);
    const workspaces = {
      list: () => [
        { workspace_id: 'ws-a1', host_id: 'h1', name: 'a1', remote_root: '/srv/a1', anchor_path: '/a/a1' },
        { workspace_id: 'ws-a2', host_id: 'h1', name: 'a2', remote_root: '/srv/a2', anchor_path: '/a/a2' },
        { workspace_id: 'ws-b1', host_id: 'h1', name: 'b1', remote_root: '/srv/b1', anchor_path: '/a/b1' },
      ],
      get: (_p, id) => workspaces.list().find(w => w.workspace_id === id),
      byAnchor: (_p, a) => workspaces.list().find(w => w.anchor_path === a) ?? null,
    };
    const runtime = createThreeLayerRuntime({ store, workspaces });
    t.after(() => runtime.dispose());

    runtime.projects.create(principal, { name: 'ProjA', workspace_ids: ['ws-a1', 'ws-a2'] });
    runtime.projects.create(principal, { name: 'ProjB', workspace_ids: ['ws-b1'] });

    const followups = [];
    const steers = [];
    const fakeAgent = {
      followup: msg => followups.push(msg),
      steer: msg => steers.push(msg),
    };
    const ctx = {
      sessions: new Map([
        ['sess-a1', { header: { cwd: '/a/a1' } }],
        ['sess-a2', { header: { cwd: '/a/a2' } }],
        ['sess-b1', { header: { cwd: '/a/b1' } }],
        ['sess-arch', { header: { cwd: '/a/a2' } }],
      ]),
      workingDirectory: { get: s => s.header.cwd },
      workspaceRegistry: { archivedSessionIds: ['sess-arch'] },
      sessionController: { resolveAgent: async () => ({ agent: fakeAgent }) },
    };
    const router = { locate: cwd => ({ anchor: cwd }) };
    const loadLlmMod = async () => ({ createUserMessage: opts => ({ id: 'msg-1', role: 'user', ...opts }) });

    // 1. Same Project -> succeeds via followup(), NEVER steer()
    const ok = await deliverSessionFollowup({
      ctx, router, workspaces, projects: runtime.projects, store, principal,
      callerSessionId: 'sess-a1', targetSessionId: 'sess-a2', message: 'Please run npm test', loadLlmMod,
    });
    assert.equal(ok.queued, true);
    assert.equal(ok.mode, 'followup');
    assert.equal(followups.length, 1);
    assert.equal(steers.length, 0, 'must NEVER call agent.steer()');
    assert.equal(followups[0].source?.kind, 'agent-message');
    assert.equal(followups[0].source?.senderSessionId, 'sess-a1');

    // 2. Cross-Project -> mechanically blocked
    await assert.rejects(
      () => deliverSessionFollowup({
        ctx, router, workspaces, projects: runtime.projects, store, principal,
        callerSessionId: 'sess-a1', targetSessionId: 'sess-b1', message: 'cross project attempt', loadLlmMod,
      }),
      err => err instanceof StudioError && err.code === 'cross-project-forbidden',
    );

    // 3. Read-only triage -> mechanically blocked
    await assert.rejects(
      () => deliverSessionFollowup({
        ctx, router, workspaces, projects: runtime.projects, store, principal,
        callerSessionId: 'sess-a1', targetSessionId: 'sess-a2', message: 'from triage', triageMode: true, loadLlmMod,
      }),
      err => err instanceof StudioError && err.code === 'triage-session-relay-forbidden',
    );

    // 4. Self-send & archived -> blocked
    await assert.rejects(
      () => deliverSessionFollowup({ ctx, router, workspaces, projects: runtime.projects, store, principal, callerSessionId: 'sess-a1', targetSessionId: 'sess-a1', message: 'self', loadLlmMod }),
      err => err instanceof StudioError && err.code === 'session-followup-self',
    );
    await assert.rejects(
      () => deliverSessionFollowup({ ctx, router, workspaces, projects: runtime.projects, store, principal, callerSessionId: 'sess-a1', targetSessionId: 'sess-arch', message: 'archived', loadLlmMod }),
      err => err instanceof StudioError && err.code === 'session-archived',
    );
  });
});

describe('Phase 2.5: Super Agent allowlist/guards + N2 backup with Layer 1 tables', () => {
  it('exposes safe Layer 1 tools while blocking checkpoint.resume & memory.remove, and preserves tables across VACUUM INTO backup', async t => {
    const { root, store, principal } = makeStore(t);
    const allow = new Set(buildSuperAgentAllowlist(ORCHESTRATOR_TOOL_NAMES));
    for (const tool of [
      'studio_project_list', 'studio_budget_status',
      'studio_memory_list', 'studio_memory_put', 'studio_memory_archive',
      'studio_triage_list', 'studio_triage_digest', 'studio_triage_resolve',
      'studio_checkpoint_park', 'studio_checkpoint_list',
    ]) {
      assert.ok(allow.has(tool), `Super Agent allowlist must include ${tool}`);
    }
    assert.equal(allow.has('studio_session_followup'), false, 'Super Agent must NOT have studio_session_followup (I3 central-host escape)');

    const guard = createSuperAgentGuard({ ctx: {}, store, principal });
    const superExec = { agent: { agentPreset: 'super-agent' } };
    for (const forbidden of ['checkpoint.resume', 'memory.remove', 'session.followup']) {
      assert.throws(
        () => guard(superExec, { method: forbidden, args: {} }),
        err => err instanceof StudioError && err.code === 'super-agent-governance-forbidden',
      );
    }

    // Populate all 3 Layer 1 tables and verify N2 VACUUM INTO backup -> verify -> restore
    const runtime = createThreeLayerRuntime({ store, workspaces: { list: () => [] } });
    t.after(() => runtime.dispose());
    runtime.assistantMemory.put(principal, { key: 'tz', value: 'Asia/Shanghai' });
    await runtime.assistantTriage.ingestEvent(principal, { source_kind: 'manual', title: 'Check PR', payload: 'pending review' });
    runtime.assistantTriage.parkCheckpoint(principal, { title: 'Overnight QA', summary: 'Wait for human sign-off' });

    const snap = join(root, 'snap-l1');
    const restoredDir = join(root, 'restored-l1');
    backupState({ state: root, out: snap });
    verifyBackup(snap);
    restoreState({ from: snap, state: restoredDir });
    const restoredStore = new Store(restoredDir);
    t.after(() => restoredStore.close());
    const restoredRt = createThreeLayerRuntime({ store: restoredStore, workspaces: { list: () => [] } });
    t.after(() => restoredRt.dispose());
    assert.equal(restoredRt.assistantMemory.list(principal).length, 1);
    assert.equal(restoredRt.assistantTriage.listTriage(principal).length, 1);
    assert.equal(restoredRt.assistantTriage.listCheckpoints(principal).length, 1);
  });
});
