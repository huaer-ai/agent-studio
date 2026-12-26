// Round 26 regression tests: CockpitModelPicker effort localization & query reset,
// CockpitContextMeter error tone/a11y/session reset, SidebarSessionBadge ZH tooltips,
// and AutopilotTab non-colliding sibling form key.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createCockpitModelPicker } from './cockpit-picker.mjs';
import { createCockpitContextMeter } from './cockpit-context-meter.mjs';
import { createSidebarSessionBadge } from './sidebar-session-badge.mjs';
import { createAutopilotTab } from './autopilot-tab.mjs';
import { dictionary } from './i18n.mjs';

function createHarness() {
  let active = null;
  const instances = new Map();
  const isSameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  function getInst(key) {
    let inst = instances.get(key);
    if (!inst) {
      inst = { states: [], refs: [], effects: [], cleanups: [], idx: 0, refIdx: 0, effIdx: 0, pending: [] };
      instances.set(key, inst);
    }
    return inst;
  }
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true) };
    },
    useState(init) {
      const inst = active;
      const i = inst.idx++;
      if (!(i in inst.states)) inst.states[i] = typeof init === 'function' ? init() : init;
      return [inst.states[i], next => { inst.states[i] = typeof next === 'function' ? next(inst.states[i]) : next; }];
    },
    useRef(init) {
      const inst = active;
      const i = inst.refIdx++;
      if (!(i in inst.refs)) inst.refs[i] = { current: init };
      return inst.refs[i];
    },
    useCallback(fn) { return fn; },
    useEffect(fn, deps) {
      const inst = active;
      const i = inst.effIdx++;
      const prev = inst.effects[i];
      if (!prev || !deps || !isSameDeps(prev.deps, deps)) {
        inst.effects[i] = { deps };
        inst.pending.push({ i, fn });
      }
    },
  };
  function expand(node, pathKey = 'root') {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((n, i) => expand(n, `${pathKey}[${i}]`));
    if (node.type === React.Fragment) return expand(node.children, `${pathKey}.frag`);
    if (typeof node.type === 'function') {
      const compKey = `${pathKey}:${node.type.name || 'anon'}:${node.props?.key ?? ''}`;
      const inst = getInst(compKey);
      inst.idx = 0; inst.refIdx = 0; inst.effIdx = 0; inst.pending = [];
      const prev = active;
      active = inst;
      let out;
      try { out = node.type({ ...node.props, children: node.children }); }
      finally { active = prev; }
      for (const p of inst.pending) {
        if (typeof inst.cleanups[p.i] === 'function') inst.cleanups[p.i]();
        const ret = p.fn();
        inst.cleanups[p.i] = typeof ret === 'function' ? ret : null;
      }
      return expand(out, compKey);
    }
    return { ...node, children: node.children.map((c, i) => expand(c, `${pathKey}.${String(node.type)}[${i}]`)) };
  }
  function unmount() {
    for (const inst of instances.values()) {
      for (const c of inst.cleanups) { if (typeof c === 'function') c(); }
      inst.cleanups = [];
    }
    instances.clear();
  }
  const Button = ({ label, onClick, disabled, testId, variant, pressed, title, submit, ariaLabel }) =>
    React.createElement('button', { type: submit ? 'submit' : 'button', disabled, onClick, title, 'aria-label': ariaLabel, 'data-testid': testId, 'data-variant': variant, 'aria-pressed': pressed === undefined ? undefined : String(pressed) }, label);
  const Badge = ({ label }) => React.createElement('span', null, label);
  const Problem = ({ error, testId }) => React.createElement('div', { 'data-testid': testId }, error?.message || String(error));
  const Field = ({ label, children }) => React.createElement('div', null, label, children);
  const TextInput = ({ value, onChange, testId }) => React.createElement('input', { value, 'data-testid': testId, onChange: e => onChange(e.target.value) });
  const Empty = ({ text }) => React.createElement('div', null, text);
  const SectionHead = ({ title, children }) => React.createElement('div', null, title, children);
  return { React, expand, unmount, Button, Badge, Problem, Field, TextInput, Empty, SectionHead };
}

function find(node, pred) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) { for (const x of node) { const r = find(x, pred); if (r) return r; } return null; }
  if (pred(node)) return node;
  if (Array.isArray(node.children)) { for (const c of node.children) { const r = find(c, pred); if (r) return r; } }
  return null;
}

function textOf(node) {
  if (node == null) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return Array.isArray(node.children) ? node.children.map(textOf).join('') : '';
}

async function withLang(lang, fn) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { language: lang }, configurable: true });
  try { return await fn(); }
  finally {
    if (prev) Object.defineProperty(globalThis, 'navigator', prev);
    else delete globalThis.navigator;
  }
}

const flush = () => new Promise(r => setTimeout(r, 15));

test('R26: CockpitModelPicker localizes thinking efforts in ZH and clears search query on close', async () => {
  const h = createHarness();
  const zh = await withLang('zh-CN', () => dictionary());
  const Picker = createCockpitModelPicker({ React: h.React, call: async () => ({}), Button: h.Button });
  const rich = {
    session_policy: { backend: 'opencode', model: 'm1', reasoning_effort: '', permission_mode: 'auto_edit' },
    code_agents: [{
      id: 'opencode', name: 'OpenCode', icon: '▣', ready: true,
      models: [{ id: 'm1', label: 'DeepSeek', reasoningEfforts: ['low', 'medium', 'high', 'max'] }],
    }],
  };

  let tree = h.expand(h.React.createElement(Picker, { t: zh, sessionId: 's1', rich }));
  const toggle = find(tree, n => n.props?.['data-testid'] === 'cockpit-model-picker-toggle');
  assert.equal(toggle.props['aria-haspopup'], 'dialog');
  toggle.props.onClick();
  tree = h.expand(h.React.createElement(Picker, { t: zh, sessionId: 's1', rich }));

  assert.match(textOf(find(tree, n => n.props?.['data-testid'] === 'picker-effort-auto')), /自动/);
  assert.match(textOf(find(tree, n => n.props?.['data-testid'] === 'picker-effort-low')), /低/);
  assert.match(textOf(find(tree, n => n.props?.['data-testid'] === 'picker-effort-high')), /高/);
  assert.match(textOf(find(tree, n => n.props?.['data-testid'] === 'picker-effort-max')), /极高/);

  // Type query, close picker, reopen -> query must be reset to empty
  find(tree, n => n.props?.['data-testid'] === 'picker-model-search').props.onChange({ target: { value: 'xyz' } });
  tree = h.expand(h.React.createElement(Picker, { t: zh, sessionId: 's1', rich }));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'picker-model-search').props.value, 'xyz');
  find(tree, n => n.props?.['data-testid'] === 'cockpit-model-picker-toggle').props.onClick();
  tree = h.expand(h.React.createElement(Picker, { t: zh, sessionId: 's1', rich }));
  find(tree, n => n.props?.['data-testid'] === 'cockpit-model-picker-toggle').props.onClick();
  tree = h.expand(h.React.createElement(Picker, { t: zh, sessionId: 's1', rich }));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'picker-model-search').props.value, '');
  h.unmount();
});

test('R26: CockpitContextMeter renders errors in danger tone with role=alert, adds pin aria-label/aria-pressed, and closes on sessionId change', async () => {
  const h = createHarness();
  const zh = await withLang('zh-CN', () => dictionary());
  const Meter = createCockpitContextMeter({ React: h.React, call: async () => ({ pinned: true }), Button: h.Button });

  let tree = h.expand(h.React.createElement(Meter, {
    t: zh, sessionId: 's1', meter: { used_tokens: 1000, context_window: 100000 }, pinned: false,
    onCompact: async () => { throw new Error('compact boom'); },
  }));
  const pinBtn = find(tree, n => n.props?.['data-testid'] === 'cockpit-pin-session');
  assert.ok(pinBtn.props['aria-label'], 'Pin button must expose aria-label');
  assert.equal(pinBtn.props['aria-pressed'], 'false');

  const meterBtn = find(tree, n => n.props?.['data-testid'] === 'cockpit-context-meter');
  assert.equal(meterBtn.props['aria-haspopup'], 'dialog');
  meterBtn.props.onClick();
  tree = h.expand(h.React.createElement(Meter, {
    t: zh, sessionId: 's1', meter: { used_tokens: 1000, context_window: 100000 }, pinned: false,
    onCompact: async () => { throw new Error('compact boom'); },
  }));

  find(tree, n => n.props?.['data-testid'] === 'cockpit-compact-btn').props.onClick();
  await flush();
  tree = h.expand(h.React.createElement(Meter, {
    t: zh, sessionId: 's1', meter: { used_tokens: 1000, context_window: 100000 }, pinned: false,
    onCompact: async () => { throw new Error('compact boom'); },
  }));
  const note = find(tree, n => n.props?.['data-testid'] === 'cockpit-context-note');
  assert.equal(note.props.role, 'alert');
  assert.equal(note.props['data-tone'], 'bad');
  assert.equal(note.props.style.color, 'var(--as-danger)');

  // Switching session closes popover & clears error note
  tree = h.expand(h.React.createElement(Meter, { t: zh, sessionId: 's2', meter: { used_tokens: 0, context_window: 100000 }, pinned: false }));
  tree = h.expand(h.React.createElement(Meter, { t: zh, sessionId: 's2', meter: { used_tokens: 0, context_window: 100000 }, pinned: false }));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'cockpit-context-popover'), null);
  h.unmount();
});

test('R26: SidebarSessionBadge localizes tooltips in ZH and AutopilotTab avoids sibling key collision with rule_id', async () => {
  const h = createHarness();
  const BadgeComp = createSidebarSessionBadge({
    React: h.React,
    readTimeoutMs: 2000,
    useGlobalEvents: () => ({ mode: 'live', lastEventAt: 1, resyncSeq: 0, pendingApprovals: [] }),
    getDshWorkspaces: () => ({ list: { getSnapshot: () => ({ items: [{ workspaceId: 'dsh-w1', sessionIds: ['s1'] }] }) } }),
    call: async method => {
      if (method === 'host.list') return [{ host_id: 'h1', name: 'rb-arm64', state: 'ready', daemon_online: true }];
      if (method === 'workspace.list') return [{ workspace_id: 'w1', dsh_workspace_id: 'dsh-w1', host_id: 'h1', kind: 'sandbox', remote_root: '/srv', connection: { state: 'connected' } }];
      if (method === 'agent.list') return { runs: [] };
      if (method === 'agent.history') return { runs: [{ session_id: 's1', state: 'completed', read: false }] };
      if (method === 'session.search') return { sessions: [] };
      return {};
    },
  });
  await withLang('zh-CN', async () => {
    h.expand(h.React.createElement(BadgeComp, { sessionId: 's1' }));
    await flush();
    const tree = h.expand(h.React.createElement(BadgeComp, { sessionId: 's1' }));
    const badge = find(tree, n => n.props?.['data-testid'] === 'studio-sidebar-session-badge');
    assert.match(badge.props.title, /^沙箱 · rb-arm64:\/srv · 已完成（未读）$/);
  });

  // Verify AutopilotTab sibling keys in the raw root element children NEVER collide when editing a rule!
  const zh = await withLang('zh-CN', () => dictionary());
  const rules = [{ rule_id: 'ap-dup', name: 'R1', state: 'enabled', trigger_kind: 'manual', template_kind: 'single_sandbox' }];
  const AutopilotTab = createAutopilotTab({
    React: h.React, Badge: h.Badge, Button: h.Button, Field: h.Field, TextInput: h.TextInput,
    Problem: h.Problem, Empty: h.Empty, SectionHead: h.SectionHead,
    call: async m => (m === 'autopilot.list' ? rules : m === 'autopilot.runs' ? [] : {}),
  });
  h.expand(h.React.createElement(AutopilotTab, { t: zh, data: { workspaces: [], profiles: [] }, run: async (_k, f) => f(), busy: null }));
  await flush();
  let apTree = h.expand(h.React.createElement(AutopilotTab, { t: zh, data: { workspaces: [], profiles: [] }, run: async (_k, f) => f(), busy: null }));
  find(apTree, n => n.props?.['data-testid'] === 'autopilot-edit-ap-dup').props.onClick();
  apTree = h.expand(h.React.createElement(AutopilotTab, { t: zh, data: { workspaces: [], profiles: [] }, run: async (_k, f) => f(), busy: null }));
  const keys = apTree.children.map(c => c?.props?.key).filter(Boolean);
  assert.equal(new Set(keys).size, keys.length, `Sibling keys under autopilot-tab must be unique, got: ${JSON.stringify(keys)}`);
  h.unmount();
});
