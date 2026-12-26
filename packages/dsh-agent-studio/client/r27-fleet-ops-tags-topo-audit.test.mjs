import test from 'node:test';
import assert from 'node:assert/strict';
import { TEXT } from './i18n.mjs';
import { createHostTelemetryBar, createSandboxRebuildDrawer } from './fleet-ops-ui.mjs';
import { createHostsTab } from './hosts-tab.mjs';
import { createHostDiagnoseDrawer } from './host-diagnose.mjs';
import { createTopologySection } from './topology-map.mjs';
import { createOpsAuditPanel } from './ops-audit-panel.mjs';

function makeHarness() {
  const states = [];
  const effects = [];
  const refs = [];
  let cursor = 0;
  let effCursor = 0;
  let refCursor = 0;
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter(x => x !== null && x !== undefined && x !== false) };
    },
    useState(init) {
      const i = cursor++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
    },
    useEffect(fn, deps) {
      const i = effCursor++;
      const prev = effects[i];
      const changed = !prev || !deps || deps.length !== prev.deps?.length || deps.some((d, idx) => !Object.is(d, prev.deps[idx]));
      if (changed) effects[i] = { fn, deps, dirty: true, cleanup: prev?.cleanup };
    },
    useRef(init) {
      const i = refCursor++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
  };
  const render = (Component, props) => {
    cursor = 0;
    effCursor = 0;
    refCursor = 0;
    const expand = node => {
      if (!node || typeof node !== 'object') return node;
      if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }));
      return { ...node, children: (node.children ?? []).map(expand) };
    };
    const tree = expand(React.createElement(Component, props));
    for (const e of effects) {
      if (e?.dirty) {
        e.dirty = false;
        e.cleanup?.();
        const ret = e.fn();
        e.cleanup = typeof ret === 'function' ? ret : undefined;
      }
    }
    return tree;
  };
  return { React, render };
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  for (const c of node.children ?? []) findAll(c, pred, out);
  return out;
}
const byId = (tree, id) => findAll(tree, n => n.props?.['data-testid'] === id)[0] ?? null;
const textOf = node => {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  return (node.children ?? []).map(textOf).join('');
};

function makeControls(React) {
  const h = React.createElement;
  const Button = ({ label, onClick, disabled, testId, submit, ariaLabel, title, pressed }) => h('button', {
    type: submit ? 'submit' : 'button', onClick, disabled, 'data-testid': testId,
    'aria-label': ariaLabel, title, 'aria-pressed': pressed !== undefined ? String(pressed) : undefined,
  }, label);
  const TextInput = ({ value, onChange, testId, ariaLabel, placeholder }) => h('input', {
    value, onChange: e => onChange(e.target.value), 'data-testid': testId, 'aria-label': ariaLabel, placeholder,
  });
  const Problem = ({ error, testId }) => h('div', { 'data-testid': testId, role: 'alert' }, String(error?.message ?? error));
  const Badge = ({ label }) => h('span', null, label);
  const Field = ({ label, children }) => h('label', null, label, children);
  const Menu = ({ testId }) => h('button', { 'data-testid': testId }, '...');
  const Empty = ({ text }) => h('div', null, text);
  const SectionHead = ({ title, children }) => h('div', null, title, children);
  return { Button, TextInput, Problem, Badge, Field, Menu, Empty, SectionHead };
}

const flush = () => new Promise(r => setTimeout(r, 15));

test('R27: SandboxRebuildDrawer guards rebuild with 2-click confirm, dismissible feedback, and workspace switch reset', async () => {
  const { React, render } = makeHarness();
  const { Button, Problem } = makeControls(React);
  const calls = [];
  const call = async (method, payload) => {
    calls.push({ method, payload });
    if (method === 'workspace.sandbox.inspect_image') {
      return { current_image: `img:${payload.workspace_id}`, suggested_image: `img:${payload.workspace_id}` };
    }
    if (method === 'workspace.sandbox.rebuild') return { container_id: 'abcdef1234567890', image: payload.image };
    return {};
  };
  const Drawer = createSandboxRebuildDrawer({ React, call, Button, Problem });
  const t = TEXT.zh;
  let closed = false;
  const ws1 = { workspace_id: 'ws-1', name: 'sb-1', remote_root: '/repo1', container_id: 'cid-1' };
  const ws2 = { workspace_id: 'ws-2', name: 'sb-2', remote_root: '/repo2', container_id: 'cid-2' };

  render(Drawer, { t, workspace: ws1, onClose: () => { closed = true; } });
  await flush();
  let tree = render(Drawer, { t, workspace: ws1, onClose: () => { closed = true; } });
  assert.equal(byId(tree, 'sandbox-rebuild-image-input').props.value, 'img:ws-1');
  assert.ok(byId(tree, 'sandbox-rebuild-image-input').props['aria-label']);

  // 1st submit arms confirmation without invoking rebuild RPC
  const form = findAll(tree, n => n.type === 'form')[0];
  await form.props.onSubmit({ preventDefault() {} });
  tree = render(Drawer, { t, workspace: ws1, onClose: () => { closed = true; } });
  assert.equal(calls.filter(c => c.method === 'workspace.sandbox.rebuild').length, 0);
  assert.ok(byId(tree, 'sandbox-ops-rebuild-confirm'));
  assert.equal(textOf(byId(tree, 'sandbox-ops-rebuild-confirm')), '确认重建？');

  // Escape disarms confirm first (does not close drawer)
  byId(tree, 'sandbox-ops-drawer').props.onKeyDown({ key: 'Escape', stopPropagation() {} });
  tree = render(Drawer, { t, workspace: ws1, onClose: () => { closed = true; } });
  assert.equal(closed, false);
  assert.equal(byId(tree, 'sandbox-ops-rebuild-confirm'), null);

  // Re-arm and confirm rebuild -> calls RPC + shows dismissible feedback
  await findAll(tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
  tree = render(Drawer, { t, workspace: ws1, onClose: () => { closed = true; } });
  await findAll(tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
  await flush();
  tree = render(Drawer, { t, workspace: ws1, onClose: () => { closed = true; } });
  assert.equal(calls.filter(c => c.method === 'workspace.sandbox.rebuild').length, 1);
  assert.ok(byId(tree, 'sandbox-ops-feedback'));
  assert.ok(byId(tree, 'sandbox-ops-feedback-dismiss'));

  // Dismiss feedback
  byId(tree, 'sandbox-ops-feedback-dismiss').props.onClick();
  tree = render(Drawer, { t, workspace: ws1, onClose: () => { closed = true; } });
  assert.equal(byId(tree, 'sandbox-ops-feedback'), null);

  // Switching workspace resets force/confirm/feedback
  byId(tree, 'sandbox-ops-force').props.onChange({ target: { checked: true } });
  render(Drawer, { t, workspace: ws2, onClose: () => { closed = true; } });
  await flush();
  tree = render(Drawer, { t, workspace: ws2, onClose: () => { closed = true; } });
  assert.equal(byId(tree, 'sandbox-ops-force').props.checked, false);
  assert.equal(byId(tree, 'sandbox-rebuild-image-input').props.value, 'img:ws-2');
});

test('R27: HostTelemetryBar localizes cores/daemon and renders dismissible alert upgrade notes', () => {
  const { React, render } = makeHarness();
  const { Button } = makeControls(React);
  const Bar = createHostTelemetryBar({ React, Button });
  const t = TEXT.zh;
  let dismissed = false;
  const host = { host_id: 'h1', name: 'arm64' };
  const telemetry = { online: true, resources: { cores: 4, load1: null }, daemon_version: '', daemon_sha256: '12345678abcd', docker_ready: false };
  const tree = render(Bar, {
    t, host, telemetry, loading: false, upgrading: false,
    upgradeNote: { tone: 'bad', text: 'upgrade failed' },
    onDismissUpgradeNote: () => { dismissed = true; },
  });
  assert.match(textOf(byId(tree, 'host-cpu-arm64')), /4 核/);
  assert.match(textOf(byId(tree, 'host-daemon-version-arm64')), /守护进程/);
  const note = byId(tree, 'host-upgrade-note-arm64');
  assert.equal(note.props.role, 'alert');
  byId(tree, 'host-upgrade-note-dismiss-arm64').props.onClick();
  assert.equal(dismissed, true);
});

test('R27: HostRow tags form supports Enter submit and Escape cancel', async () => {
  const { React, render } = makeHarness();
  const controls = makeControls(React);
  const calls = [];
  const call = async (method, payload) => { calls.push({ method, payload }); return {}; };
  const HostsTab = createHostsTab({
    React, call, parseTags: s => s.split(',').map(x => x.trim()).filter(Boolean),
    ...controls,
  });
  const t = TEXT.zh;
  const data = {
    loaded: true,
    hosts: [{ host_id: 'h1', name: 'arm64', state: 'ready', transport: 'daemon', daemon_online: true, tags: ['linux'], tools: {} }],
    workspaces: [], profiles: [], checks: {}, runs: [], egress: {},
  };
  const props = { t, data, run: async (_k, fn) => fn(), busy: null, load: async () => {}, go: () => {}, openHere: () => {} };
  let tree = render(HostsTab, props);
  byId(tree, 'tags-edit').props.onClick();
  tree = render(HostsTab, props);
  byId(tree, 'tags-input').props.onChange({ target: { value: 'linux, gpu' } });
  tree = render(HostsTab, props);

  // Escape cancels without calling host.tags
  const tagForm = findAll(tree, n => n.type === 'form' && byId(n, 'tags-input'))[0];
  tagForm.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  tree = render(HostsTab, props);
  assert.equal(byId(tree, 'tags-input'), null);
  assert.equal(calls.filter(c => c.method === 'host.tags').length, 0);

  // Reopen, edit, submit via form (Enter)
  byId(tree, 'tags-edit').props.onClick();
  tree = render(HostsTab, props);
  byId(tree, 'tags-input').props.onChange({ target: { value: 'linux, arm64' } });
  tree = render(HostsTab, props);
  const tagForm2 = findAll(tree, n => n.type === 'form' && byId(n, 'tags-input'))[0];
  tagForm2.props.onSubmit({ preventDefault() {} });
  await flush();
  assert.deepEqual(calls.filter(c => c.method === 'host.tags')[0].payload.tags, ['linux', 'arm64']);
});

test('R27: HostDiagnoseDrawer, TopologySection, and OpsAuditPanel handle errors, Escape, and ARIA', async () => {
  const { React, render } = makeHarness();
  const { Button } = makeControls(React);
  const t = TEXT.zh;

  // HostDiagnoseDrawer: clears report on host switch, dismissible error, Escape closes
  let failDiag = true;
  const Diag = createHostDiagnoseDrawer({
    React, Button,
    call: async (_m, p) => {
      if (failDiag) throw new Error(`diag failed ${p.host_id}`);
      return { clis: [], harnesses: [], docker_ready: true, findings: [] };
    },
  });
  let diagClosed = false;
  render(Diag, { t, host: { host_id: 'h1', name: 'n1' }, onClose: () => { diagClosed = true; } });
  await flush();
  let dTree = render(Diag, { t, host: { host_id: 'h1', name: 'n1' }, onClose: () => { diagClosed = true; } });
  assert.ok(byId(dTree, 'host-diagnose-error'));
  byId(dTree, 'host-diagnose-error-dismiss').props.onClick();
  dTree = render(Diag, { t, host: { host_id: 'h1', name: 'n1' }, onClose: () => { diagClosed = true; } });
  assert.equal(byId(dTree, 'host-diagnose-error'), null);
  byId(dTree, 'host-diagnose-drawer').props.onKeyDown({ key: 'Escape', stopPropagation() {} });
  assert.equal(diagClosed, true);

  // TopologySection: localized aria-label, alert probe error with dismiss, zoom ARIA, Escape clears search
  const h2 = makeHarness();
  const c2 = makeControls(h2.React);
  const Topo = createTopologySection({
    React: h2.React, Button: c2.Button, hostAvailability: () => 'ready',
    call: async () => { throw new Error('probe boom'); },
  });
  const tProps = {
    t, viewMode: 'split', setViewMode: () => {},
    data: { hosts: [{ host_id: 'h1', name: 'arm64', state: 'ready', transport: 'daemon', daemon_online: true }], workspaces: [], profiles: [], runs: [], egress: {} },
  };
  let tTree = h2.render(Topo, tProps);
  const viewGroup = findAll(tTree, n => n.props?.role === 'group')[0];
  assert.equal(viewGroup.props['aria-label'], '视图模式');
  assert.equal(byId(tTree, 'topo-zoom-out').props['aria-label'], '缩小');
  assert.equal(byId(tTree, 'topo-zoom-in').props['aria-label'], '放大');
  byId(tTree, 'topo-search').props.onChange({ target: { value: 'arm' } });
  tTree = h2.render(Topo, tProps);
  byId(tTree, 'topo-search').props.onKeyDown({ key: 'Escape', preventDefault() {} });
  tTree = h2.render(Topo, tProps);
  assert.equal(byId(tTree, 'topo-search').props.value, '');
  await byId(tTree, 'topo-probe-btn').props.onClick();
  tTree = h2.render(Topo, tProps);
  const probeNote = byId(tTree, 'topo-probe-note');
  assert.equal(probeNote.props['data-tone'], 'bad');
  assert.equal(probeNote.props.role, 'alert');
  byId(tTree, 'topo-probe-dismiss').props.onClick();
  tTree = h2.render(Topo, tProps);
  assert.equal(byId(tTree, 'topo-probe-note'), null);

  // OpsAuditPanel: Escape clears query + dismissible error
  const h3 = makeHarness();
  const c3 = makeControls(h3.React);
  const auditCalls = [];
  let failAudit = false;
  const Ops = createOpsAuditPanel({
    React: h3.React, Button: c3.Button,
    call: async (m, p) => {
      auditCalls.push({ m, p });
      if (failAudit) throw new Error('audit err');
      return { events: [], has_more: false, total_count: 0, facets: { actions: [], outcomes: [] } };
    },
  });
  let oTree = h3.render(Ops, { t });
  byId(oTree, 'ops-tab-audit').props.onClick();
  await flush();
  oTree = h3.render(Ops, { t });
  byId(oTree, 'ops-audit-query').props.onChange({ target: { value: 'abc' } });
  oTree = h3.render(Ops, { t });
  byId(oTree, 'ops-audit-query').props.onKeyDown({ key: 'Escape', preventDefault() {} });
  await flush();
  oTree = h3.render(Ops, { t });
  assert.equal(byId(oTree, 'ops-audit-query').props.value, '');
  failAudit = true;
  byId(oTree, 'ops-audit-refresh').props.onClick?.();
  await findAll(oTree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
  await flush();
  oTree = h3.render(Ops, { t });
  assert.ok(byId(oTree, 'ops-error'));
  byId(oTree, 'ops-error-dismiss').props.onClick();
  oTree = h3.render(Ops, { t });
  assert.equal(byId(oTree, 'ops-error'), null);
});
