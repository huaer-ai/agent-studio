// Round 24 regression tests: EgressGatewayCard host-switch reset & proxy validation/shortcuts,
// ProfilesTab Clone/malformed-import/Ctrl+S/Enter credential save, SecretRefInput rule hint & Enter save,
// and HostSyncFeedback dismiss button.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createEgressGatewayCard } from './egress-denied-card.mjs';
import { createProfilesTab } from './profiles-tab.mjs';
import { createSecretRefInput } from './secret-input.mjs';
import { createHostSyncFeedback } from './host-sync-feedback.mjs';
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
  const Button = ({ label, onClick, disabled, testId, variant, pressed, title, submit, danger, ariaLabel }) =>
    React.createElement('button', { type: submit ? 'submit' : 'button', disabled, onClick, title, 'aria-label': ariaLabel, 'data-testid': testId, 'data-variant': variant, 'data-danger': danger ? 'true' : undefined, 'aria-pressed': pressed === undefined ? undefined : String(pressed) }, label);
  const Badge = ({ label }) => React.createElement('span', null, label);
  const Problem = ({ error, testId }) => React.createElement('div', { 'data-testid': testId }, error?.message || String(error));
  const Field = ({ label, help, children }) => React.createElement('div', null, label, children, help);
  const TextInput = ({ value, onChange, testId, placeholder }) => React.createElement('input', { value, placeholder, 'data-testid': testId, onChange: e => onChange(e.target.value) });
  const Menu = ({ items, testId }) => React.createElement('div', { 'data-testid': testId }, ...items.map(it => React.createElement('button', { key: it.testId, onClick: it.onClick, 'data-testid': it.testId }, it.label)));
  const Empty = ({ text }) => React.createElement('div', null, text);
  const SectionHead = ({ title, children }) => React.createElement('div', null, title, children);
  return { React, expand, unmount, Button, Badge, Problem, Field, TextInput, Menu, Empty, SectionHead };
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

test('R24: EgressGatewayCard shows invalid proxy URL hint, handles Enter/Escape, dismissible notice, and resets state on hostId switch', async () => {
  const h = createHarness();
  const zh = getDict('zh-CN');
  const updates = [];
  const EgressCard = createEgressGatewayCard({
    React: h.React, Badge: h.Badge, Button: h.Button, Problem: h.Problem,
    call: async (method, payload) => {
      updates.push([method, payload]);
      return { host_sync: { synced: ['h1'] } };
    },
  });

  const profile = { profile_id: 'p1', digest: 'd1', content: { egress_rules: [{ match: '*', action: 'deny' }] } };
  const st = { listening: true, rules_count: 1, proxied_count: 0, denied_count: 1, recent_denied: [{ host: 'api.example.com', reason: 'denied', count: 2 }] };

  let tree = h.expand(h.React.createElement(EgressCard, { t: zh, hostId: 'h1', hostLabel: 'rb-1', profile, st }));
  // Click Via Proxy (no detected proxy -> opens inline proxy URL form)
  find(tree, n => n.props?.['data-testid'] === 'egress-allow-proxy-api.example.com').props.onClick();
  tree = h.expand(h.React.createElement(EgressCard, { t: zh, hostId: 'h1', hostLabel: 'rb-1', profile, st }));
  assert.ok(find(tree, n => n.props?.['data-testid'] === 'egress-proxy-form-api.example.com'));

  // Enter invalid URL with embedded credentials -> shows localized inline alert
  find(tree, n => n.props?.['data-testid'] === 'egress-proxy-input-api.example.com').props.onChange({ target: { value: 'http://user:pass@proxy:3128' } });
  tree = h.expand(h.React.createElement(EgressCard, { t: zh, hostId: 'h1', hostLabel: 'rb-1', profile, st }));
  assert.match(textOf(find(tree, n => n.props?.['data-testid'] === 'egress-proxy-invalid-api.example.com')), /账号密码/);

  // Escape closes proxy form
  find(tree, n => n.props?.['data-testid'] === 'egress-proxy-input-api.example.com').props.onKeyDown({ key: 'Escape', preventDefault() {} });
  tree = h.expand(h.React.createElement(EgressCard, { t: zh, hostId: 'h1', hostLabel: 'rb-1', profile, st }));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'egress-proxy-form-api.example.com'), null);

  // Reopen, enter valid proxy URL and press Enter -> calls profile.update and shows dismissible notice
  find(tree, n => n.props?.['data-testid'] === 'egress-allow-proxy-api.example.com').props.onClick();
  tree = h.expand(h.React.createElement(EgressCard, { t: zh, hostId: 'h1', hostLabel: 'rb-1', profile, st }));
  find(tree, n => n.props?.['data-testid'] === 'egress-proxy-input-api.example.com').props.onChange({ target: { value: 'http://127.0.0.1:8080' } });
  tree = h.expand(h.React.createElement(EgressCard, { t: zh, hostId: 'h1', hostLabel: 'rb-1', profile, st }));
  find(tree, n => n.props?.['data-testid'] === 'egress-proxy-input-api.example.com').props.onKeyDown({ key: 'Enter', preventDefault() {} });
  await flush();
  tree = h.expand(h.React.createElement(EgressCard, { t: zh, hostId: 'h1', hostLabel: 'rb-1', profile, st }));
  assert.equal(updates.length, 1);
  assert.ok(find(tree, n => n.props?.['data-testid'] === 'egress-allow-notice'));

  // Switching hostId resets notice cleanly
  tree = h.expand(h.React.createElement(EgressCard, { t: zh, hostId: 'h2', hostLabel: 'rb-2', profile, st }));
  tree = h.expand(h.React.createElement(EgressCard, { t: zh, hostId: 'h2', hostLabel: 'rb-2', profile, st }));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'egress-allow-notice'), null);
  h.unmount();
});

test('R24: ProfilesTab supports Clone as new, tagged invalid-json import errors, and SecretRefInput rule hint + Enter save + sync report dismiss', async () => {
  const h = createHarness();
  const zh = getDict('zh-CN');
  let capturedRunErr = null;
  const credCalls = [];
  const call = async (method, payload) => {
    if (method === 'profile.check') return { credentials: [{ ref: 'AGENT_STUDIO_API_KEY', configured: false }] };
    if (method === 'credential.set') { credCalls.push(payload); return { ok: true }; }
    if (method === 'profile.update') return { host_sync: { hosts: [{ host_id: 'h1', status: 'synced' }] } };
    return {};
  };

  // 1) ProfilesTab Clone + Malformed JSON import error code
  const ProfilesTab = createProfilesTab({
    React: h.React, call, Button: h.Button, Field: h.Field, TextInput: h.TextInput,
    Problem: h.Problem, Menu: h.Menu, Empty: h.Empty, SectionHead: h.SectionHead,
  });
  const data = {
    loaded: true, hosts: [{ host_id: 'h1', name: 'rb-arm64' }], egress: {}, stale: {},
    profiles: [{ profile_id: 'p1', name: 'rb-default', digest: 'abc12345', hosts: ['h1'], content: { sandbox_spec: { cpus: 4 } } }],
  };
  const run = async (_name, fn) => { try { await fn(); } catch (err) { capturedRunErr = err; } };
  let tree = h.expand(h.React.createElement(ProfilesTab, { t: zh, data, hostName: () => 'rb-arm64', run, busy: null, load: async () => {} }));

  // Malformed JSON file upload throws error with code='invalid-json'
  const fileInput = find(tree, n => n.props?.['data-testid'] === 'profile-import-file');
  fileInput.props.onChange({ target: { value: 'bad.json', files: [{ text: async () => '{bad json' }] } });
  await flush();
  assert.equal(capturedRunErr?.code, 'invalid-json', 'Malformed import file must attach code="invalid-json"');

  // Clone opens NewProfile pre-seeded with rb-default-copy and original JSON content
  find(tree, n => n.props?.['data-testid'] === 'profile-clone').props.onClick();
  tree = h.expand(h.React.createElement(ProfilesTab, { t: zh, data, hostName: () => 'rb-arm64', run, busy: null, load: async () => {} }));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'profile-name').props.value, 'rb-default-copy');
  assert.match(find(tree, n => n.props?.['data-testid'] === 'new-profile-content').props.value, /"cpus": 4/);

  // 2) SecretRefInput invalid ref hint + Enter-to-save + reset savedMsg when refName changes
  const SecretRefInput = createSecretRefInput({ React: h.React, call, Button: h.Button });
  let sTree = h.expand(h.React.createElement(SecretRefInput, { t: zh, refName: 'bad_ref', value: 'sec-1', onChangeRef() {}, onChangeValue() {}, testIdPrefix: 'mysec' }));
  assert.match(textOf(find(sTree, n => n.props?.['data-testid'] === 'mysec-ref-invalid')), /AGENT_STUDIO_/);

  sTree = h.expand(h.React.createElement(SecretRefInput, { t: zh, refName: 'AGENT_STUDIO_GOOD', value: 'sec-1', onChangeRef() {}, onChangeValue() {}, testIdPrefix: 'mysec' }));
  find(sTree, n => n.props?.['data-testid'] === 'mysec-value').props.onKeyDown({ key: 'Enter', preventDefault() {} });
  await flush();
  assert.equal(credCalls.length, 1);
  assert.equal(credCalls[0].ref, 'AGENT_STUDIO_GOOD');
  sTree = h.expand(h.React.createElement(SecretRefInput, { t: zh, refName: 'AGENT_STUDIO_GOOD', value: '', onChangeRef() {}, onChangeValue() {}, testIdPrefix: 'mysec' }));
  assert.ok(find(sTree, n => n.props?.['data-testid'] === 'mysec-saved'));
  // Changing refName clears saved banner
  sTree = h.expand(h.React.createElement(SecretRefInput, { t: zh, refName: 'AGENT_STUDIO_OTHER', value: '', onChangeRef() {}, onChangeValue() {}, testIdPrefix: 'mysec' }));
  sTree = h.expand(h.React.createElement(SecretRefInput, { t: zh, refName: 'AGENT_STUDIO_OTHER', value: '', onChangeRef() {}, onChangeValue() {}, testIdPrefix: 'mysec' }));
  assert.equal(find(sTree, n => n.props?.['data-testid'] === 'mysec-saved'), null);

  // 3) HostSyncFeedback dismisses profile-sync-report cleanly
  const useHostSyncFeedback = createHostSyncFeedback({ React: h.React, call, Button: h.Button });
  let syncApi = null;
  function SyncProbe() {
    syncApi = useHostSyncFeedback({ t: zh, run, busy: null, onDone: async () => {}, hostName: () => 'rb-arm64' });
    return syncApi.feedback;
  }
  h.expand(h.React.createElement(SyncProbe, {}));
  await syncApi.callWithFeedback('profile.update', {});
  let syncTree = h.expand(h.React.createElement(SyncProbe, {}));
  assert.ok(find(syncTree, n => n.props?.['data-testid'] === 'profile-sync-report'));
  find(syncTree, n => n.props?.['data-testid'] === 'profile-sync-dismiss').props.onClick();
  syncTree = h.expand(h.React.createElement(SyncProbe, {}));
  assert.equal(find(syncTree, n => n.props?.['data-testid'] === 'profile-sync-report'), null);
  h.unmount();
});
