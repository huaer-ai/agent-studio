// v1.2 Verification: DSH Single-Source-of-Truth Model Sync (zero double config),
// First-Class Code Agents catalog, headless remote Subscription/OAuth login (BYOS),
// real in-session DSH selectModel & permissionPresets wiring, and AgentsTab / DSH native slots UI.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DshModelSyncService } from './dsh-model-sync.mjs';
import { CodeAgentsService } from './code-agents.mjs';
import { ingestLoginOutput, scrubOutput } from './code-agents-auth.mjs';
import { dispatchCodeAgentRpc } from './code-agents-wire.mjs';
import { handleSessionCockpitStatus, handleSessionPolicySet } from './studio-ux-cockpit-rpc.mjs';
import { createAgentsTab } from '../client/agents-tab.mjs';
import { createCockpitModelPicker } from '../client/cockpit-picker.mjs';
import { installDshNativeSlots } from '../client/dsh-slots.mjs';
import { TEXT } from '../client/i18n.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { isLoopbackOrMetadataHost, isPrivateIpLiteral } from './studio-ux-presets.mjs';
import { syntheticRefForRoute } from './dsh-model-sync-helpers.mjs';

function makeFakeDshContext() {
  const settingsData = {
    'llm-pi-ai': {
      revision: 1,
      value: {
        providers: {
          local3091: {
            displayName: 'Local Qwen 3091',
            api: 'openai-completions',
            baseURL: 'http://10.147.18.30:8000/v1',
            apiKeyEnv: 'LOCAL3091_API_KEY',
            models: [{ id: 'qwen-local-3091', name: 'Qwen Local 3091', contextWindow: 131072, reasoningEfforts: { low: 'low', high: 'high' } }],
          },
          anthropic: {
            displayName: 'Anthropic Official',
            api: 'anthropic-messages',
            baseURL: 'https://api.anthropic.com',
            apiKeyEnv: 'ANTHROPIC_API_KEY',
            models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
          },
        },
      },
    },
  };
  const creds = new Map([['LOCAL3091_API_KEY', 'sk-lan-secret-123'], ['ANTHROPIC_API_KEY', 'sk-ant-real-secret-999']]);
  const credProvider = {
    async describe(ref) { return { configured: creds.has(ref), writable: true }; },
    async resolve(ref) { return creds.has(ref) ? { value: creds.get(ref), source: 'store' } : undefined; },
    async set(ref, val) { creds.set(ref, val); },
    async describeRecord() { return { configured: false }; },
    async readRecord() { return undefined; },
  };
  const permCalls = [];
  const ctx = {
    settings: {
      // Matches real DSH 0.3.0-rc.4 SettingsForms.describe() which returns SettingsDescriptor[].
      async describe() {
        return Object.entries(settingsData).map(([ns, doc]) => ({ ns, ...structuredClone(doc) }));
      },
      async mutate(ns, ops, rev) {
        assert.equal(rev, settingsData[ns].revision);
        for (const op of ops) {
          if (op.op === 'set' && op.path[0] === 'providers' && op.path[1]) {
            settingsData[ns].value.providers[op.path[1]] = op.value;
          }
        }
        settingsData[ns].revision += 1;
        return settingsData[ns];
      },
    },
    llm: {
      listProviders() {
        return Object.entries(settingsData['llm-pi-ai'].value.providers).map(([id, p]) => ({ id, name: p.displayName ?? id }));
      },
      listConfigurableProviders() {
        return Object.entries(settingsData['llm-pi-ai'].value.providers).map(([provider, p]) => ({
          provider, displayName: p.displayName ?? provider, settingsNs: 'llm-pi-ai', settingsPath: ['providers', provider],
        }));
      },
      async listModels(route) {
        return settingsData['llm-pi-ai'].value.providers[route]?.models ?? [];
      },
    },
    sessions: new Map([['sess-1', { id: 'sess-1', header: { cwd: '/anchors/ws-1' } }]]),
    permissionPresets: {
      async set(session, preset) { permCalls.push([session.id, preset]); },
    },
    get(name) { return this[name]; },
    logger: { warn() {}, debug() {} },
  };
  return { ctx, credProvider, creds, settingsData, permCalls };
}

describe('v1.2 DSH Single-Source-of-Truth Model Sync & First-Class Code Agents', () => {
  it('auto-syncs DSH Settings -> Models into unbound host Egress Gateway payload with in-memory secrets only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-v12-sync-'));
    try {
      const { ctx, credProvider } = makeFakeDshContext();
      const sync = new DshModelSyncService({ root: dir, ctx, getCredentialProvider: () => credProvider });
      const snap = await sync.refresh();
      assert.equal(snap.auto_sync, true);
      assert.equal(snap.dsh_settings_writable, true);
      assert.equal(snap.providers.length, 2);
      assert.equal(snap.providers.find(p => p.route === 'local3091').sync_enabled, true);

      // Even on an unbound host (`profile_id: ''`), augmentHostSyncPayload injects synced DSH routes + collision-free in-memory secrets + llm_gateway egress rule!
      const augmented = await sync.augmentHostSyncPayload({ profile_id: '', digest: 'empty', content: {}, resolved_secrets: {} });
      assert.equal(augmented.profile_id, 'dsh-synced');
      assert.ok(augmented.content.model_config.providers.local3091);
      const localRef = syntheticRefForRoute('local3091');
      const anthRef = syntheticRefForRoute('anthropic');
      assert.equal(augmented.content.model_config.providers.local3091.apiKeyRef, localRef);
      assert.equal(augmented.resolved_secrets[localRef], 'sk-lan-secret-123');
      assert.equal(augmented.resolved_secrets[anthRef], 'sk-ant-real-secret-999');
      assert.notEqual(syntheticRefForRoute('my-gw'), syntheticRefForRoute('my_gw'));
      assert.ok(augmented.content.egress_rules.some(r => r.match === '10.147.18.30' && r.action === 'llm_gateway'));
      assert.ok(augmented.content.egress_rules.some(r => r.match === 'api.anthropic.com' && r.action === 'llm_gateway'));
      // Verify SSRF helper catches WHATWG hex-mapped IPv6 loopback/metadata and does NOT flag public domains starting with fc/fd.
      assert.equal(isLoopbackOrMetadataHost('::ffff:7f00:1'), true);
      assert.equal(isLoopbackOrMetadataHost('::ffff:a9fe:a9fe'), true);
      assert.equal(isPrivateIpLiteral('fcdn.example.com'), false);
      assert.equal(isPrivateIpLiteral('100.64.0.5'), true);
      assert.equal(isLoopbackOrMetadataHost('100.100.100.200'), true);

      // Protocol filtering for Code Agents: claude-code gets anthropic-messages; opencode gets both.
      const claudeModels = sync.listSyncedModelsForBackend('claude-code');
      assert.deepEqual(claudeModels.map(m => m.id), ['anthropic/claude-sonnet-4-6']);
      const opencodeModels = sync.listSyncedModelsForBackend('opencode');
      assert.equal(opencodeModels.length, 2);

      // Upserting a new provider writes directly back to DSH `llm-pi-ai` + CredentialStore (single source of truth).
      const up = await sync.upsertProvider({
        route: 'openai', displayName: 'OpenAI', api: 'openai-responses',
        baseURL: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY', api_key: 'sk-openai-live-777',
        models: ['gpt-5-codex', 'gpt-5.4'],
      });
      assert.equal(up.written_to_dsh, true);
      assert.equal(up.apiKeyEnv, 'OPENAI_API_KEY');
      assert.deepEqual(sync.listSyncedModelsForBackend('codex').map(m => m.id), ['openai/gpt-5-codex', 'openai/gpt-5.4']);

      // Disabling one route removes it from host sync immediately without deleting from DSH.
      sync.setSyncPref({ route: 'local3091', enabled: false });
      const aug2 = await sync.augmentHostSyncPayload({ profile_id: '', digest: 'empty', content: {}, resolved_secrets: {} });
      assert.equal(aug2.content.model_config.providers.local3091, undefined);
      assert.ok(aug2.content.model_config.providers.anthropic);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds Code Agents catalog, runs headless remote Device-Code subscription login, and maps real DSH session selection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-v12-agents-'));
    try {
      const { ctx, credProvider, permCalls } = makeFakeDshContext();
      const sync = new DshModelSyncService({ root: dir, ctx, getCredentialProvider: () => credProvider });
      await sync.refresh();

      const execEvents = [];
      let managedCredPresent = false;
      const submittedInputs = [];
      const fakeDaemonClient = {
        closed: false,
        sandboxInfo: { subscription_proxy_support: true, permission_mode_support: true },
        onNotification(_method, fn) { execEvents.push(fn); return () => {}; },
        // Real Go Host Daemon fs.lstat returns { info: { type: 'file', size } }.
        async fsLstat(path) {
          if (managedCredPresent && path.includes('/auth/codex/default/auth.json')) return { info: { type: 'file', size: 128 } };
          throw new Error('ENOENT');
        },
        async fsRemove(path) {
          if (path.includes('/auth/codex/default')) managedCredPresent = false;
          return { removed: true };
        },
        // Real Go Host Daemon exec.start takes { id, argv, cwd, env, pty } and emits { id, kind: 'stdout'|'exit', data_b64, exit_code }.
        async execStart(params) {
          assert.ok(params.id && Array.isArray(params.argv));
          if (params.argv[1] === 'models') {
            setTimeout(() => {
              for (const fn of execEvents) {
                fn({ id: params.id, kind: 'stdout', data_b64: Buffer.from('opencode/deepseek-v4.1-flash-free\nopencode/big-pickle\nclaude-custom/ignored\n', 'utf8').toString('base64') });
                fn({ id: params.id, kind: 'exit', exit_code: 0 });
              }
            }, 5);
            return { pid: 1235 };
          }
          setTimeout(() => {
            for (const fn of execEvents) {
              fn({ id: params.id, kind: 'stdout', data_b64: Buffer.from('Open https://auth.openai.com/device and enter code ABCD-EFGH\n', 'utf8').toString('base64') });
            }
          }, 30);
          return { pid: 1234 };
        },
        async execStdin(params) {
          submittedInputs.push(Buffer.from(params.data_b64, 'base64').toString('utf8'));
          managedCredPresent = true;
          for (const fn of execEvents) fn({ id: params.id, kind: 'exit', exit_code: 0 });
          return { ok: true };
        },
        async execKill() { return { ok: true }; },
      };

      const hostRow = {
        host_id: 'h1', name: 'rb-arm64', state: 'ready', arch: 'linux/arm64', daemon_online: true, docker_ready: true,
        managed_config_dir: '/home/ubuntu/.agent-studio-daemon/managed',
        tools: { claude: '/usr/bin/claude', codex: '/usr/bin/codex', opencode: '/usr/bin/opencode', agy: '/usr/bin/agy' },
      };
      const hosts = { list: () => [hostRow], get: () => hostRow };
      const profiles = { assigned: () => null, list: () => [], get: () => null };
      const daemons = { getClient: id => (id === 'h1' ? fakeDaemonClient : undefined) };
      const codeAgents = new CodeAgentsService({ hosts, profiles, daemons, dshModelSync: sync, ctx });

      // 1. Initial catalog shows DSH Native + Claude Code + Codex + Agy + OpenCode with synced DSH models even when profile_id is null.
      const cat1 = await codeAgents.buildCatalog('owner', { host_id: 'h1', probe_auth: true });
      const dshAg = cat1.agents.find(a => a.id === 'dsh');
      const claudeAg = cat1.agents.find(a => a.id === 'claude-code');
      const codexAg = cat1.agents.find(a => a.id === 'codex');
      assert.equal(dshAg.ready, true);
      assert.equal(dshAg.models.length, 2);
      assert.equal(claudeAg.ready, true);
      assert.equal(claudeAg.models[0].dsh_provider, 'studio:claude-code');
      assert.equal(codexAg.subscription_authenticated, false);

      // 2. Start headless Codex subscription login -> captures OAuth URL + Device Code, completes via submit, and exposes subscription models!
      const flow = await dispatchCodeAgentRpc('agent_auth.login_start', { host_id: 'h1', backend: 'codex' }, 'owner', { hosts, daemons, dshModelSync: sync, codeAgents });
      assert.equal(flow.auth_url, 'https://auth.openai.com/device');
      assert.equal(flow.device_code, 'ABCD-EFGH');
      assert.equal(flow.status, 'awaiting_browser');

      // Real Claude OAuth URLs carry ?code=true&client_id=... — preserve ?code=true while scrubbing real callback codes & tokens.
      const claudeFlow = { status: 'running', auth_url: '', device_code: '', needs_input: false, output_lines: [] };
      const sampleClaudeUrl = 'https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a&code_challenge=abc123&state=xyz';
      ingestLoginOutput(claudeFlow, `Visit: ${sampleClaudeUrl}\nPaste code here if prompted >\n`);
      assert.equal(claudeFlow.auth_url, sampleClaudeUrl);
      assert.equal(claudeFlow.needs_input, true);
      assert.ok(!scrubOutput('https://cb.example/?code=realSecretAuthCode999&access_token=tok123456789').includes('realSecretAuthCode999'));
      assert.ok(!scrubOutput('Bearer eyJhbGciOiJIUzI1NiJ9.payload12345.sig').includes('payload12345'));

      await dispatchCodeAgentRpc('agent_auth.login_submit', { host_id: 'h1', flow_id: flow.flow_id, input: 'ok' }, 'owner', { hosts, daemons, dshModelSync: sync, codeAgents });
      assert.equal(submittedInputs[0], 'ok\n');
      await new Promise(r => setTimeout(r, 30));
      const polled = await dispatchCodeAgentRpc('agent_auth.login_poll', { flow_id: flow.flow_id }, 'owner', { hosts, daemons, dshModelSync: sync, codeAgents });
      assert.equal(polled.status, 'authorized');

      const cat2 = await codeAgents.buildCatalog('owner', { host_id: 'h1', probe_auth: true });
      const codexAfter = cat2.agents.find(a => a.id === 'codex');
      assert.equal(codexAfter.subscription_authenticated, true);
      assert.ok(codexAfter.models.some(m => m.source === 'subscription' && m.id === 'subscription/gpt-5-codex'));
      assert.deepEqual(codeAgents.getBareHostAuthEnv(hostRow, 'codex'), { CODEX_HOME: '/home/ubuntu/.agent-studio-daemon/auth/codex/default' });

      // 3. Cockpit status sees `needs_model_setup === false` (zero nagging!) and `session.policy.set` returns real `dsh_select_model` + syncs DSH `permissionPresets`.
      const ws = { workspace_id: 'ws-1', host_id: 'h1', name: 'demo', kind: 'host', remote_root: '/repo', anchor_path: '/anchors/ws-1', state: 'ready', connection: { state: 'connected' } };
      const cockpit = await handleSessionCockpitStatus('owner', { session_id: 'sess-1' }, null, {
        ctx, router: { locate: () => ({ anchor: '/anchors/ws-1' }) }, hosts,
        workspaces: { byAnchor: () => ws }, profiles, coordinator: { list: () => [], activeForSession: () => null },
        sessionDefaults: new Map(), dshModelSync: sync, codeAgents,
      });
      assert.equal(cockpit.needs_model_setup, false);
      assert.equal(cockpit.dsh_models_count, 2);
      assert.ok(cockpit.code_agents.length >= 5);

      const sessionDefaults = new Map();
      const policyRes = await handleSessionPolicySet('owner', {
        session_id: 'sess-1', backend: 'dsh', dsh_provider: 'local3091', model: 'qwen-local-3091', reasoning_effort: 'high', permission_mode: 'read_only',
      }, { ctx, coordinator: { list: () => [], activeForSession: () => null }, store: { audit() {} }, sessionDefaults, dshModelSync: sync });
      assert.deepEqual(policyRes.dsh_select_model, { provider: 'local3091', model: 'qwen-local-3091', reasoningEffort: 'high' });
      assert.equal(policyRes.policy.dsh_permission_synced, true);
      assert.deepEqual(permCalls, [['sess-1', 'read-only']]);
      // Subsequent thinking-level-only update preserves dsh_provider across polls.
      const effortRes = await handleSessionPolicySet('owner', {
        session_id: 'sess-1', backend: 'dsh', model: 'qwen-local-3091', reasoning_effort: 'low',
      }, { ctx, coordinator: { list: () => [], activeForSession: () => null }, store: { audit() {} }, sessionDefaults, dshModelSync: sync });
      assert.deepEqual(effortRes.dsh_select_model, { provider: 'local3091', model: 'qwen-local-3091', reasoningEffort: 'low' });

      // Logout clears isolated auth cleanly.
      const loggedOut = await dispatchCodeAgentRpc('agent_auth.logout', { host_id: 'h1', backend: 'codex' }, 'owner', { hosts, daemons, dshModelSync: sync, codeAgents });
      assert.equal(loggedOut.authenticated, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('registers DSH native slots (settings.models.footer & conversation.input.model.label) and CockpitModelPicker calls selectDshModel', async () => {
    const registered = new Map();
    const slots = {
      inject(name, factory) { return factory(); },
      register(meta, Comp) { registered.set(meta.name, Comp); return () => registered.delete(meta.name); },
    };
    const ReactMini = {
      createElement(type, props, ...children) { return { type, props: { ...(props ?? {}), children } }; },
      useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; },
      useEffect() {},
      useRef(v) { return { current: v }; },
    };
    const dispose = installDshNativeSlots(slots, { React: ReactMini, call: async () => ({}), isZh: () => true, openStudioTab: () => {} });
    assert.ok(registered.has('settings.models.footer'));
    assert.ok(registered.has('conversation.input.model.label'));
    const LabelComp = registered.get('conversation.input.model.label');
    const rendered = LabelComp({ provider: { id: 'studio:claude-code' }, model: { id: 'anthropic/claude-sonnet-4-6', name: 'Claude Sonnet' } });
    assert.equal(rendered.props.children[0].props.children[0], 'Claude Code');
    dispose();
    assert.equal(registered.size, 0);

    // Verify CockpitModelPicker invokes real DSH selectDshModel when choosing a Code Agent + model.
    const dshCalls = [];
    const states = [true, '', false, null, 'claude-code'];
    let idx = 0;
    const ReactOpen = {
      createElement(type, props, ...children) { return { type, props: { ...(props ?? {}), children } }; },
      useState() { const v = states[idx++]; return [v, () => {}]; },
      useEffect() {},
      useRef(v) { return { current: v }; },
    };
    const Picker = createCockpitModelPicker({
      React: ReactOpen, Button: ({ label, onClick, testId }) => ({ type: 'button', props: { onClick, 'data-testid': testId, children: [label] } }),
      call: async () => ({
        session_id: 's1',
        policy: { backend: 'claude-code', model: 'anthropic/claude-sonnet-4-6', permission_mode: 'auto_edit' },
        model_switch: { mode: 'configured', model: 'anthropic/claude-sonnet-4-6' },
        dsh_select_model: { provider: 'studio:claude-code', model: 'anthropic/claude-sonnet-4-6' },
      }),
      selectDshModel: async sel => { dshCalls.push(sel); },
    });
    const tree = Picker({
      t: TEXT.zh, sessionId: 's1',
      rich: {
        session_policy: { backend: 'dsh', model: '', permission_mode: 'auto_edit' },
        code_agents: [
          { id: 'dsh', name: 'DSH 原生', icon: '◈', ready: true, cli_installed: true, models: [] },
          {
            id: 'claude-code', name: 'Claude Code', icon: '✴', ready: true, cli_installed: true,
            models: [{ id: 'anthropic/claude-sonnet-4-6', label: 'Claude Sonnet 4.6', dsh_provider: 'studio:claude-code', dsh_model: 'anthropic/claude-sonnet-4-6', source: 'dsh' }],
          },
        ],
      },
    });
    const findTestId = (node, tid) => {
      if (!node || typeof node !== 'object') return null;
      if (node.props?.['data-testid'] === tid) return node;
      for (const c of (Array.isArray(node.props?.children) ? node.props.children.flat(Infinity) : [])) {
        const hit = findTestId(c, tid);
        if (hit) return hit;
      }
      return null;
    };
    const itemBtn = findTestId(tree, 'picker-model-Claude Sonnet 4.6');
    assert.ok(itemBtn);
    await itemBtn.props.onClick();
    assert.deepEqual(dshCalls, [{ sessionId: 's1', provider: 'studio:claude-code', model: 'anthropic/claude-sonnet-4-6' }]);

    // Smoke-check AgentsTab factory compiles cleanly.
    const AgentsTab = createAgentsTab({ React: ReactMini, call: async () => ({}), Button: () => null, Problem: () => null, Empty: () => null, SectionHead: () => null });
    assert.equal(typeof AgentsTab, 'function');
  });

  it('Stage-2 gating: forwards permission_mode and sandbox subscription proxy only when daemon advertises support', async () => {
    // 1. DaemonClient.startAgent forwards permission_mode when supported, fails closed on read_only for legacy daemons, and strips auto_edit on legacy daemons.
    const calls = [];
    const makeClient = (info, mode = 'read_only') => {
      const c = Object.create(DaemonClient.prototype);
      c.sandboxInfo = info;
      c.getStartMeta = () => ({ permission_mode: mode, parent_session_id: 'p1' });
      c.call = async (m, p) => { calls.push([m, p]); return { run_id: p.run_id }; };
      return c;
    };
    await makeClient({ permission_mode_support: true }, 'read_only').startAgent({ run_id: 'r1', env_id: 'e1', backend: 'claude-code', workdir: '/w' });
    await assert.rejects(
      () => makeClient({ permission_mode_support: false }, 'read_only').startAgent({ run_id: 'r2', env_id: 'e1', backend: 'claude-code', workdir: '/w' }),
      err => err?.code === 'daemon-permission-mode-unsupported',
    );
    await makeClient({ permission_mode_support: false }, 'auto_edit').startAgent({ run_id: 'r3', env_id: 'e1', backend: 'claude-code', workdir: '/w' });
    assert.equal(calls[0][1].permission_mode, 'read_only');
    assert.equal(calls[0][1].parent_session_id, 'p1');
    assert.equal('permission_mode' in calls[1][1], false);
    assert.equal(calls[1][1].parent_session_id, 'p1');

    // 2. DshLlmBridgeAdapter routes subscription/<model> in sandboxes ONLY when sandbox_subscription_proxy=true (claude-code/codex).
    const dispatched = [];
    const dispatchedMeta = [];
    const coordinator = {
      dispatchAgentRun: async (_p, params) => { dispatched.push(params); return { run_id: 'run-sub', state: 'completed', last_seq: 1 }; },
      controlAgentRun: async () => ({ run: { state: 'completed', exit_code: 0, last_seq: 1 }, events: [{ seq: 1, kind: 'exited', data: { exit_code: 0, state: 'completed' } }] }),
      get: () => ({ run_id: 'run-sub', state: 'completed', exit_code: 0 }),
      subscribe: () => () => {},
    };
    const makeAdapter = (kind, proxy) => new DshLlmBridgeAdapter({
      coordinator, principal: 'owner',
      modelsForBackend: async () => [],
      resolveSessionEnv: async () => ({ environment_id: 'ws-1', kind, permission_mode: 'full_access', sandbox_subscription_proxy: proxy }),
      withDispatchMeta: async (meta, fn) => { dispatchedMeta.push(meta); return fn(); },
    });
    const collect = async gen => { for await (const _ of gen) { /* drain */ } };

    // Legacy sandbox (proxy=false) fails closed with subscription-sandbox-unsupported.
    await assert.rejects(
      () => collect(makeAdapter('sandbox', false).stream({
        provider: 'studio:claude-code', model: 'subscription/claude-sonnet-4-6', sessionId: 's-1',
        messages: [{ role: 'user', content: 'hi' }],
      })),
      err => err?.code === 'subscription-sandbox-unsupported',
    );
    // Stage-2 sandbox (proxy=true) passes subscription/<model> intact (zero host OAuth env in container) + propagates permission_mode.
    await collect(makeAdapter('sandbox', true).stream({
      provider: 'studio:claude-code', model: 'subscription/claude-sonnet-4-6', sessionId: 's-2',
      messages: [{ role: 'user', content: 'hi' }],
    }));
    assert.equal(dispatched.at(-1).model, 'subscription/claude-sonnet-4-6');
    assert.equal(dispatched.at(-1).env, undefined);
    assert.deepEqual(dispatchedMeta.at(-1), { permission_mode: 'full_access' });

    // Agy in sandbox still fails closed even when proxy=true.
    await assert.rejects(
      () => collect(makeAdapter('sandbox', true).stream({
        provider: 'studio:agy', model: 'subscription/gemini-2.5-pro', sessionId: 's-3',
        messages: [{ role: 'user', content: 'hi' }],
      })),
      err => err?.code === 'subscription-sandbox-unsupported',
    );
  });
});
