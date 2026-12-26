import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createAutopilotTab } from './autopilot-tab.mjs';
import { TEXT } from './i18n.mjs';

function makeHarness() {
  const byComp = new Map();
  let curComp = null;
  let stateIdx = 0;
  let effectIdx = 0;
  let refIdx = 0;
  const pendingEffects = [];

  const getStore = comp => {
    if (!byComp.has(comp)) byComp.set(comp, { states: [], effects: [], refs: [] });
    return byComp.get(comp);
  };

  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter(x => x !== null && x !== undefined && x !== false) };
    },
    useState(init) {
      const store = getStore(curComp);
      const i = stateIdx++;
      if (!(i in store.states)) store.states[i] = typeof init === 'function' ? init() : init;
      const set = val => { store.states[i] = typeof val === 'function' ? val(store.states[i]) : val; };
      return [store.states[i], set];
    },
    useEffect(fn, deps) {
      const store = getStore(curComp);
      const i = effectIdx++;
      const prev = store.effects[i];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]));
      if (changed) {
        pendingEffects.push(() => {
          prev?.cleanup?.();
          const cleanup = fn();
          store.effects[i] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : null };
        });
      }
    },
    useCallback(fn) { return fn; },
    useRef(init) {
      const store = getStore(curComp);
      const i = refIdx++;
      if (!(i in store.refs)) store.refs[i] = { current: init };
      return store.refs[i];
    },
  };

  const Button = props => React.createElement('button', {
    type: props.submit ? 'submit' : 'button',
    disabled: props.disabled,
    onClick: props.onClick,
    'data-testid': props.testId,
  }, props.label);
  const Badge = ({ state, label }) => React.createElement('span', { 'data-state': state }, label);
  const Field = ({ label, children, wide }) => React.createElement('label', { className: `as-field${wide ? ' as-wide' : ''}` }, label, ...children);
  const TextInput = ({ value, onChange, testId }) => React.createElement('input', { value, onChange, 'data-testid': testId });
  const Problem = ({ error, testId }) => React.createElement('div', { 'data-testid': testId }, String(error));
  const Empty = ({ text }) => React.createElement('div', null, text);
  const SectionHead = ({ title, children = [] }) => React.createElement('div', null, title, ...children);

  const expand = node => {
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      const prevComp = curComp;
      const prevS = stateIdx;
      const prevE = effectIdx;
      const prevR = refIdx;
      curComp = node.type;
      stateIdx = 0;
      effectIdx = 0;
      refIdx = 0;
      const out = node.type({ ...node.props, children: node.children });
      curComp = prevComp;
      stateIdx = prevS;
      effectIdx = prevE;
      refIdx = prevR;
      return expand(out);
    }
    return { ...node, children: (node.children ?? []).map(expand) };
  };

  const render = (Comp, props) => {
    const tree = expand(React.createElement(Comp, props));
    while (pendingEffects.length > 0) pendingEffects.shift()();
    return tree;
  };

  return { React, Button, Badge, Field, TextInput, Problem, Empty, SectionHead, render };
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  for (const ch of node.children ?? []) findAll(ch, pred, out);
  return out;
}

function findByTestId(node, id) {
  return findAll(node, n => n.props?.['data-testid'] === id)[0] ?? null;
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return (node.children ?? []).map(textOf).join('');
}

test('styles.css strips underline on anchor buttons and tightens tablet tab bar', () => {
  const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.as-btn\{[^}]*text-decoration:none/);
  assert.match(css, /@container \(max-width:820px\)\{[\s\S]*\.as-tab\{[^}]*padding:4px 7px/);
});

test('TEXT.en contains zero leaked CJK characters across all string keys and nested dictionaries', () => {
  const leaks = [];
  const walk = (obj, path = '') => {
    if (typeof obj === 'string') {
      if (/[\u4e00-\u9fff]/.test(obj)) leaks.push(`${path}: ${obj}`);
      return;
    }
    if (obj && typeof obj === 'object') {
      for (const [k, v] of Object.entries(obj)) walk(v, path ? `${path}.${k}` : k);
    }
  };
  walk(TEXT.en);
  assert.deepEqual(leaks, []);
});

test('AutopilotTab uses full-width name/workspace fields, inline missing hints, localized run triggers & inline 2-click delete', async () => {
  const calls = [];
  const h = makeHarness();
  const AutopilotTab = createAutopilotTab({
    ...h,
    call: async (method, payload) => {
      calls.push({ method, payload });
      if (method === 'autopilot.list') {
        return [{
          rule_id: 'r1', name: 'wh-nightly', state: 'active', trigger_kind: 'webhook',
          template_kind: 'coder_verifier', consecutive_failures: 0,
        }];
      }
      if (method === 'autopilot.runs') {
        return [{
          ap_run_id: 'apr-1', state: 'completed', trigger_kind: 'webhook', trigger_key: 'gh-push', verdict: 'pass',
        }];
      }
      return {};
    },
  });

  const run = (_k, fn) => fn();
  const data = { workspaces: [{ workspace_id: 'ws-1', name: 'demo', state: 'ready', kind: 'sandbox', remote_root: '/ws' }], profiles: [] };
  h.render(AutopilotTab, { t: TEXT.zh, data, run, busy: null });
  await new Promise(r => setTimeout(r, 0));
  let tree = h.render(AutopilotTab, { t: TEXT.zh, data, run, busy: null });

  // Run row localizes trigger_kind via apTriggers
  assert.match(textOf(findByTestId(tree, 'autopilot-run-row')), /Webhook/);
  // Webhook URL wraps cleanly
  const ruleRow = findByTestId(tree, 'autopilot-rule-row');
  const codeEl = findAll(ruleRow, n => n.type === 'code')[0];
  assert.equal(codeEl.props.style?.wordBreak, 'break-all');
  assert.ok(findByTestId(ruleRow, 'autopilot-copy-wh-r1'));

  // Inline 2-click removal without calling globalThis.confirm
  let confirmCalled = false;
  const origConfirm = globalThis.confirm;
  globalThis.confirm = () => { confirmCalled = true; return true; };
  try {
    findByTestId(tree, 'autopilot-remove-r1').props.onClick();
    tree = h.render(AutopilotTab, { t: TEXT.zh, data, run, busy: null });
    assert.equal(confirmCalled, false);
    assert.ok(findByTestId(tree, 'autopilot-remove-confirm-r1'));
    findByTestId(tree, 'autopilot-remove-cancel-r1').props.onClick();
    tree = h.render(AutopilotTab, { t: TEXT.zh, data, run, busy: null });
    assert.equal(findByTestId(tree, 'autopilot-remove-confirm-r1'), null);

    findByTestId(tree, 'autopilot-remove-r1').props.onClick();
    tree = h.render(AutopilotTab, { t: TEXT.zh, data, run, busy: null });
    await findByTestId(tree, 'autopilot-remove-confirm-r1').props.onClick();
    assert.equal(confirmCalled, false);
    assert.equal(calls.filter(c => c.method === 'autopilot.remove').length, 1);
  } finally {
    globalThis.confirm = origConfirm;
  }

  // Open new rule form -> Rule name & Target workspace are full-width (as-wide) + missing hint transitions cleanly
  findByTestId(tree, 'autopilot-new').props.onClick();
  tree = h.render(AutopilotTab, { t: TEXT.zh, data, run, busy: null });
  const formNode = findByTestId(tree, 'autopilot-form');
  const wideLabels = findAll(formNode, n => n.type === 'label' && n.props?.className === 'as-field as-wide');
  assert.ok(wideLabels.some(lbl => Boolean(findByTestId(lbl, 'autopilot-name'))), 'Rule name should span as-wide');
  assert.ok(wideLabels.some(lbl => Boolean(findByTestId(lbl, 'autopilot-target-env'))), 'Target workspace should span as-wide');
  assert.match(textOf(findByTestId(tree, 'autopilot-form-missing')), /请填写规则名称/);

  findByTestId(tree, 'autopilot-name').props.onChange('nightly-test');
  findByTestId(tree, 'autopilot-trigger-kind').props.onChange({ target: { value: 'webhook' } });
  tree = h.render(AutopilotTab, { t: TEXT.zh, data, run, busy: null });
  assert.match(textOf(findByTestId(tree, 'autopilot-form-missing')), /验签 Webhook 规则需填写密钥凭据引用/);

  findByTestId(tree, 'autopilot-webhook-secret').props.onChange('AGENT_STUDIO_WEBHOOK_SECRET');
  tree = h.render(AutopilotTab, { t: TEXT.zh, data, run, busy: null });
  assert.equal(findByTestId(tree, 'autopilot-form-missing'), null);
});
