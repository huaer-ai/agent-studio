// Round 25 regression tests: Autopilot rule lifecycle — form key isolation (Edit -> New / Edit B),
// single Webhook secret ref input, numeric bounds & ref validation, dismissible notice, rule names on runs & localized log replay.
import assert from 'node:assert/strict';
import test from 'node:test';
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
  const Button = ({ label, onClick, disabled, testId, variant, title, submit, ariaLabel }) =>
    React.createElement('button', { type: submit ? 'submit' : 'button', disabled, onClick, title, 'aria-label': ariaLabel, 'data-testid': testId, 'data-variant': variant }, label);
  const Badge = ({ label }) => React.createElement('span', null, label);
  const Problem = ({ error, testId }) => React.createElement('div', { 'data-testid': testId }, error?.message || String(error));
  const Field = ({ label, children }) => React.createElement('div', null, label, children);
  const TextInput = ({ value, onChange, testId, placeholder }) => React.createElement('input', { value, placeholder, 'data-testid': testId, onChange: e => onChange(e.target.value) });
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

function getDict(lang) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { language: lang }, configurable: true });
  try { return dictionary(); }
  finally {
    if (prev) Object.defineProperty(globalThis, 'navigator', prev);
    else delete globalThis.navigator;
  }
}

const flush = () => new Promise(r => setTimeout(r, 15));

test('R25: AutopilotTab resets form on Edit->New/Edit-other via key, removes duplicate webhook ref box, validates numeric bounds, and shows rule name + localized empty log', async () => {
  const h = createHarness();
  const zh = getDict('zh-CN');
  const rules = [
    { rule_id: 'ap-1', name: 'Rule Alpha', state: 'enabled', trigger_kind: 'manual', template_kind: 'single_sandbox', approval_timeout_sec: 300, daily_run_cap: 10, max_concurrent_runs: 1 },
    { rule_id: 'ap-2', name: 'Rule Beta', state: 'paused', trigger_kind: 'webhook', webhook_provider: 'github', webhook_secret_ref: 'AGENT_STUDIO_WH_2', template_kind: 'single_sandbox', approval_timeout_sec: 300, daily_run_cap: 10, max_concurrent_runs: 1 },
  ];
  const runs = [
    { ap_run_id: 'apr-1', rule_id: 'ap-1', state: 'completed', trigger_kind: 'manual', trigger_key: 'manual:1', coder_run_id: 'run-c1' },
  ];
  const AutopilotTab = createAutopilotTab({
    React: h.React, Badge: h.Badge, Button: h.Button, Field: h.Field, TextInput: h.TextInput,
    Problem: h.Problem, Empty: h.Empty, SectionHead: h.SectionHead,
    call: async method => {
      if (method === 'autopilot.list') return rules;
      if (method === 'autopilot.runs') return runs;
      if (method === 'autopilot.trigger') return { ap_run_id: 'apr-2' };
      if (method === 'agent.replay') return { events: [] };
      if (method === 'credential.describe') return {};
      return {};
    },
  });

  const data = { workspaces: [{ workspace_id: 'ws-sb', name: 'sb', kind: 'sandbox', state: 'ready', remote_root: '/srv' }], profiles: [] };
  const run = async (_k, fn) => fn();
  h.expand(h.React.createElement(AutopilotTab, { t: zh, data, run, busy: null }));
  await flush();
  let tree = h.expand(h.React.createElement(AutopilotTab, { t: zh, data, run, busy: null }));

  // 1) Run row shows resolved rule name + paused rule trigger exposes tooltip
  assert.equal(textOf(find(tree, n => n.props?.['data-testid'] === 'autopilot-run-rule-apr-1')), 'Rule Alpha');
  const pausedTrig = find(tree, n => n.props?.['data-testid'] === 'autopilot-trigger-ap-2');
  assert.equal(pausedTrig.props.disabled, true);
  assert.match(pausedTrig.props.title, /已暂停/);

  // 2) Log replay localizes empty events in ZH
  find(tree, n => n.props?.['data-testid'] === 'autopilot-log-apr-1').props.onClick();
  await flush();
  tree = h.expand(h.React.createElement(AutopilotTab, { t: zh, data, run, busy: null }));
  assert.match(textOf(find(tree, n => n.props?.['data-testid'] === 'autopilot-log-view-apr-1')), /暂无日志事件/);

  // 3) Trigger produces dismissible notice
  find(tree, n => n.props?.['data-testid'] === 'autopilot-trigger-ap-1').props.onClick();
  await flush();
  tree = h.expand(h.React.createElement(AutopilotTab, { t: zh, data, run, busy: null }));
  assert.ok(find(tree, n => n.props?.['data-testid'] === 'autopilot-notice'));
  find(tree, n => n.props?.['data-testid'] === 'autopilot-notice-dismiss').props.onClick();
  tree = h.expand(h.React.createElement(AutopilotTab, { t: zh, data, run, busy: null }));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'autopilot-notice'), null);

  // 4) Edit Rule Alpha -> switch to Edit Rule Beta -> switch to New Rule: each gets fresh form state!
  find(tree, n => n.props?.['data-testid'] === 'autopilot-edit-ap-1').props.onClick();
  tree = h.expand(h.React.createElement(AutopilotTab, { t: zh, data, run, busy: null }));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'autopilot-name').props.value, 'Rule Alpha');

  find(tree, n => n.props?.['data-testid'] === 'autopilot-edit-ap-2').props.onClick();
  tree = h.expand(h.React.createElement(AutopilotTab, { t: zh, data, run, busy: null }));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'autopilot-name').props.value, 'Rule Beta');
  // Webhook form has NO duplicate editable ref box inside SecretRefInput
  assert.ok(find(tree, n => n.props?.['data-testid'] === 'autopilot-webhook-secret'));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'autopilot-webhook-inline-secret-ref'), null);

  // Invalid numeric bound disables Save and displays localized bounds guidance
  find(tree, n => n.props?.['data-testid'] === 'autopilot-timeout').props.onChange({ target: { value: '5' } });
  tree = h.expand(h.React.createElement(AutopilotTab, { t: zh, data, run, busy: null }));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'autopilot-save').props.disabled, true);
  assert.match(textOf(find(tree, n => n.props?.['data-testid'] === 'autopilot-form-missing')), /30–3600/);

  // Clicking New Rule clears form to empty name (no stale Rule Beta!)
  find(tree, n => n.props?.['data-testid'] === 'autopilot-new').props.onClick();
  tree = h.expand(h.React.createElement(AutopilotTab, { t: zh, data, run, busy: null }));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'autopilot-name').props.value, '');
  h.unmount();
});
