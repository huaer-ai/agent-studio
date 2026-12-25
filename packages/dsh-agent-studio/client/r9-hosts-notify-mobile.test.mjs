import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createAgentsTab } from './agents-tab.mjs';
import { createTopologySection } from './topology-map.mjs';
import { createEgressGatewayCard } from './egress-denied-card.mjs';
import { createNotifyTab } from './notify-tab.mjs';
import { TEXT } from './i18n.mjs';

function makeReact() {
  const states = [];
  const refs = [];
  const effects = [];
  let sIdx = 0;
  let rIdx = 0;
  return {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter(c => c != null && c !== false);
      if (typeof type === 'function') return type({ ...(props ?? {}), children: flat });
      return { type, props: props ?? {}, children: flat };
    },
    reset() { sIdx = 0; rIdx = 0; },
    useState(init) {
      const idx = sIdx++;
      if (states.length <= idx) states.push(typeof init === 'function' ? init() : init);
      return [states[idx], v => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
    },
    useRef(init) {
      const idx = rIdx++;
      if (refs.length <= idx) refs.push({ current: init });
      return refs[idx];
    },
    useCallback: fn => fn,
    useEffect(fn) { effects.push(fn); },
    async flush() {
      const batch = effects.splice(0, effects.length);
      for (const fn of batch) fn();
      await new Promise(r => setTimeout(r, 15));
    },
  };
}

function findByTestId(node, id) {
  if (!node || typeof node !== 'object') return null;
  if (node.props?.['data-testid'] === id) return node;
  for (const c of (node.children ?? [])) {
    const hit = findByTestId(c, id);
    if (hit) return hit;
  }
  return null;
}

function textOf(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return (node.children ?? []).map(textOf).join(' ');
}

const Button = ({ label, onClick, disabled, testId, variant, submit }) => ({
  type: 'button',
  props: { onClick, disabled, 'data-testid': testId, 'data-variant': variant, type: submit ? 'submit' : 'button' },
  children: [label],
});
const Badge = ({ state, label }) => ({ type: 'span', props: { 'data-state': state }, children: [label] });
const Field = ({ label, children, wide }) => ({ type: 'label', props: { className: `as-field${wide ? ' as-wide' : ''}` }, children: [label, ...children] });
const TextInput = ({ value, onChange, testId, placeholder }) => ({ type: 'input', props: { value, onChange, 'data-testid': testId, placeholder }, children: [] });
const Problem = ({ error, testId }) => ({ type: 'div', props: { 'data-testid': testId }, children: [String(error)] });
const Empty = ({ text }) => ({ type: 'div', props: {}, children: [text] });
const SectionHead = ({ title, children = [] }) => ({ type: 'div', props: {}, children: [title, ...children] });

describe('Round 9: Agents Expired Token, Topology/Egress i18n, Notify HTTP Copy & Mobile PWA Polish', () => {
  it('AgentsTab flags expired cluster-shared Agy subscription as bad instead of green Ready + 0m', async () => {
    const R = makeReact();
    const AgentsTab = createAgentsTab({
      React: R, Button, Problem, Empty, SectionHead,
      call: async () => ({
        dsh_models: { auto_sync: true, providers: [] },
        agents: [{
          id: 'agy', name: 'Antigravity', name_en: 'Antigravity', icon: '▲',
          cli_name: 'agy', cli_installed: true, ready: true, supports_subscription: true,
          models: [{ id: 'subscription/gemini-helium-high', dsh_provider: 'studio:agy', source: 'subscription' }],
          cluster_auth: { expired: true, ttl_sec: 0, has_refresh: true },
          hosts: [{ host_id: 'h1', daemon_online: true, cli_installed: true, subscription_authenticated: true, subscription_source: 'cluster', sandbox_proxy_ready: true }],
        }],
      }),
    });
    const hosts = [{ host_id: 'h1', name: 'rb-arm64', daemon_online: true }];
    AgentsTab({ t: TEXT.zh, data: { hosts } });
    await R.flush();
    R.reset();
    const tree = AgentsTab({ t: TEXT.zh, data: { hosts } });

    const card = findByTestId(tree, 'agent-card-agy');
    assert.equal(card.props['data-ready'], 'false');
    const statusChip = findByTestId(tree, 'agent-status-chip-agy');
    assert.equal(statusChip.props['data-tone'], 'bad');
    assert.equal(textOf(statusChip).trim(), TEXT.zh.agentsTokenExpired);

    const subChip = findByTestId(tree, 'agent-sub-chip-agy');
    assert.equal(subChip.props['data-tone'], 'bad');
    assert.match(textOf(subChip), /已过期/);
    assert.doesNotMatch(textOf(subChip), /\b0m\b/);

    const sbChip = findByTestId(tree, 'agent-sandbox-chip-agy');
    assert.equal(sbChip.props['data-tone'], 'bad');
    assert.equal(textOf(sbChip).trim(), TEXT.zh.agentsSandboxShortTokenExpired);

    const refreshBtn = findByTestId(tree, 'agent-refresh-cluster-btn-agy');
    assert.equal(refreshBtn.props['data-variant'], 'primary');
  });

  it('TopologySection & EgressGatewayCard localize resource metrics, Auto LB, transport & denied reasons cleanly in ZH and EN', () => {
    const Rzh = makeReact();
    const TopoZh = createTopologySection({ React: Rzh, call: async () => ({}), Button, hostAvailability: () => 'ready' });
    const data = {
      hosts: [{ host_id: 'h1', name: 'rb-arm64', transport: 'daemon', arch: 'linux/arm64', state: 'ready', daemon_online: true, tools: {} }],
      workspaces: [], profiles: [], runs: [], egress: {},
    };
    const telemetryByHost = { h1: { resources: { cores: 2, load1: 0.56, memory_available_kb: 9646899, disk_free_kb: 20971520 } } };
    const treeZh = TopoZh({ t: TEXT.zh, data, telemetryByHost, viewMode: 'split', setViewMode: () => {} });
    assert.match(textOf(findByTestId(treeZh, 'topo-resources-rb-arm64')), /2 核.*负载 0\.56.*内存 .*磁盘 20 GB/);
    assert.equal(textOf(findByTestId(treeZh, 'topo-auto-lb-chip')).trim(), TEXT.zh.topoAutoLbOff);
    assert.match(textOf(findByTestId(treeZh, 'topo-branch-rb-arm64')), /反向 WS/);

    const Ren = makeReact();
    const TopoEn = createTopologySection({ React: Ren, call: async () => ({}), Button, hostAvailability: () => 'ready' });
    const treeEn = TopoEn({
      t: TEXT.en, data,
      telemetryByHost: { h1: { resources: { cores: 8, load1: 0.4, memory_available_kb: 12582912, disk_free_kb: 20971520 } } },
      viewMode: 'split', setViewMode: () => {},
    });
    assert.match(textOf(findByTestId(treeEn, 'topo-resources-rb-arm64')), /8 cores.*RAM 12 GB/);
    assert.match(textOf(findByTestId(treeEn, 'topo-branch-rb-arm64')), /Reverse WS/);

    const Reg = makeReact();
    const EgressCard = createEgressGatewayCard({ React: Reg, call: async () => ({}), Badge, Button, Problem });
    const egTree = EgressCard({
      t: TEXT.zh, hostId: 'h1', hostLabel: 'rb-arm64',
      st: { listening: true, rules_count: 14, proxied_count: 221, denied_count: 2, recent_denied: [{ host: 'api.anthropic.com', reason: 'denied', count: 5 }, { host: '10.0.0.1', reason: 'ssrf-blocked', count: 1 }] },
    });
    assert.match(textOf(findByTestId(egTree, 'egress-denied-row-api.anthropic.com')), /已拦截/);
    assert.match(textOf(findByTestId(egTree, 'egress-denied-row-10.0.0.1')), /SSRF 拦截/);
  });

  it('NotifyTab does not fake Copied on plain HTTP without clipboard API, localizes IM options/cards, and spans full-width fields', async () => {
    const R = makeReact();
    const NotifyTab = createNotifyTab({
      React: R, Badge, Button, Field, TextInput, Problem, Empty, SectionHead,
      call: async method => {
        if (method === 'notify.push.list') return [];
        if (method === 'notify.channel.list') return [{ channel_id: 'ch1', name: 'owner-feishu', kind: 'feishu', state: 'active', callback_mode: 'pwa_link_only' }];
        if (method === 'notify.vapid_public_key') return { public_key: 'BTestKey' };
        return {};
      },
    });
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
    try {
      NotifyTab({ t: TEXT.zh, run: (_k, fn) => fn(), busy: null });
      await R.flush();
      R.reset();
      let tree = NotifyTab({ t: TEXT.zh, run: (_k, fn) => fn(), busy: null });

      const chRow = findByTestId(tree, 'notify-channel-row');
      assert.match(textOf(chRow), /飞书 \/ Lark/);
      assert.match(textOf(chRow), /模式 7A/);
      assert.match(textOf(chRow), /运行中/);

      const copyBtn = findByTestId(tree, 'notify-copy-pwa');
      await copyBtn.props.onClick();
      R.reset();
      tree = NotifyTab({ t: TEXT.zh, run: (_k, fn) => fn(), busy: null });
      assert.equal(textOf(findByTestId(tree, 'notify-copy-pwa')).trim(), TEXT.zh.notifyCopyPwaUrl, 'must not show false-positive Copied when clipboard unavailable');
      assert.match(textOf(findByTestId(tree, 'notify-notice')), /手动复制/);

      // Open New Channel form -> check zh-CN options & wide webhook field
      findByTestId(tree, 'notify-new-channel').props.onClick();
      R.reset();
      tree = NotifyTab({ t: TEXT.zh, run: (_k, fn) => fn(), busy: null });
      const kindSelect = findByTestId(tree, 'notify-channel-kind');
      assert.match(textOf(kindSelect), /飞书 \/ Lark/);
      assert.match(textOf(kindSelect), /钉钉/);
      assert.match(textOf(kindSelect), /通用 Webhook/);
      const form = findByTestId(tree, 'notify-channel-form');
      const formJson = JSON.stringify(form);
      assert.match(formJson, /"className":"as-field as-wide".*notify-webhook-url/);
    } finally {
      if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
      else delete globalThis.navigator;
    }
  });

  it('styles.css wraps responsive Studio tabs under 820px so all 7 tabs stay visible on Tablet & Mobile', () => {
    const css = fs.readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
    assert.match(css, /@container \(max-width:820px\)\{[\s\S]*\.as-tabs\{[^}]*flex-wrap:wrap/);
  });
});
