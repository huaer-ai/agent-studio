// Wave 1 Hardening & Stop-Bleeding Regression Suite:
// - Real @deepseek-ai/dsh-llm LlmRuntime.prepareCall contract + Cordis async ctx.plugin slot binding + triage.status
// - Non-destructive install-profile cordis.patch.yml merge (preserves user DSH settings)
// - Global #162 & governance enforcement across standard preset + via='mcp' privilege separation
// - Checkpoint <-> Workflow delegation (zero deadlock) + standalone onResume + workflow stale-run & headroom fixes
// - BudgetLedger remote sync LlmError + snapshot usage + Project.allowed_host_tags + usage.analytics sliding window
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, Store, StudioError } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { createStudioTriageBridge } from './assistant-dsh-bridge.mjs';
import { BudgetLedger, installCentralBudgetGuard, isStudioRemoteProvider } from './budget-ledger.mjs';
import { installProfile } from './install-profile.mjs';
import { createWorkflowEnginePorts } from './phase3-workflow-rpc.mjs';
import { createSuperAgentGuard } from './super-agent.mjs';
import { createThreeLayerRuntime, dispatchThreeLayerRpc } from './three-layer-runtime.mjs';
import { buildUsageAnalytics, saveUsageBudget } from './usage-analytics.mjs';
import { dispatchAgentRpc } from './agent-wait.mjs';
import { createRpcDispatcher } from './rpc-dispatch.mjs';
import { normalizeModelMetadata } from './dsh-llm-bridge-format.mjs';
import { runReadOnlyVerifier } from '../../agent-studio-extensions/index.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-w1-'));
  const store = new Store(join(dir, 'bindings.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store, principal: store.principal };
}

describe('Wave 1.1: Real DSH 0.4 LlmRuntime.prepareCall + Cordis async slot + triage.status', () => {
  it('passes real @deepseek-ai/dsh-llm prepareCall callConfigEquals and handles real Cordis async ctx.plugin binding', async t => {
    const dshModRoot = join(REPO_ROOT, '.deps/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai');
    const dshLlmPath = join(dshModRoot, 'dsh-llm/lib/index.js');
    const cordisPath = join(dshModRoot, 'cordis/lib/index.js');
    assert.ok(existsSync(dshLlmPath), 'pinned @deepseek-ai/dsh-llm SDK must exist in .deps');
    const { LlmRuntime } = await import(pathToFileURL(dshLlmPath).href);
    const { Context } = await import(pathToFileURL(cordisPath).href);

    const ctx = new Context();
    const fork = ctx.plugin(LlmRuntime);
    t.after(() => fork.dispose());
    await fork.await();
    const runtime = ctx.get('llm');
    assert.ok(runtime && typeof runtime.prepareCall === 'function', 'real LlmRuntime mounted on Cordis Context');
    const modelInfo = normalizeModelMetadata('deepseek-official', { id: 'deepseek-flash', name: 'DeepSeek Flash' });
    runtime.registerAdapter(['deepseek-official'], {
      providerInfo: () => ({ id: 'deepseek-official', name: 'DeepSeek' }),
      providerRetryPolicy: () => undefined,
      imageRequestPricing: () => undefined,
      imageRequestTarget: () => undefined,
      listModels: async () => [modelInfo],
      resolveModel: async () => modelInfo,
      prepareCall: async () => ({
        model: modelInfo,
        stream: async function* (opts) {
          assert.equal(opts.provider, 'deepseek-official');
          assert.equal(opts.model, 'deepseek-flash');
          assert.equal(opts.maxTokens, 1024);
          assert.equal(opts.tools, undefined, 'must omit tools (zero tools, no tools:[] sent on wire)');
          yield { type: 'block-start', index: 0, blockType: 'text' };
          yield { type: 'text-delta', index: 0, text: '{"priority":"action","summary":"CI lint failed","suggested_action":"Inspect job","requires_human":false}' };
          yield { type: 'block-end', index: 0 };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      }),
    });

    const bridge = createStudioTriageBridge(ctx, {
      loadAuxiliaryModel: async () => ({
        AuxiliaryModel: {
          bindSlot: () => ({
            resolve: async () => ({
              route: { provider: 'deepseek-official', model: 'deepseek-flash' },
              configure: cfg => cfg,
            }),
          }),
        },
      }),
    });

    // Even before awaiting bridge.ready(), runTriage & getStatus wait for real Cordis deferred ctx.plugin() binding.
    const status = await bridge.getStatus();
    assert.equal(status.bound, true);
    assert.equal(status.configured, true);
    assert.equal(status.degraded_to_regex, false);
    assert.equal(status.route, 'deepseek-official/deepseek-flash');

    const res = await bridge.runTriage({ systemPrompt: 'classify', userPrompt: 'lint failed' });
    assert.equal(res.priority, 'action');
    assert.equal(res.summary, 'CI lint failed');
    assert.equal(res.model, 'deepseek-official/deepseek-flash');
    bridge.dispose();
  });

  it('rejects both studio:* and studio-harness providers in studio-triage', async () => {
    assert.equal(isStudioRemoteProvider('studio:codex'), true);
    assert.equal(isStudioRemoteProvider('studio:harness'), true);
    assert.equal(isStudioRemoteProvider('studio-harness'), true);
    assert.equal(isStudioRemoteProvider('deepseek-official'), false);

    const scope = {
      inject: () => {},
      get: k => (k === 'llm' ? { stream: () => {} } : undefined),
    };
    const bridge = createStudioTriageBridge(scope, {
      loadAuxiliaryModel: async () => ({
        AuxiliaryModel: {
          bindSlot: () => ({ resolve: async () => ({ route: { provider: 'studio-harness', model: 'grok::default' } }) }),
        },
      }),
    });
    await assert.rejects(
      () => bridge.runTriage({ systemPrompt: 's', userPrompt: 'u' }),
      err => err instanceof StudioError && err.code === 'triage-invalid-provider',
    );
    const st = await bridge.getStatus();
    assert.equal(st.configured, false);
    assert.equal(st.error_code, 'triage-invalid-provider');
    bridge.dispose();
  });
});

describe('Wave 1.2: install-profile non-destructive cordis.patch.yml merge', () => {
  it('preserves user DSH settings (llm-pi-ai, auxiliary-model, locale) written as YAML across upgrades', t => {
    const base = mkdtempSync(join(tmpdir(), 'studio-prof-merge-'));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const home = join(base, 'home');
    const repo = join(base, 'repo');
    const put = (p, v) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(v)); };
    const sdk = join(repo, 'sdk');
    put(join(repo, 'scripts/ci/deps.lock.json'), { sdk: { version: '1.2.3' } });
    const src = join(repo, 'packages/dsh-agent-studio');
    put(join(src, 'package.json'), { name: 'agent-studio-dsh' });
    writeFileSync(join(src, 'plugin.mjs'), '');
    mkdirSync(join(src, 'cli'), { recursive: true });
    writeFileSync(join(src, 'cli/agent-studio.mjs'), '#!/usr/bin/env node\n', { mode: 0o755 });
    put(join(repo, 'scripts/ci/locks/sdk/package-lock.json'), { packages: {} });
    put(join(repo, 'scripts/ci/locks/ssh/package-lock.json'), { packages: {} });
    put(join(repo, '.deps/ssh/node_modules/@deepseek-ai/dsh-sandbox-ssh/package.json'), { name: '@deepseek-ai/dsh-sandbox-ssh', version: '1.2.3' });
    put(join(sdk, 'package.json'), { name: '@deepseek-ai/dsh', version: '1.2.3' });
    mkdirSync(join(sdk, 'lib'), { recursive: true });
    writeFileSync(join(sdk, 'lib/bin.js'), '');
    for (const dep of ['dsh-base', 'dsh-web-app', 'dsh-api-workspace-files', 'dsh-auxiliary-model']) {
      put(join(sdk, 'node_modules/@deepseek-ai', dep, 'package.json'), { name: `@deepseek-ai/${dep}`, version: '1.2.3' });
    }
    mkdirSync(join(sdk, 'node_modules/@deepseek-ai/dsh-auxiliary-model/lib'), { recursive: true });
    writeFileSync(join(sdk, 'node_modules/@deepseek-ai/dsh-auxiliary-model/lib/slot.js'), '');
    for (const dep of ['ws', 'yaml']) mkdirSync(join(sdk, 'node_modules', dep), { recursive: true });

    const { dir } = installProfile({ repo, home, sdk });
    const patchPath = join(dir, 'cordis.patch.yml');
    // Simulate DSH Web UI writing YAML overrides into cordis.patch.yml.
    writeFileSync(patchPath, [
      '- id: connection',
      '  inject:',
      '    - webStartup',
      '    - webServer',
      '- insert:',
      '    - id: agent-studio',
      '      name: ./studio/plugin.mjs',
      '      config: {}',
      '    - id: auxiliary-model-studio-triage',
      '      name: "@deepseek-ai/dsh-auxiliary-model/slot"',
      '      config:',
      '        model: openai/gpt-4o-mini',
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      openai:',
      '        apiKey: ref:OPENAI',
      '- id: locale',
      '  config:',
      '    language: zh-CN',
      '',
    ].join('\n'));

    installProfile({ repo, home, sdk });
    const merged = JSON.parse(readFileSync(patchPath, 'utf8'));
    const insertIdx = merged.findIndex(r => Array.isArray(r.insert));
    const llmIdx = merged.findIndex(r => r.id === 'llm-pi-ai');
    const localeIdx = merged.findIndex(r => r.id === 'locale');
    assert.ok(insertIdx >= 0, 'insert block retained');
    assert.ok(llmIdx > insertIdx, 'user llm-pi-ai override preserved AFTER insert block');
    assert.ok(localeIdx > insertIdx, 'user locale override preserved AFTER insert block');
    assert.equal(merged[llmIdx].config.providers.openai.apiKey, 'ref:OPENAI');
    assert.equal(merged[localeIdx].config.language, 'zh-CN');
    const triageIns = merged[insertIdx].insert.find(x => x.id === 'auxiliary-model-studio-triage');
    assert.deepEqual(triageIns?.config, { model: 'openai/gpt-4o-mini' });
  });
});

describe('Wave 1.3: #162 global preset guard, via=mcp isolation, Checkpoint<->Workflow & stale run', () => {
  it('blocks #162 self-approval & governance in standard preset and blocks via=mcp owner mutations', async t => {
    const { store, principal } = makeStore(t);
    const guard = createSuperAgentGuard({ ctx: {}, store, principal });
    const stdExec = { agent: { session: { preset: 'standard' } } };
    for (const m of ['profile.apply', 'host.register', 'credential.set', 'workflow.resume', 'checkpoint.resume', 'memory.remove']) {
      assert.throws(() => guard(stdExec, { method: m }), err => err?.code === 'super-agent-governance-forbidden');
    }
    assert.throws(
      () => guard(stdExec, { method: 'agent.control', args: { command: 'approve', decision: 'allow' } }),
      err => err?.code === 'super-agent-approval-forbidden',
    );
    assert.throws(
      () => guard(stdExec, { method: 'agent.dispatch', args: { bypass_budget: true } }),
      err => err?.code === 'super-agent-governance-forbidden',
    );

    const runtime = createThreeLayerRuntime({ store, workspaces: { list: () => [] } });
    t.after(() => runtime.dispose());
    const saved = runtime.assistantMemory.put(principal, { key: 'tone', value: 'concise' });
    await assert.rejects(
      () => dispatchThreeLayerRpc('memory.remove', { memory_id: saved.memory_id }, undefined, principal, { ...runtime, store, via: 'mcp' }),
      err => err?.code === 'owner-only-governance',
    );
    const cp = runtime.assistantTriage.parkCheckpoint(principal, { title: 'Gate', summary: 'Check' });
    await assert.rejects(
      () => dispatchThreeLayerRpc('checkpoint.resume', { checkpoint_id: cp.checkpoint_id }, undefined, principal, { ...runtime, store, via: 'mcp' }),
      err => err?.code === 'owner-only-governance',
    );
    await assert.rejects(
      () => dispatchThreeLayerRpc('playbook.register', { spec: {} }, undefined, principal, { ...runtime, store, via: 'mcp' }),
      err => err?.code === 'owner-only-governance',
    );
  });

  it('delegates workflow-owned checkpoint.resume & checkpoint.cancel without bricking WorkflowEngine, and runs standalone onResume', async t => {
    const { store, principal } = makeStore(t);
    const workspaces = {
      get: (_p, id) => ({ workspace_id: id, host_id: 'h1', anchor_path: '/a', state: EnvironmentState.ready }),
      list: () => [],
    };
    const git = { for: () => ({ status: async () => ({ branch: { head: 'main', oid: 'a'.repeat(40) } }) }) };
    const runtime = createThreeLayerRuntime({ store, workspaces, git });
    t.after(() => runtime.dispose());

    runtime.playbooks.register(principal, {
      playbook_id: 'gate-only',
      name: 'Gate Only',
      roles: {},
      stages: [{ id: 'gate1', name: 'Approve', kind: 'human_gate', prompt_template: 'Check {{goal}}' }],
    });
    const { workflow } = await runtime.workflowEngine.startWorkflow(principal, { playbook_id: 'gate-only', environment_id: 'ws-1', goal: 'Ship' });
    await runtime.workflowEngine.waitForSettled(workflow.workflow_run_id);
    const sleeping = runtime.workflowEngine.getRun(principal, workflow.workflow_run_id);
    assert.equal(sleeping.status, 'sleeping_awaiting_human');
    assert.ok(sleeping.checkpoint_id);

    // Resuming via checkpoint.resume delegates to workflowEngine -> workflow completes cleanly (zero deadlock!).
    const resumed = await dispatchThreeLayerRpc('checkpoint.resume', { checkpoint_id: sleeping.checkpoint_id }, undefined, principal, { ...runtime, store, workspaces, git });
    assert.equal(resumed.delegated_to_workflow, true);
    await runtime.workflowEngine.waitForSettled(workflow.workflow_run_id);
    assert.equal(runtime.workflowEngine.getRun(principal, workflow.workflow_run_id).status, 'completed');
    assert.equal(runtime.assistantTriage.getCheckpoint(principal, sleeping.checkpoint_id).state, 'resumed');

    // Cancelling via checkpoint.cancel delegates to workflowEngine -> both cancelled atomically.
    const { workflow: wf2 } = await runtime.workflowEngine.startWorkflow(principal, { playbook_id: 'gate-only', environment_id: 'ws-1', goal: 'Cancel me' });
    await runtime.workflowEngine.waitForSettled(wf2.workflow_run_id);
    const sleep2 = runtime.workflowEngine.getRun(principal, wf2.workflow_run_id);
    const cancelled = await dispatchThreeLayerRpc('checkpoint.cancel', { checkpoint_id: sleep2.checkpoint_id }, undefined, principal, { ...runtime, store, workspaces, git });
    assert.equal(cancelled.delegated_to_workflow, true);
    assert.equal(runtime.workflowEngine.getRun(principal, wf2.workflow_run_id).status, 'cancelled');
    assert.equal(runtime.assistantTriage.getCheckpoint(principal, sleep2.checkpoint_id).state, 'cancelled');

    // Standalone checkpoint executes real onResume dispatch when environment_id + resume_prompt present.
    const dispatched = [];
    const fakeCoord = {
      dispatchAgentRun: async (_p, req) => { dispatched.push(req); return { run_id: 'run-cp-1', state: RunState.running }; },
    };
    const standalone = runtime.assistantTriage.parkCheckpoint(principal, {
      environment_id: 'ws-1', expected_head_sha: 'a'.repeat(40), title: 'Morning task', summary: 'Continue build', resume_prompt: 'Run tests now',
    });
    const stRes = await dispatchThreeLayerRpc('checkpoint.resume', { checkpoint_id: standalone.checkpoint_id }, undefined, principal, {
      ...runtime, store, workspaces, git, coordinator: fakeCoord,
    });
    assert.equal(stRes.outcome?.mode, 'agent_dispatch');
    assert.equal(stRes.outcome?.run_id, 'run-cp-1');
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].prompt, 'Run tests now');
  });

  it('returns missing=true immediately when inspectRun sees a dead daemon run still marked running in journal', async t => {
    const { store, principal } = makeStore(t);
    let reconciled = false;
    const ports = createWorkflowEnginePorts({
      store,
      coordinator: { list: () => [], get: () => { throw new StudioError('run-not-found'); } },
      workspaces: { get: () => ({ workspace_id: 'ws-1', host_id: 'h-online' }) },
      daemons: { reconciledHosts: new Set(['h-online']), getClient: () => ({ closed: false }) },
      runLineage: {
        journal: {
          getRun: () => ({ run_id: 'dead-run-1', environment_id: 'ws-1', host_id: 'h-online', state: RunState.running }),
          reconcileStaleRunning: () => { reconciled = true; },
        },
      },
    });
    const res = await ports.inspectRun(principal, 'dead-run-1');
    assert.deepEqual(res, { missing: true });
    assert.equal(reconciled, true);
  });

  it('does not self-deadlock WorkflowEngine agent stage on small headroom ($0.06 cap with $0.05 reserve)', async t => {
    const { store, principal } = makeStore(t);
    saveUsageBudget(principal, { hard_daily_usd: 0.06, enforce_hard_limit: true }, { store });
    const runtime = createThreeLayerRuntime({ store, workspaces: { list: () => [] } });
    t.after(() => runtime.dispose());
    let ran = false;
    const { WorkflowEngine } = await import('../../agent-studio-extensions/index.mjs');
    const engine = new WorkflowEngine({
      store,
      playbooks: runtime.playbooks,
      budgetGuard: runtime.centralBudgetPort,
      dispatchAgent: async () => { ran = true; return { run_id: 'r-small-cap' }; },
      waitForRun: async () => ({ ok: true, summary: 'done', costUsd: 0.01 }),
    });
    t.after(() => engine.dispose());
    runtime.playbooks.register(principal, {
      playbook_id: 'tiny-budget',
      name: 'Tiny',
      roles: { builder: { backend: 'codex' } },
      stages: [{ id: 's1', name: 'Build', kind: 'agent', role: 'builder', prompt_template: '{{goal}}' }],
    });
    const { workflow } = await engine.startWorkflow(principal, { playbook_id: 'tiny-budget', environment_id: 'ws-1', goal: 'Test' });
    await engine.waitForSettled(workflow.workflow_run_id);
    assert.equal(ran, true);
    assert.equal(engine.getRun(principal, workflow.workflow_run_id).status, 'completed');
  });
});

describe('Wave 1.4: BudgetLedger remote LlmError, usage snapshot, allowed_host_tags & usage.analytics', () => {
  it('throws LlmError synchronously for studio:* remote turns, overwrites usage chunks, and fixes 7d sliding window + project_id', async t => {
    const { store, principal } = makeStore(t);
    const fixedNow = Date.parse('2026-12-20T12:00:00.000Z');
    const wsList = [
      { workspace_id: 'ws-p1', name: 'App', host_id: 'h-gpu', remote_root: '/srv/app', state: EnvironmentState.ready },
      { workspace_id: 'ws-wt', name: 'App-wt', host_id: 'h-gpu', remote_root: '/wt/1', state: EnvironmentState.ready, worktree: { parent_workspace_id: 'ws-p1', parent_repo_root: '/srv/app' } },
      { workspace_id: 'ws-bad', name: 'Bad', host_id: 'h-cpu', remote_root: '/srv/bad', state: EnvironmentState.ready },
    ];
    const hostsMap = { 'h-gpu': { host_id: 'h-gpu', tags: ['gpu'] }, 'h-cpu': { host_id: 'h-cpu', tags: ['cpu'] } };
    const workspaces = { get: (_p, id) => wsList.find(w => w.workspace_id === id), list: () => wsList };
    const hosts = { get: (_p, id) => hostsMap[id] };

    const runtime = createThreeLayerRuntime({ store, workspaces, hosts });
    t.after(() => runtime.dispose());
    const proj = runtime.projects.create(principal, {
      name: 'Alpha', allowed_host_tags: ['gpu'], workspace_ids: ['ws-p1'],
      budget: { hard_daily_usd: 1.0, enforce_hard_limit: true },
    });

    // Derived worktree inherits project via parent_workspace_id.
    assert.equal(runtime.projects.resolveForWorkspace(principal, 'ws-wt', { workspaces })?.project_id, proj.project_id);

    // allowed_host_tags enforced on project.bind_workspace, workspace.create, and agent.dispatch.
    await assert.rejects(
      () => dispatchThreeLayerRpc('project.bind_workspace', { project_id: proj.project_id, workspace_id: 'ws-bad' }, undefined, principal, { ...runtime, store, workspaces, hosts }),
      err => err?.code === 'host-tag-forbidden',
    );
    const rpc = createRpcDispatcher({ store, hosts, workspaces, router: {}, profiles: { assigned: () => null }, git: {}, transfers: {}, coordinator: { list: () => [] }, projects: runtime.projects, budgetLedger: runtime.budgetLedger });
    await assert.rejects(
      () => rpc('workspace.create', { host_id: 'h-cpu', root: '/srv/x', name: 'X', project_id: proj.project_id }, undefined, principal),
      err => err?.code === 'host-tag-forbidden',
    );
    // Re-tag host to fail existing workspace dispatch.
    hostsMap['h-gpu'].tags = ['arm'];
    await assert.rejects(
      () => dispatchAgentRpc('agent.dispatch', { op_id: 'o1', environment_id: 'ws-p1', session_id: 's1', backend: 'codex', prompt: 'hi' }, undefined, principal, { coordinator: {}, workspaces, hosts, projects: runtime.projects }),
      err => err?.code === 'host-tag-forbidden',
    );
    hostsMap['h-gpu'].tags = ['gpu'];

    // Usage snapshot overwrite (not sum) + synchronous LlmError on studio:codex remote turn when cap reached.
    const ledger = new BudgetLedger({ store, projects: runtime.projects, workspaces, nowMsFn: () => fixedNow });
    class FakeLlmError extends Error { constructor(msg, code) { super(msg); this.failure = { code, message: msg }; } }
    let mw;
    const scope = { on: (_ev, fn) => { mw = fn; return () => {}; } };
    installCentralBudgetGuard(scope, {
      ledger, principal, store, LlmErrorCtor: FakeLlmError,
      resolveSessionScope: () => ({ environment_id: 'ws-p1', project_id: proj.project_id }),
    });
    const stream = mw({ provider: 'openai', model: 'gpt-4o-mini', sessionId: 's1' }, () => (async function* () {
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 50, cost_usd: 0.2 } };
      yield { type: 'usage', usage: { inputTokens: 200, outputTokens: 100, cost_usd: 0.4 } }; // cumulative snapshot -> 0.4, NOT 0.6!
    })());
    for await (const _c of stream) { /* drain */ }
    assert.equal(ledger.getLedgerSpend(principal, { project_id: proj.project_id, nowMs: fixedNow }).today_usd, 0.4);

    // Record another $0.70 today -> trips $1.00 project cap -> remote studio:codex MUST throw FakeLlmError synchronously!
    ledger.recordUsage(principal, { project_id: proj.project_id, source: 'verifier', model: 'codex', input_tokens: 1000, output_tokens: 500, cost_usd: 0.7 });
    assert.throws(
      () => mw({ provider: 'studio:codex', model: 'o3', sessionId: 's1' }, () => (async function* () {})()),
      err => err instanceof FakeLlmError && err.failure.code === 'BUDGET_EXCEEDED',
    );

    // Add an older ledger row earlier in the same month (Dec 2, outside 7d window ending Dec 20!).
    const oldLedger = new BudgetLedger({ store, projects: runtime.projects, workspaces, nowMsFn: () => Date.parse('2026-12-02T10:00:00.000Z') });
    oldLedger.recordUsage(principal, { project_id: proj.project_id, source: 'central_llm', model: 'gpt-4o', input_tokens: 500, output_tokens: 500, cost_usd: 5.0 });
    const analytics7d = buildUsageAnalytics(principal, { days: 7, project_id: proj.project_id }, { store, workspaces, projects: runtime.projects, budgetLedger: ledger, nowMsFn: () => fixedNow });
    // 7d total MUST equal $1.10 (Dec 20 rows only), NOT $6.10 (month total)!
    assert.equal(analytics7d.summary.total_cost_usd, 1.1);
    assert.equal(analytics7d.summary.month_cost_usd, 6.1);
    assert.equal(analytics7d.by_project.length, 1);
    assert.equal(analytics7d.by_project[0].cost_usd, 1.1);
    assert.ok(analytics7d.by_model.some(m => m.backend === 'verifier' && m.cost_usd === 0.7));
  });

  it('returns cost_usd from runReadOnlyVerifier and resolves standalone (hostId, workspaceRoot) to owning workspace', async t => {
    const { store, principal } = makeStore(t);
    const seenBudgetEnvIds = [];
    const workspaces = {
      list: () => [{ workspace_id: 'ws-owned', host_id: 'h1', remote_root: '/srv/repo', state: EnvironmentState.ready }],
    };
    const hosts = { get: () => ({ host_id: 'h1', name: 'node1', state: HostState.ready, docker_ready: true, generation: 1 }) };
    let capturedNonce = '';
    const fakeDaemon = {
      createSandbox: async () => ({ container_id: 'cid-1', workspace_read_only: true }),
      removeSandbox: async () => ({}),
      startAgent: async p => { capturedNonce = /<verifier_verdict\s+nonce="([a-f0-9]+)">/.exec(String(p.prompt ?? ''))?.[1] ?? ''; return {}; },
      attachAndReplay: async runId => ({
        events: [
          { seq: 1, run_id: runId, kind: 'assistant_delta', data: { text: `<verifier_verdict nonce="${capturedNonce}">{"nonce":"${capturedNonce}","verdict":"pass","summary":"All good"}</verifier_verdict>` } },
          { seq: 2, run_id: runId, kind: 'usage', data: { input_tokens: 1000, output_tokens: 200, cost_usd: 0.123 } },
          { seq: 3, run_id: runId, kind: 'exited', data: { exit_code: 0 } },
        ],
      }),
    };
    const res = await runReadOnlyVerifier({
      store, hosts, workspaces, profiles: { assignedForExecution: () => ({ content: { sandbox_spec: { image: 'img:1' } } }) },
      daemons: { ensureConnected: async () => fakeDaemon },
      principal,
      hostId: 'h1',
      workspaceRoot: '/srv/repo',
      prompt: 'verify',
      budgetGuard: {
        checkAndReserve: opts => { seenBudgetEnvIds.push(opts.environment_id); return { release() {} }; },
        summarizeAndRecordEvents: opts => { seenBudgetEnvIds.push(opts.environment_id); return { cost_usd: 0.123 }; },
      },
    });
    assert.equal(res.verdict, 'pass');
    assert.equal(res.cost_usd, 0.123);
    assert.deepEqual(seenBudgetEnvIds, ['ws-owned', 'ws-owned']);
  });
});
