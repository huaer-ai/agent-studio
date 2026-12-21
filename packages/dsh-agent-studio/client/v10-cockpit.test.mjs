import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { installClientAssets } from './assets.mjs';
import { TEXT } from './i18n.mjs';
import { RUN_TEXT } from './run-text.mjs';
import { createQuickSetupCard } from './quick-setup-card.mjs';
import { createVisualProfileBuilder } from './profile-builder.mjs';
import { createTopologySection } from './topology-map.mjs';
import { hostAvailability } from './hosts-tab.mjs';
import { createWorktreeSpawnDrawer } from './worktree-ui.mjs';
import { createSidebarSessionBadge } from './session-cockpit.mjs';

function createTestRenderer() {
  const states = new Map();
  let curKey = 'root';
  let idx = 0;
  const React = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const slots = states.get(curKey) ?? [];
      states.set(curKey, slots);
      const i = idx++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
    },
    useRef(initial) {
      const slots = states.get(curKey) ?? [];
      states.set(curKey, slots);
      const i = idx++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i];
    },
    useEffect() {},
    useCallback: fn => fn,
  };
  function render(rootNode) {
    const byTestId = new Map();
    function walk(node, path) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach((c, i) => walk(c, `${path}.${i}`)); return; }
      if (typeof node.type === 'function') {
        const prevKey = curKey, prevIdx = idx;
        curKey = `${path}/${node.type.name || 'fn'}:${node.props?.key ?? ''}`;
        idx = 0;
        const out = node.type({ ...node.props, children: node.children });
        curKey = prevKey; idx = prevIdx;
        walk(out, curKey);
        return;
      }
      const tid = node.props?.['data-testid'] ?? node.props?.testId;
      if (tid) byTestId.set(tid, node);
      walk(node.children, path);
    }
    walk(rootNode, 'r');
    return { get: id => byTestId.get(id)?.props, has: id => byTestId.has(id) };
  }
  return { React, render };
}

const Button = props => ({ type: 'button', props, children: [] });
const Problem = props => ({ type: 'div', props, children: [] });

describe('v1.0 Visual Configuration Studio, Topology Map & In-Session Cockpit UI', () => {
  it('maintains 100% symmetric English & Chinese i18n keys and clean 5-asset ESM bundling', () => {
    const enKeys = Object.keys(RUN_TEXT.en).sort();
    const zhKeys = Object.keys(RUN_TEXT.zh).sort();
    assert.deepEqual(enKeys, zhKeys, 'RUN_TEXT en and zh keys must match 1:1');

    const routes = new Map();
    installClientAssets({
      webServer: { register(r) { routes.set(r.path, r.handler); return () => {}; } },
      admit: () => true,
    });
    assert.equal(routes.size, 5);
    const stub = "from 'data:text/javascript,export const dictionary=()=>{};export const hostAvailability=()=>{};export const tmLoadPlacementPrefs=()=>({});export const createHostSyncFeedback=()=>()=>{};'";
    for (const [path, handler] of routes) {
      let body;
      handler({ method: 'GET' }, { setHeader() {}, end(b) { body = b; } });
      if (path.endsWith('.mjs')) {
        const stripped = body.toString('utf8').replace(/from\s+'\.\/[a-z0-9-]+\.mjs'/g, stub);
        const chk = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: stripped, encoding: 'utf8' });
        assert.equal(chk.status, 0, `${path} failed ESM syntax check: ${chk.stderr}`);
      }
    }
  });

  it('QuickSetupCard probes upstream models and submits zero-YAML profile.quick_setup', async () => {
    const { React, render } = createTestRenderer();
    const calls = [];
    const QuickSetupCard = createQuickSetupCard({
      React, Button, Problem,
      call: async (method, payload) => {
        calls.push([method, payload]);
        if (method === 'profile.test_provider') {
          return { ok: true, status: 200, latency_ms: 48, discovered_models: ['deepseek-chat', 'deepseek-reasoner'] };
        }
        return { profile: { name: 'default' }, bound_host_ids: ['h1'] };
      },
    });
    const mount = () => render(React.createElement(QuickSetupCard, {
      t: TEXT.zh,
      hosts: [{ host_id: 'h1', name: 'rb-arm64' }],
      profiles: [],
    }));
    let ui = mount();
    ui.get('quick-preset-deepseek').onClick();
    ui = mount();
    assert.equal(ui.get('quick-base-url').value, 'https://api.deepseek.com');
    ui.get('quick-api-key').onChange({ target: { value: 'sk-ds-123' } });
    ui = mount();
    await ui.get('quick-test-btn').onClick();
    ui = mount();
    assert.ok(ui.has('quick-probe-result'));
    await ui.get('quick-setup-card').onSubmit({ preventDefault() {} });
    ui = mount();
    const qsCall = calls.find(([m]) => m === 'profile.quick_setup');
    assert.ok(qsCall);
    assert.equal(qsCall[1].preset_id, 'deepseek');
    assert.equal(qsCall[1].api_key, 'sk-ds-123');
    assert.equal(qsCall[1].dev_egress, true);
    assert.ok(ui.has('quick-setup-notice'));
  });

  it('VisualProfileBuilder bidirectionally edits providers, harnesses, and egress bundles in JSON', () => {
    const { React, render } = createTestRenderer();
    const VisualProfileBuilder = createVisualProfileBuilder({ React, Button });
    let jsonText = JSON.stringify({ backends: {} }, null, 2);
    const mount = () => render(React.createElement(VisualProfileBuilder, {
      t: TEXT.zh,
      jsonText,
      hosts: [{ host_id: 'h1', tools: { grok: '/usr/bin/grok' } }],
      onChangeJson: next => { jsonText = next; },
    }));
    let ui = mount();
    ui.get('visual-add-provider-openai').onClick();
    let parsed = JSON.parse(jsonText);
    assert.equal(parsed.model_config.providers.openai.api, 'openai-responses');
    assert.equal(parsed.model_config.backend_bindings.codex.provider, 'openai');

    ui = mount();
    ui.get('visual-tab-harnesses').onClick();
    ui = mount();
    ui.get('profile-preset-grok-build').onClick();
    parsed = JSON.parse(jsonText);
    assert.equal(parsed.harnesses['grok-build'].executable, 'grok');

    ui = mount();
    ui.get('visual-tab-egress').onClick();
    ui = mount();
    ui.get('visual-egress-dev-bundle').onClick();
    parsed = JSON.parse(jsonText);
    assert.ok(parsed.egress_rules.some(r => r.match === 'registry.npmjs.org'));
  });

  it('TopologySection renders central/host/sandbox nodes and probes fleet resources via host.select', async () => {
    const { React, render } = createTestRenderer();
    const TopologySection = createTopologySection({
      React, Button, hostAvailability,
      call: async method => {
        assert.equal(method, 'host.select');
        return {
          chosen: 'h1',
          candidates: [{ host_id: 'h1', name: 'rb-arm64', resources: { cores: 8, load1: 0.5, memory_available_kb: 8388608, disk_free_kb: 67108864 } }],
        };
      },
    });
    let viewMode = 'split';
    const data = {
      hosts: [{ host_id: 'h1', name: 'rb-arm64', arch: 'arm64', state: 'ready', transport: 'daemon', daemon_online: true, docker_ready: true, docker_rootless: true }],
      workspaces: [{ workspace_id: 'w1', dsh_workspace_id: 'dw1', host_id: 'h1', name: 'rb-sandbox', kind: 'sandbox', state: 'ready', remote_root: '/src', connection: { state: 'connected' } }],
      profiles: [],
      runs: [{ run_id: 'r1', environment_id: 'w1', state: 'running' }],
      egress: { h1: { proxied_count: 14, denied_count: 0 } },
    };
    const mount = () => render(React.createElement(TopologySection, {
      t: TEXT.zh, data, viewMode, setViewMode: next => { viewMode = next; },
    }));
    let ui = mount();
    assert.ok(ui.has('studio-topology-map'));
    assert.ok(ui.has('topo-branch-rb-arm64'));
    assert.ok(ui.has('topo-ws-rb-sandbox'));
    await ui.get('topo-probe-btn').onClick();
    ui = mount();
    assert.ok(ui.has('topo-resources-rb-arm64'));
  });

  it('WorktreeSpawnDrawer creates an isolated parallel Git worktree / sandbox clone in 1 click', async () => {
    const { React, render } = createTestRenderer();
    const calls = [];
    const WorktreeSpawnDrawer = createWorktreeSpawnDrawer({
      React, Button, Problem,
      call: async (method, payload) => {
        calls.push([method, payload]);
        return { workspace_id: 'w2', dsh_workspace_id: 'dw2', name: payload.name, worktree: { branch: 'feat/ui' } };
      },
    });
    const workspace = { workspace_id: 'w1', host_id: 'h1', name: 'demo', kind: 'sandbox', remote_root: '/home/ubuntu/demo', image: 'agent-studio-sandbox:local' };
    const mount = () => render(React.createElement(WorktreeSpawnDrawer, { t: TEXT.zh, workspace, openSession: () => {} }));
    let ui = mount();
    ui.get('worktree-spawn-branch').onChange({ target: { value: 'feat/ui' } });
    ui = mount();
    await ui.get('worktree-spawn-drawer').onSubmit({ preventDefault() {} });
    ui = mount();
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'workspace.create');
    assert.equal(calls[0][1].kind, 'sandbox');
    assert.deepEqual(calls[0][1].worktree, { branch: 'feat/ui' });
    assert.ok(ui.has('worktree-spawn-created'));
  });

  it('SidebarSessionBadge renders host/sandbox/worktree/running pill for non-blank Studio sessions', async () => {
    const { React, render } = createTestRenderer();
    let effectFn = null;
    const ReactWithEffect = {
      ...React,
      useEffect(fn) { effectFn = fn; },
    };
    const SidebarSessionBadge = createSidebarSessionBadge({
      React: ReactWithEffect,
      readTimeoutMs: 2000,
      useGlobalEvents: () => ({ mode: 'live', lastEventAt: 100, resyncSeq: 0, pendingApprovals: [] }),
      call: async method => {
        if (method === 'host.list') return [{ host_id: 'h-rb', name: 'rb-arm64' }];
        if (method === 'workspace.list') return [{ workspace_id: 'w-rb', dsh_workspace_id: 'dsh-w1', host_id: 'h-rb', kind: 'sandbox', remote_root: '/src', worktree: { branch: 'feat/x' } }];
        return { runs: [{ run_id: 'r1', session_id: 'sess-42', state: 'running' }] };
      },
    });
    const useWorkspaces = sel => sel({ items: [{ workspaceId: 'dsh-w1', sessionIds: ['sess-42'] }] });
    render(ReactWithEffect.createElement(SidebarSessionBadge, { sessionId: 'sess-42', useWorkspaces }));
    effectFn?.();
    await new Promise(r => setTimeout(r, 20));
    const ui = render(ReactWithEffect.createElement(SidebarSessionBadge, { sessionId: 'sess-42', useWorkspaces }));
    assert.ok(ui.has('studio-sidebar-session-badge'));
    const localUi = render(ReactWithEffect.createElement(SidebarSessionBadge, { sessionId: 'local-sess', useWorkspaces }));
    assert.equal(localUi.has('studio-sidebar-session-badge'), false);
  });
});
