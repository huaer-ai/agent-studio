// Regression tests for #200: claude/claude-code backendEnv alias symmetry, model_config.models[] &
// reasoningEfforts secret scanning, audit-hygiene (file.upload.chunk + studio_* forbidden-in-workspace-session),
// DSH 0.3.0-rc.4 imageRequestTarget contract, WorkspacesTab preset reset, HostsTab regSync i18n/dismiss, and i18n error coverage.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostState, Store, now } from '../store.mjs';
import { normalizeContent } from '../profiles/schema.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { SKIP_EXTERNAL_AUDIT_RPC, auditRpcFailure, isReadOnlyRpc } from './audit-hygiene.mjs';
import { installOrchestratorTools } from './orchestrator-tools.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';
import { createWorkspacesTab } from '../client/workspaces-tab.mjs';
import { createHostsTab } from '../client/hosts-tab.mjs';
import { TEXT } from '../client/i18n.mjs';
import { installClientAssets } from '../client/assets.mjs';

function makeHarness(factory, baseProps, rpc = async () => ({})) {
  let slots, index, effects, live, controls;
  const instances = new Map(), calls = [];
  const React = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useCallback: fn => fn,
    useState(initial) {
      const state = slots, i = index++;
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
      return [state[i], update => { state[i] = typeof update === 'function' ? update(state[i]) : update; }];
    },
    useRef(initial) { return slots[index++] ??= { current: initial }; },
    useEffect(fn, deps) {
      const i = index++, old = slots[i];
      if (old && deps && deps.every((v, j) => Object.is(v, old.deps[j]))) return;
      const effect = slots[i] = { deps };
      effects.push(() => { old?.cleanup?.(); effect.cleanup = fn(); });
    },
  };
  const call = (method, payload) => { calls.push([method, payload]); return rpc(method, payload); };
  const Comp = factory({
    React, call, requestId: () => 'req-1', parseTags: s => s.split(',').map(x => x.trim().toLowerCase()).filter(Boolean),
    Badge: 'Badge', Button: 'Button', Field: 'Field', TextInput: 'TextInput',
    Problem: 'Problem', Menu: 'Menu', Icon: 'Icon', Empty: 'Empty', SectionHead: 'SectionHead',
  });
  function visit(node, path) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach((child, i) => visit(child, `${path}.${i}`)); return; }
    if (typeof node.type === 'function') {
      const id = `${path}/${node.type.name}:${node.props.key ?? ''}`;
      if (!instances.has(id)) instances.set(id, []);
      live.add(id); slots = instances.get(id); index = 0;
      visit(node.type(node.props), id);
    } else {
      const id = node.props?.['data-testid'] ?? node.props?.testId;
      if (id) {
        if (!controls.has(id)) controls.set(id, []);
        controls.get(id).push(node);
      }
      if (node.type === 'Field') visit(node.props.help, `${path}.help`);
      visit(node.children, path);
    }
  }
  let curProps = baseProps;
  function render(override) {
    if (override) curProps = { ...curProps, ...override };
    controls = new Map(); live = new Set(); effects = [];
    visit(React.createElement(Comp, curProps), 'root');
    for (const [key, state] of instances) if (!live.has(key)) {
      for (const slot of state) slot?.cleanup?.();
      instances.delete(key);
    }
    for (const effect of effects) effect();
  }
  render();
  const node = (id, idx = 0) => controls.get(id)?.[idx];
  const get = (id, idx = 0) => node(id, idx)?.props;
  return { render, get, node, calls };
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf(node.children);
}

describe('#200 profile validation, audit boundary, DSH 0.3.0-rc.4 bridge, and client polish', () => {
  it('ProfileService.backendEnv and sandboxBackendEnv resolve claude and claude-code aliases symmetrically', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-200-prof-'));
    const store = new Store(dir);
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

    const at = now();
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,tools_json,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,1,'{}',?,?)`,
    ).run('h-cc', store.principal, 'cc-box', 'ssh', 'cc-box', '[]', HostState.ready, at, at);

    const creds = new Map([['AGENT_STUDIO_CC_KEY', 'secret-val-1']]);
    const profiles = new ProfileService({
      store,
      credentials: () => ({
        async describe(ref) { return { configured: creds.has(ref) }; },
        async resolve(ref) { return creds.has(ref) ? { value: creds.get(ref) } : undefined; },
      }),
    });
    const prof = profiles.create(store.principal, {
      name: 'claude-code-only',
      content: {
        env: { SHARED: 'yes' },
        backends: {
          'claude-code': {
            env: { CLAUDE_CUSTOM: '1' },
            credentials: { ANTHROPIC_KEY_CUSTOM: 'AGENT_STUDIO_CC_KEY' },
          },
        },
      },
    });
    await profiles.assign(store.principal, 'h-cc', prof.profile_id);

    const envAsClaude = profiles.backendEnv('h-cc', 'claude');
    assert.equal(envAsClaude.SHARED, 'yes');
    assert.equal(envAsClaude.CLAUDE_CUSTOM, '1');
    assert.equal(envAsClaude.ANTHROPIC_KEY_CUSTOM, 'secret-val-1');
    assert.throws(() => profiles.sandboxBackendEnv('h-cc', 'claude'), err => err.code === 'sandbox-backend-credentials-forbidden');

    // Without credentials: sandboxBackendEnv('claude') must still return backends['claude-code'].env.
    const profPlain = profiles.create(store.principal, {
      name: 'claude-code-plain',
      content: { backends: { 'claude-code': { env: { CLAUDE_FLAG: 'on' } } } },
    });
    await profiles.assign(store.principal, 'h-cc', profPlain.profile_id);
    assert.equal(profiles.sandboxBackendEnv('h-cc', 'claude').CLAUDE_FLAG, 'on');
    assert.equal(profiles.sandboxBackendEnv('h-cc', 'claude-code').CLAUDE_FLAG, 'on');
  });

  it('normalizeContent blocks plaintext secrets in model_config.providers.*.models[] extra fields and reasoningEfforts', () => {
    const base = { api: 'openai-responses', baseURL: 'https://api.example.com/v1' };
    assert.throws(
      () => normalizeContent({ model_config: { providers: { p: { ...base, models: [{ id: 'gpt-5', apiKey: 'plain-key' }] } } } }),
      err => err.code === 'secret-in-plain-value',
    );
    assert.throws(
      () => normalizeContent({ model_config: { providers: { p: { ...base, models: [{ id: 'gpt-5', note: 'sk-proj-1234567890abcdef' }] } } } }),
      err => err.code === 'secret-in-plain-value',
    );
    assert.throws(
      () => normalizeContent({ model_config: { providers: { p: { ...base, models: [{ id: 'gpt-5', reasoningEfforts: ['high', 'ghp_1234567890123456789012'] }] } } } }),
      err => err.code === 'secret-in-plain-value',
    );
    assert.throws(
      () => normalizeContent({ model_config: { providers: { p: { ...base, reasoningEfforts: ['low', 'sk-ant-1234567890abcdef'] } } } }),
      err => err.code === 'secret-in-plain-value',
    );
    assert.throws(
      () => normalizeContent({ model_config: { providers: { p: { ...base, reasoningEfforts: ['high', 42] } } } }),
      err => err.code === 'invalid-profile',
    );
    const valid = normalizeContent({
      model_config: {
        providers: {
          p: { ...base, reasoningEfforts: ['low', 'high'], models: [{ id: 'gpt-5', name: 'GPT-5', contextWindow: 128000, maxTokens: 16384, reasoningEfforts: ['medium', 'high'] }] },
        },
      },
    });
    assert.equal(valid.model_config.providers.p.models[0].id, 'gpt-5');
  });

  it('audit-hygiene treats file.upload.chunk as mutating and records studio_* forbidden-in-workspace-session denials', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-200-audit-'));
    const store = new Store(dir);
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

    assert.equal(isReadOnlyRpc('file.upload.chunk'), false);
    assert.equal(SKIP_EXTERNAL_AUDIT_RPC.test('file.upload.chunk'), true, 'data windows skip per-chunk rpc.external spam while failures still audit as rpc.failed');
    assert.equal(auditRpcFailure(store, { method: 'file.upload.chunk', principal: store.principal, code: 'upload-failed' }), 'rpc.failed');

    const registered = [];
    const ctx = {
      tools: { register: def => { registered.push(def); return () => {}; } },
      workingDirectory: { get: session => session?.cwd },
    };
    const installed = installOrchestratorTools(ctx, {
      store,
      principal: store.principal,
      router: { locate: cwd => (cwd.startsWith('/anchors/') ? { anchor: '/anchors/ws1' } : undefined) },
      acts: { current: () => undefined },
      invoke: async () => ({ ok: true }),
    });
    t.after(() => installed.dispose());

    const wsCreate = registered.find(tool => tool.name === 'studio_workspace_create');
    await assert.rejects(
      () => wsCreate.execute({ host_id: 'h1', root: '/srv', name: 'x' }, { agent: { session: { cwd: '/anchors/ws1/sub' } } }),
      err => err.code === 'forbidden-in-workspace-session',
    );

    const rows = store.db.prepare('SELECT action, resource_id, outcome, details_json FROM audit_events ORDER BY rowid').all();
    assert.deepEqual(rows.map(r => [r.action, r.resource_id, r.outcome, JSON.parse(r.details_json).code]), [
      ['rpc.failed', 'file.upload.chunk', 'failed', 'upload-failed'],
      ['rpc.denied', 'workspace.create', 'denied', 'forbidden-in-workspace-session'],
    ]);
  });

  it('DshLlmBridgeAdapter.imageRequestTarget conforms to DSH 0.3.0-rc.4 ImageRequestTarget contract', () => {
    const adapter = new DshLlmBridgeAdapter({
      coordinator: {}, principal: 'owner', modelsForBackend: async () => [], resolveSessionEnv: async () => undefined,
    });
    assert.deepEqual(
      adapter.imageRequestTarget('studio:claude-code', 'claude-sonnet-4-6', { width: 1024, height: 768, bytes: 123456 }),
      { width: 1024, height: 768, maxImageBytes: 123456, imageTargetBytes: 123456 },
    );
  });

  it('WorkspacesTab clears preset host after closing AddWorkspace so later generic Open defaults to firstReady', () => {
    const hosts = [
      { host_id: 'h1', name: 'alpha', state: 'ready', tags: [], docker_ready: true },
      { host_id: 'h2', name: 'beta', state: 'ready', tags: [], docker_ready: true },
    ];
    let draft = null;
    const ui = makeHarness(createWorkspacesTab, {
      t: TEXT.en,
      data: { loaded: true, hosts, workspaces: [{ workspace_id: 'w1', host_id: 'h1', name: 'w1', remote_root: '/a', state: 'ready', connection: { state: 'connected' } }], profiles: [] },
      hostName: id => hosts.find(h => h.host_id === id)?.name ?? id,
      intent: { openDirectory: true, host_id: 'h2' },
      consumeIntent() {}, load: async () => {}, run: (_k, fn) => fn(), busy: null, go() {},
      hasSessions: true, workspaceDraft: draft, setWorkspaceDraft: next => { draft = typeof next === 'function' ? next(draft) : next; },
    });

    assert.equal(ui.get('workspace-host').value, 'h2', 'initial intent presets host h2');
    ui.get('add-workspace-close').onClick();
    ui.render({ intent: null, workspaceDraft: draft });
    ui.get('add-workspace-open').onClick();
    ui.render({ intent: null, workspaceDraft: draft });
    assert.equal(ui.get('workspace-host').value, 'h1', 'after closing form, generic Open must default to firstReady (h1), not stale h2');
  });

  it('HostsTab regSync banner localizes status, displays host name, and can be dismissed', async () => {
    const hosts = [{ host_id: 'h-uuid-1', name: 'gpu-node', state: 'ready', tags: [], transport: 'ssh' }];
    const ui = makeHarness(createHostsTab, {
      t: TEXT.zh,
      data: { loaded: true, hosts, workspaces: [], profiles: [{ profile_id: 'p1', name: 'P1' }], checks: {} },
      intent: { register: true }, consumeIntent() {}, load: async () => {},
      run: (_k, fn) => fn(), busy: null, go() {}, openHere() {},
    }, async () => ({
      host_id: 'h-uuid-1',
      host_sync: { all_synced: false, hosts: [{ host_id: 'h-uuid-1', status: 'failed' }] },
    }));

    ui.get('register-mode-ssh').onClick(); ui.render();
    ui.get('host-name').onChange('gpu-node'); ui.render();
    ui.get('host-alias').onChange('gpu-node'); ui.render();
    await ui.get('register-host').onSubmit({ preventDefault() {} }); ui.render();

    const bannerText = textOf(ui.node('register-sync-note'));
    assert.ok(bannerText.includes('gpu-node'), `expected host name in banner: ${bannerText}`);
    assert.ok(bannerText.includes(TEXT.zh.profileSync.status.failed), `expected localized status in banner: ${bannerText}`);
    assert.ok(!bannerText.includes('h-uuid-1'), `raw host_id should be replaced by host name: ${bannerText}`);

    ui.get('register-sync-dismiss').onClick(); ui.render();
    assert.equal(ui.node('register-sync-note'), undefined, 'dismiss button must clear regSync banner');
  });

  it('i18n.mjs keeps en/zh error dictionaries aligned and assets.mjs inlines EXTRA_ERRORS cleanly', () => {
    const enKeys = Object.keys(TEXT.en.errors).sort();
    const zhKeys = Object.keys(TEXT.zh.errors).sort();
    assert.deepEqual(enKeys, zhKeys);
    for (const code of [
      'internal', 'control-receipt-persist-failed', 'container-not-managed', 'daemon-state-unknown',
      'daemon-not-running', 'ssh-daemon-command-failed', 'already-a-repository', 'incompatible-profile',
    ]) {
      assert.ok(TEXT.en.errors[code], `missing en error copy for ${code}`);
      assert.ok(TEXT.zh.errors[code], `missing zh error copy for ${code}`);
    }
    const routes = new Map();
    const dispose = installClientAssets({
      webServer: { register: route => { routes.set(route.path, route.handler); return () => {}; } },
      admit: () => ({ peer: { principal: { kind: 'owner' } } }),
    });
    try {
      let body = '';
      const res = { setHeader() {}, end(buf) { body = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? ''); } };
      routes.get('/agent-studio-assets/i18n.mjs')({ method: 'GET' }, res);
      assert.equal(body.includes('./error-text.mjs'), false, 'error-text.mjs must be inlined into /agent-studio-assets/i18n.mjs');
      assert.equal(body.includes('control-receipt-persist-failed'), true, 'inlined i18n.mjs must include EXTRA_ERRORS entries');
    } finally {
      dispose();
    }
  });
});
