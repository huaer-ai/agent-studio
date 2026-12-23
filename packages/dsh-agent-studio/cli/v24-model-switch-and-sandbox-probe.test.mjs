// v2.4 Regression Tests: zero MODEL_SWITCH_COMPACTION_FAILED (contextWindow on all studio:* models),
// real sandbox container CLI probing & pre-dispatch guard, stderr/result error surfacing,
// idle cross-backend policy switching, native-picker sync, and Schema-19 journal persistence for interactive turns.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentState, Store } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';
import { defaultContextWindowForModel, formatEventObservation, normalizeModelMetadata } from './dsh-llm-bridge-format.mjs';
import { CODE_AGENT_SPECS, OPENCODE_BUILTIN_FREE_MODELS, parseOpencodeBuiltinModels } from './code-agents-auth.mjs';
import { listCatalogModelsForBackend } from './plugin-helpers.mjs';
import {
  assertSandboxBackendInstalled, clearSandboxToolsProbeCache,
  createBridgeRunLifecycleHooks, probeSandboxTools, projectAgentsForSandbox,
} from './sandbox-tools-probe.mjs';
import { handleSessionCockpitStatus, handleSessionPolicySet } from './studio-ux-cockpit-rpc.mjs';
import { RunLineageStore } from './run-lineage.mjs';
import { createCockpitModelPicker } from '../client/cockpit-picker.mjs';
import { RUN_TEXT } from '../client/run-text.mjs';

function makeMockSandboxDaemon(stdoutText) {
  let execCalls = 0;
  const listeners = new Set();
  const client = {
    closed: false,
    get execCalls() { return execCalls; },
    onNotification(method, fn) {
      if (method !== 'exec.event') return () => {};
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async execStart(params) {
      execCalls += 1;
      queueMicrotask(() => {
        for (const fn of [...listeners]) {
          fn({ id: params.id, kind: 'stdout', data_b64: Buffer.from(stdoutText, 'utf8').toString('base64') });
          fn({ id: params.id, kind: 'exit', exit_code: 0 });
        }
      });
      return { id: params.id, pid: 42 };
    },
  };
  return client;
}

describe('v2.4 model-switch compaction safety (contextWindow)', () => {
  it('assigns valid positive contextWindow to every built-in free, subscription, and fallback studio:* model', async () => {
    for (const m of OPENCODE_BUILTIN_FREE_MODELS) {
      assert.ok(Number.isInteger(m.contextWindow) && m.contextWindow >= 128000, `${m.id} must have contextWindow`);
    }
    const parsed = parseOpencodeBuiltinModels('opencode/deepseek-v4.1-flash-free\nopencode/big-pickle\n');
    assert.equal(parsed.length, 2);
    for (const m of parsed) assert.equal(m.contextWindow, 128000);

    for (const spec of CODE_AGENT_SPECS) {
      for (const sm of spec.subscription_models) {
        assert.ok(Number.isInteger(sm.contextWindow) && sm.contextWindow >= 128000, `${spec.id}/${sm.id} must have contextWindow`);
      }
    }

    assert.equal(defaultContextWindowForModel('studio:agy', 'subscription/gemini-helium-high'), 1_000_000);
    assert.equal(defaultContextWindowForModel('studio:claude-code', 'subscription/claude-sonnet-4-6'), 200_000);
    assert.equal(defaultContextWindowForModel('studio:codex', 'subscription/gpt-5.4'), 200_000);
    assert.equal(defaultContextWindowForModel('studio:opencode', 'opencode/deepseek-v4.1-flash-free'), 128_000);

    // Explicit contextWindow is preserved; omitted contextWindow receives a safe positive default.
    assert.deepEqual(normalizeModelMetadata('studio:opencode', { id: 'hroze-anthropic/deepseek-v4.1-flash', contextWindow: 1_000_000 }).context, { contextWindow: 1_000_000 });
    assert.deepEqual(normalizeModelMetadata('studio:opencode', { id: 'opencode/deepseek-v4.1-flash-free' }).context, { contextWindow: 128_000 });

    const adapter = new DshLlmBridgeAdapter({
      coordinator: {}, principal: 'owner',
      modelsForBackend: b => listCatalogModelsForBackend(
        { list: () => [{ profile_id: 'p1', content: { model_config: { providers: { lan: { api: 'openai-completions', models: ['qwen-local'] } } } } }] },
        'owner', b,
        {
          codeAgents: {
            constructor: { SPECS: CODE_AGENT_SPECS },
            hasAnySubscriptionAuth: () => true,
            getOpencodeBuiltinModels: () => [...OPENCODE_BUILTIN_FREE_MODELS],
          },
        },
      ),
      resolveSessionEnv: () => ({ environment_id: 'ws-1' }),
    });

    for (const prov of ['studio:claude-code', 'studio:codex', 'studio:agy', 'studio:opencode']) {
      const listed = await adapter.listModels(prov);
      assert.ok(listed.length > 0, `${prov} should list models`);
      for (const m of listed) {
        assert.ok(Number.isInteger(m.context?.contextWindow) && m.context.contextWindow > 0, `${prov}/${m.id} missing contextWindow`);
      }
      const uncached = await adapter.resolveModel(prov, 'dynamic/custom-model');
      assert.ok(Number.isInteger(uncached.context?.contextWindow) && uncached.context.contextWindow > 0, `${prov} resolveModel fallback missing contextWindow`);
    }
  });
});

describe('v2.4 sandbox container CLI probe, pre-dispatch guard & picker projection', () => {
  it('probes running sandbox container once (cached), projects code_agents accurately, and blocks missing CLI fast', async () => {
    clearSandboxToolsProbeCache();
    const daemon = makeMockSandboxDaemon('opencode=/usr/local/bin/opencode\n');

    const p1 = await probeSandboxTools(daemon, 'cid-opencode-only');
    const p2 = await probeSandboxTools(daemon, 'cid-opencode-only');
    assert.equal(p1.probed, true);
    assert.deepEqual(p1.tools, { opencode: '/usr/local/bin/opencode' });
    assert.equal(p2.probed, true);
    assert.equal(daemon.execCalls, 1, 'second probe within TTL must reuse cache');

    const baseAgents = [
      { id: 'dsh', name: 'DSH 原生', cli_name: null, cli_installed: true, ready: true, models: [{ id: 'm1' }] },
      { id: 'claude-code', name: 'Claude Code', cli_name: 'claude', cli_installed: true, ready: true, models: [{ id: 'h/m1' }] },
      { id: 'opencode', name: 'OpenCode', cli_name: 'opencode', cli_installed: true, ready: true, models: [{ id: 'h/m1' }] },
    ];
    const projected = projectAgentsForSandbox(baseAgents, { sandboxTools: p1, image: 'rb-sandbox-opencode' });
    assert.equal(projected.find(a => a.id === 'dsh').ready, true);
    assert.equal(projected.find(a => a.id === 'opencode').ready, true);
    assert.equal(projected.find(a => a.id === 'opencode').workspace_cli_missing, false);
    assert.equal(projected.find(a => a.id === 'claude-code').cli_installed, false);
    assert.equal(projected.find(a => a.id === 'claude-code').ready, false);
    assert.equal(projected.find(a => a.id === 'claude-code').workspace_cli_missing, true);

    await assert.doesNotReject(() => assertSandboxBackendInstalled({
      daemonClient: daemon, containerId: 'cid-opencode-only', image: 'rb-sandbox-opencode', backend: 'opencode',
    }));
    await assert.rejects(
      () => assertSandboxBackendInstalled({
        daemonClient: daemon, containerId: 'cid-opencode-only', image: 'rb-sandbox-opencode', backend: 'claude-code',
      }),
      err => err.code === 'sandbox-cli-not-installed' && /claude/.test(err.message) && /DSH Native.*opencode/.test(err.message),
    );
  });

  it('CockpitModelPicker shows sandbox-missing banner and disables models for absent sandbox CLI', () => {
    const states = [true, '', false, null, 'claude-code', false, 0];
    let sIdx = 0;
    const ReactMini = {
      createElement(type, props, ...children) { return { type, props: { ...(props ?? {}), children } }; },
      useState(init) { const val = sIdx < states.length ? states[sIdx++] : (typeof init === 'function' ? init() : init); return [val, () => {}]; },
      useEffect() {},
      useRef(v) { return { current: v }; },
    };
    const Picker = createCockpitModelPicker({ React: ReactMini, call: async () => ({}), Button: () => null });
    const tree = Picker({
      t: RUN_TEXT.zh,
      sessionId: 'sess-sb',
      rich: {
        kind: 'sandbox',
        name: 'rb-sandbox-opencode',
        session_policy: { backend: 'opencode', model: 'h/m1', permission_mode: 'auto_edit' },
        code_agents: [
          { id: 'dsh', name: 'DSH 原生', cli_name: null, cli_installed: true, ready: true, models: [] },
          { id: 'opencode', name: 'OpenCode', cli_name: 'opencode', cli_installed: true, ready: true, models: [] },
          {
            id: 'claude-code', name: 'Claude Code', cli_name: 'claude',
            cli_installed: false, ready: false, workspace_cli_missing: true, workspace_image: 'rb-sandbox-opencode',
            models: [{ id: 'h/m1', label: 'DeepSeek', dsh_provider: 'studio:claude-code', dsh_model: 'h/m1', source: 'dsh' }],
          },
        ],
      },
    });
    const collect = (node, out = []) => {
      if (!node || typeof node !== 'object') return out;
      if (Array.isArray(node)) { for (const n of node) collect(n, out); return out; }
      out.push(node);
      if (node.props?.children) collect(node.props.children, out);
      return out;
    };
    const nodes = collect(tree);
    const banner = nodes.find(n => n.props?.['data-testid'] === 'picker-sandbox-cli-missing');
    assert.ok(banner, 'must render sandbox CLI missing banner');
    const modelBtn = nodes.find(n => n.props?.['data-testid'] === 'picker-model-DeepSeek');
    assert.ok(modelBtn && modelBtn.props.disabled === true, 'missing sandbox CLI model button must be disabled');
  });
});

describe('v2.4 error diagnostics, RunJournal bridge persistence, native-picker sync & idle cross-backend switch', () => {
  it('surfaces scrubbed stderr / structured result errors on failed exit and persists interactive turns into SQLite run_history', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v24-bridge-'));
    const store = new Store(dir);
    try {
      const runLineage = new RunLineageStore({ store, workspaces: { get: () => ({ host_id: 'h1' }) } });
      const events = [
        { seq: 1, kind: 'stderr', data: { text: '--: 1: exec: claude: not found (Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload.sig)' } },
        { seq: 2, kind: 'exited', data: { state: RunState.failed, exit_code: 127 } },
      ];
      const coordinator = {
        async dispatchAgentRun(_p, params) {
          params.onRunRegistered?.('run-e127');
          return { run_id: 'run-e127', environment_id: params.environment_id, session_id: params.session_id, backend: params.backend, model: params.model, state: RunState.running };
        },
        subscribe() { return () => {}; },
        async controlAgentRun() {
          return { run: { run_id: 'run-e127', environment_id: 'ws-1', session_id: 'sess-1', backend: 'claude-code', model: 'h/m', state: RunState.failed, exit_code: 127 }, events };
        },
        get() { return { run_id: 'run-e127', state: RunState.failed, exit_code: 127 }; },
      };

      const adapter = new DshLlmBridgeAdapter({
        coordinator, principal: store.principal,
        resolveSessionEnv: () => ({
          environment_id: 'ws-1',
          ...createBridgeRunLifecycleHooks({ runLineage, principal: store.principal, environmentId: 'ws-1' }),
        }),
      });
      const chunks = [];
      for await (const c of adapter.stream({
        provider: 'studio:claude-code', model: 'h/m', sessionId: 'sess-1',
        messages: [{ role: 'user', content: 'hi' }],
      })) chunks.push(c);

      const fin = chunks.at(-1);
      assert.equal(fin.type, 'finish');
      assert.equal(fin.reason.failure.code, 'PROVIDER_ERROR');
      assert.match(fin.reason.failure.message, /agent exited \(127\): --: 1: exec: claude: not found/);
      assert.ok(!fin.reason.failure.message.includes('secretpayload'), 'must scrub secrets from surfaced stderr');

      const savedRun = runLineage.journal.getRun(store.principal, 'run-e127');
      assert.ok(savedRun, 'interactive bridge run must be persisted to run_history');
      assert.equal(savedRun.state, 'failed');
      assert.equal(savedRun.exit_code, 127);
      const replayed = runLineage.journal.replayEvents(store.principal, 'run-e127');
      assert.equal(replayed.events.length, 2);

      // Structured result.error (e.g. agy eligibility check) is extracted into errorMessage.
      const resObs = formatEventObservation({ kind: 'result', data: { result: { error: 'Eligibility check failed: verify account' } } }, new Map());
      assert.equal(resObs.errorMessage, 'Eligibility check failed: verify account');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('honors DSH native picker model change after dsh_synced cockpit switch & supports idle cross-backend switch', async () => {
    clearSandboxToolsProbeCache();
    const daemon = makeMockSandboxDaemon('opencode=/usr/local/bin/opencode\n');
    const sessionDefaults = new Map();
    const priorRuns = [{ run_id: 'run-prev', session_id: 'sess-x', backend: 'opencode', model: 'hroze-anthropic/m1', state: RunState.completed }];
    const coordinator = {
      list: () => priorRuns,
      activeForSession: () => null,
    };
    const anchor = '/tmp/anchors/ws-host';
    const baseDeps = {
      ctx: { sessions: new Map([['sess-x', { header: { cwd: anchor } }]]) },
      router: { locate: cwd => (cwd === anchor ? { anchor } : null) },
      workspaces: {
        byAnchor: () => ({
          workspace_id: 'ws-host', host_id: 'h1', name: 'as-rb-demo', kind: 'host',
          remote_root: '/repo', state: EnvironmentState.ready, connection: { state: ChannelState.connected },
        }),
      },
      hosts: { get: () => ({ host_id: 'h1', name: 'rb-arm64', arch: 'linux/arm64' }) },
      profiles: { assigned: () => null },
      daemons: { getClient: () => daemon },
      coordinator,
      store: { audit() {} },
      profileForSession: async () => ({
        model_config: {
          providers: {
            'hroze-anthropic': { api: 'anthropic-messages', models: ['m1'] },
            'hroze-openai': { api: 'openai-responses', models: ['m1'] },
          },
        },
      }),
      checkCredentialConfigured: async () => true,
      sessionDefaults,
    };

    // Idle cross-backend switch (prior completed opencode -> codex) succeeds in place & sets dsh_synced!
    const switched = await handleSessionPolicySet('owner', {
      session_id: 'sess-x', backend: 'codex', model: 'hroze-openai/m1',
    }, baseDeps);
    assert.equal(switched.model_switch.mode, 'configured');
    assert.equal(switched.model_switch.cross_backend, true);
    assert.deepEqual(switched.dsh_select_model, { provider: 'studio:codex', model: 'hroze-openai/m1' });
    assert.equal(sessionDefaults.get('sess-x')?.dsh_synced, true);

    // Subsequent model pick made in DSH's own native bottom-right picker (same backend, new model) wins!
    const dispatched = [];
    const bridge = new DshLlmBridgeAdapter({
      coordinator: {
        async dispatchAgentRun(_p, params) { dispatched.push(params); return { run_id: 'r-new', state: RunState.running }; },
        subscribe() { return () => {}; },
        async controlAgentRun() { return { run: { run_id: 'r-new', state: RunState.completed, exit_code: 0, last_seq: 1 }, events: [{ seq: 1, kind: 'exited', data: { state: RunState.completed, exit_code: 0 } }] }; },
        get() { return { run_id: 'r-new' }; },
      },
      principal: 'owner',
      sessionDefaults,
      resolveSessionEnv: () => ({ environment_id: 'ws-host' }),
    });
    for await (const _c of bridge.stream({
      provider: 'studio:codex', model: 'hroze-openai/m2', sessionId: 'sess-x',
      messages: [{ role: 'user', content: 'hi' }],
    })) { /* drain */ }
    assert.equal(dispatched[0].model, 'hroze-openai/m2', 'DSH native picker switch must override previous dsh_synced cockpit default');

    // Sandbox cockpit status projects real container CLI availability & session.policy.set rejects missing sandbox CLI.
    const sbDeps = {
      ...baseDeps,
      workspaces: {
        byAnchor: () => ({
          workspace_id: 'ws-sb', host_id: 'h1', name: 'rb-sandbox-opencode', kind: 'sandbox',
          container_id: 'cid-opencode-only', remote_root: '/src', state: EnvironmentState.ready,
          connection: { state: ChannelState.connected },
        }),
      },
      codeAgents: {
        buildCatalog: async () => ({
          dsh_models: { providers: [{ route: 'hroze-anthropic', models: [{ id: 'm1' }] }] },
          agents: [
            { id: 'dsh', name: 'DSH 原生', cli_name: null, cli_installed: true, ready: true, models: [] },
            { id: 'claude-code', name: 'Claude Code', cli_name: 'claude', cli_installed: true, ready: true, models: [] },
            { id: 'opencode', name: 'OpenCode', cli_name: 'opencode', cli_installed: true, ready: true, models: [] },
          ],
        }),
      },
    };
    const cockpit = await handleSessionCockpitStatus('owner', { session_id: 'sess-x' }, null, sbDeps);
    assert.equal(cockpit.code_agents.find(a => a.id === 'claude-code').workspace_cli_missing, true);
    assert.equal(cockpit.code_agents.find(a => a.id === 'opencode').workspace_cli_missing, false);
    await assert.rejects(
      () => handleSessionPolicySet('owner', { session_id: 'sess-x', backend: 'claude-code', model: 'hroze-anthropic/m1' }, sbDeps),
      err => err.code === 'sandbox-cli-not-installed',
    );
  });
});
