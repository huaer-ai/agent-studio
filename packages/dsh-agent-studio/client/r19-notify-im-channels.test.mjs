import test from 'node:test';
import assert from 'node:assert/strict';
import { createNotifyTab } from './notify-tab.mjs';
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
  const Badge = ({ state, label }) => React.createElement('span', { 'data-state': state, 'data-testid': `badge-${state}` }, label);
  const Field = ({ label, children }) => React.createElement('label', null, label, ...children);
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

test('NotifyTab localizes enabled/active badges, shows Mode 7B missing-field hint & uses inline 2-click delete', async () => {
  const calls = [];
  const h = makeHarness();
  const NotifyTab = createNotifyTab({
    ...h,
    call: async (method, payload) => {
      calls.push({ method, payload });
      if (method === 'notify.push.list') return [{ sub_id: 'sub1', label: 'iPhone', state: 'active', endpoint: 'https://push.example/1' }];
      if (method === 'notify.channel.list') {
        return [{
          channel_id: 'ch1', name: 'feishu-ops', kind: 'feishu', state: 'enabled',
          callback_mode: 'interactive_callback', config: { commands_enabled: true },
        }];
      }
      if (method === 'notify.vapid_public_key') return { public_key: 'BTestKey' };
      return {};
    },
  });

  const run = (_k, fn) => fn();
  h.render(NotifyTab, { t: TEXT.zh, run, busy: null });
  await new Promise(r => setTimeout(r, 0));
  let tree = h.render(NotifyTab, { t: TEXT.zh, run, busy: null });

  // Enabled channel badge & active push badge must be localized in ZH
  assert.equal(textOf(findByTestId(tree, 'badge-enabled')), '已启用');
  assert.equal(textOf(findByTestId(tree, 'badge-active')), '运行中');

  // Mode 7B callback URL uses break-all & copy button testId
  const chRow = findByTestId(tree, 'notify-channel-row');
  const codeEl = findAll(chRow, n => n.type === 'code')[0];
  assert.equal(codeEl.props.style?.wordBreak, 'break-all');
  assert.ok(findByTestId(chRow, 'notify-channel-copy-cb-ch1'));

  // Inline 2-click remove for channel AND push without calling globalThis.confirm
  let confirmCalled = false;
  const origConfirm = globalThis.confirm;
  globalThis.confirm = () => { confirmCalled = true; return true; };
  try {
    findByTestId(tree, 'notify-channel-remove-ch1').props.onClick();
    tree = h.render(NotifyTab, { t: TEXT.zh, run, busy: null });
    assert.equal(confirmCalled, false);
    assert.ok(findByTestId(tree, 'notify-channel-remove-confirm-ch1'));
    findByTestId(tree, 'notify-channel-remove-cancel-ch1').props.onClick();
    tree = h.render(NotifyTab, { t: TEXT.zh, run, busy: null });
    assert.equal(findByTestId(tree, 'notify-channel-remove-confirm-ch1'), null);

    findByTestId(tree, 'notify-channel-remove-ch1').props.onClick();
    tree = h.render(NotifyTab, { t: TEXT.zh, run, busy: null });
    await findByTestId(tree, 'notify-channel-remove-confirm-ch1').props.onClick();
    assert.equal(confirmCalled, false);
    assert.equal(calls.filter(c => c.method === 'notify.channel.remove').length, 1);

    findByTestId(tree, 'notify-push-revoke-sub1').props.onClick();
    tree = h.render(NotifyTab, { t: TEXT.zh, run, busy: null });
    assert.ok(findByTestId(tree, 'notify-push-revoke-confirm-sub1'));
    await findByTestId(tree, 'notify-push-revoke-confirm-sub1').props.onClick();
    assert.equal(confirmCalled, false);
    assert.equal(calls.filter(c => c.method === 'notify.push.unsubscribe').length, 1);
  } finally {
    globalThis.confirm = origConfirm;
  }

  // Open new channel form -> shows missing-name hint, then Mode 7B missing-fields hint, then clears when complete
  findByTestId(tree, 'notify-new-channel').props.onClick();
  tree = h.render(NotifyTab, { t: TEXT.zh, run, busy: null });
  assert.match(textOf(findByTestId(tree, 'notify-form-missing')), /请填写通道名称/);

  findByTestId(tree, 'notify-channel-name').props.onChange('my-bot');
  findByTestId(tree, 'notify-callback-mode').props.onChange({ target: { value: 'interactive_callback' } });
  tree = h.render(NotifyTab, { t: TEXT.zh, run, busy: null });
  assert.match(textOf(findByTestId(tree, 'notify-form-missing')), /Mode 7B 需填写回调验签/);

  findByTestId(tree, 'notify-signing-ref').props.onChange('AGENT_STUDIO_FEISHU_SIGN_KEY');
  findByTestId(tree, 'notify-allowed-users').props.onChange('ou_owner');
  tree = h.render(NotifyTab, { t: TEXT.zh, run, busy: null });
  assert.equal(findByTestId(tree, 'notify-form-missing'), null);
});
