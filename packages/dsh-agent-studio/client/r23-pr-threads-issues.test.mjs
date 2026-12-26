// Round 23 regression tests: PR Delivery drawer localization & workspace-switch state isolation,
// PR Review Threads outdated localization & draft isolation, and Issues drawer #0 guard, localized reltime & dismissible feedback.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createCockpitPrDrawer } from './cockpit-pr-drawer.mjs';
import { createPrThreadsPanel } from './cockpit-pr-threads.mjs';
import { createCockpitIssuesDrawer } from './cockpit-issues-drawer.mjs';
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
  const Problem = ({ error, testId }) => React.createElement('div', { 'data-testid': testId }, error?.message || String(error));
  return { React, expand, unmount, Button, Problem };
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

test('R23: CockpitPrDrawer localizes review/auto/merge/events/CI logs in ZH, supports feedback dismiss, and resets drawers on workspace switch', async () => {
  const h = createHarness();
  const zh = getDict('zh-CN');
  const binding = {
    binding_id: 'b1', provider: 'github', host: 'github.com', repo: 'org/repo',
    branch: 'feat/r23', pr_number: 42, state: 'awaiting_human', ci_state: 'failing',
    review_state: 'changes_requested', last_head_sha: 'abc1234', auto_rounds_used: 1, max_auto_rounds: 3,
  };
  const CockpitPrDrawer = createCockpitPrDrawer({
    React: h.React, Button: h.Button, Problem: h.Problem,
    call: async (method, payload) => {
      if (method === 'pr.list') return payload.workspace_id === 'ws-1' ? [binding] : [];
      if (method === 'pr.events') return [{ event_id: 'e1', event_kind: 'ci_failure', disposition: 'held_for_human', actor_login: 'bot', summary: { check_name: 'unit' } }];
      if (method === 'pr.ci_logs') return { ci_state: 'failing', failed_checks: [{ source_id: 'c1', name: 'unit', conclusion: 'failure', log_tail: 'boom' }] };
      if (method === 'pr.sync_now') return { ok: true };
      return {};
    },
  });

  const ws1 = { workspace_id: 'ws-1' };
  const ws2 = { workspace_id: 'ws-2' };
  h.expand(h.React.createElement(CockpitPrDrawer, { t: zh, workspace: ws1 }));
  await flush();
  let tree = h.expand(h.React.createElement(CockpitPrDrawer, { t: zh, workspace: ws1 }));

  assert.match(textOf(find(tree, n => n.props?.['data-testid'] === 'cockpit-pr-review-state')), /审阅: 需修改/);
  assert.match(textOf(find(tree, n => n.props?.['data-testid'] === 'cockpit-pr-auto-rounds')), /自动修复 1\/3/);
  const eventsTxt = textOf(find(tree, n => n.props?.['data-testid'] === 'cockpit-pr-events'));
  assert.match(eventsTxt, /待人工处理/);
  assert.match(eventsTxt, /CI 失败/);

  // Open Merge selector -> localized options
  find(tree, n => n.props?.['data-testid'] === 'cockpit-pr-merge').props.onClick();
  tree = h.expand(h.React.createElement(CockpitPrDrawer, { t: zh, workspace: ws1 }));
  const mergeTxt = textOf(find(tree, n => n.props?.['data-testid'] === 'cockpit-pr-merge-method'));
  assert.match(mergeTxt, /压缩合并/);

  // Open CI logs -> localized CI state + close aria-label
  find(tree, n => n.props?.['data-testid'] === 'cockpit-pr-ci-logs').props.onClick();
  await flush();
  tree = h.expand(h.React.createElement(CockpitPrDrawer, { t: zh, workspace: ws1 }));
  const logsPanel = find(tree, n => n.props?.['data-testid'] === 'cockpit-pr-logs-panel');
  assert.match(textOf(logsPanel), /失败/);

  // Sync triggers dismissible feedback toast
  find(tree, n => n.props?.['data-testid'] === 'cockpit-pr-sync').props.onClick();
  await flush();
  tree = h.expand(h.React.createElement(CockpitPrDrawer, { t: zh, workspace: ws1 }));
  assert.ok(find(tree, n => n.props?.['data-testid'] === 'cockpit-pr-feedback'));
  find(tree, n => n.props?.['data-testid'] === 'cockpit-pr-feedback-dismiss').props.onClick();
  tree = h.expand(h.React.createElement(CockpitPrDrawer, { t: zh, workspace: ws1 }));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'cockpit-pr-feedback'), null);

  // Switching workspace resets open CI logs & merge confirmation cleanly
  h.expand(h.React.createElement(CockpitPrDrawer, { t: zh, workspace: ws2 }));
  await flush();
  tree = h.expand(h.React.createElement(CockpitPrDrawer, { t: zh, workspace: ws2 }));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'cockpit-pr-logs-panel'), null);
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'cockpit-pr-merge-method'), null);
  h.unmount();
});

test('R23: PrThreadsPanel localizes outdated badge, labels icon buttons, and clears reply drafts on PR switch', async () => {
  const h = createHarness();
  const zh = getDict('zh-CN');
  const PrThreadsPanel = createPrThreadsPanel({
    React: h.React, Button: h.Button, Problem: h.Problem,
    call: async () => ({
      total_count: 1, unresolved_count: 1,
      threads: [{ id: 't1', path: 'src/a.mjs', line: 10, is_resolved: false, is_outdated: true, comments: [{ id: 'c1', author: 'alice', body: 'nit' }] }],
    }),
  });

  h.expand(h.React.createElement(PrThreadsPanel, { t: zh, binding: { binding_id: 'b1', pr_number: 1 } }));
  await flush();
  let tree = h.expand(h.React.createElement(PrThreadsPanel, { t: zh, binding: { binding_id: 'b1', pr_number: 1 } }));

  assert.equal(textOf(find(tree, n => n.props?.['data-testid'] === 'pr-thread-outdated-t1')), '已过时');
  assert.ok(find(tree, n => n.props?.['data-testid'] === 'pr-threads-refresh').props['aria-label']);
  assert.ok(find(tree, n => n.props?.['data-testid'] === 'pr-threads-close').props['aria-label']);

  // Type draft reply on PR b1, switch to b2 -> draft must clear
  find(tree, n => n.props?.['data-testid'] === 'pr-thread-reply-input-t1').props.onChange({ target: { value: 'will fix' } });
  tree = h.expand(h.React.createElement(PrThreadsPanel, { t: zh, binding: { binding_id: 'b1', pr_number: 1 } }));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'pr-thread-reply-input-t1').props.value, 'will fix');

  h.expand(h.React.createElement(PrThreadsPanel, { t: zh, binding: { binding_id: 'b2', pr_number: 2 } }));
  await flush();
  tree = h.expand(h.React.createElement(PrThreadsPanel, { t: zh, binding: { binding_id: 'b2', pr_number: 2 } }));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'pr-thread-reply-input-t1').props.value, '');
  h.unmount();
});

test('R23: CockpitIssuesDrawer disables #0 manual link, localizes issue relative time, and offers dismissible feedback', async () => {
  const h = createHarness();
  const zh = getDict('zh-CN');
  const fiveMinAgo = new Date(Date.now() - 5 * 60_000).toISOString();
  const CockpitIssuesDrawer = createCockpitIssuesDrawer({
    React: h.React, Button: h.Button, Problem: h.Problem,
    call: async (method, payload) => {
      if (method === 'issues.list' && payload.workspace_id === 'ws-no-remote') {
        return { remote_error: 'no-forge-remote', issues: [], linked_issue: null };
      }
      if (method === 'issues.list') {
        return { repo: 'org/repo', provider: 'github', token_configured: true, issues: [{ number: 7, state: 'open', title: 'Bug', updated_at: fiveMinAgo }], linked_issue: null };
      }
      if (method === 'issues.link') return { linked_issue: { number: payload.issue_number, title: payload.title || `#${payload.issue_number}` } };
      return {};
    },
  });

  // 1) No-remote mode: #0 must stay disabled, #12 enables submit and shows dismissible feedback
  h.expand(h.React.createElement(CockpitIssuesDrawer, { t: zh, workspace: { workspace_id: 'ws-no-remote' } }));
  await flush();
  let tree = h.expand(h.React.createElement(CockpitIssuesDrawer, { t: zh, workspace: { workspace_id: 'ws-no-remote' } }));
  find(tree, n => n.props?.['data-testid'] === 'cockpit-issue-manual-num').props.onChange({ target: { value: '#0' } });
  tree = h.expand(h.React.createElement(CockpitIssuesDrawer, { t: zh, workspace: { workspace_id: 'ws-no-remote' } }));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'cockpit-issue-manual-submit').props.disabled, true, '#0 must be rejected by submit guard');

  find(tree, n => n.props?.['data-testid'] === 'cockpit-issue-manual-num').props.onChange({ target: { value: '#12' } });
  tree = h.expand(h.React.createElement(CockpitIssuesDrawer, { t: zh, workspace: { workspace_id: 'ws-no-remote' } }));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'cockpit-issue-manual-submit').props.disabled, false);

  // 2) Remote mode: localized relative time (分钟前) + refresh aria-label + dismissible feedback after linking
  h.expand(h.React.createElement(CockpitIssuesDrawer, { t: zh, workspace: { workspace_id: 'ws-remote' } }));
  await flush();
  tree = h.expand(h.React.createElement(CockpitIssuesDrawer, { t: zh, workspace: { workspace_id: 'ws-remote' } }));
  assert.match(textOf(find(tree, n => n.props?.['data-testid'] === 'issue-reltime-7')), /分钟前/, 'Issue relative time must be localized in ZH');
  assert.ok(find(tree, n => n.props?.['data-testid'] === 'cockpit-issues-refresh').props['aria-label']);

  find(tree, n => n.props?.['data-testid'] === 'issue-link-7').props.onClick();
  await flush();
  tree = h.expand(h.React.createElement(CockpitIssuesDrawer, { t: zh, workspace: { workspace_id: 'ws-remote' } }));
  assert.ok(find(tree, n => n.props?.['data-testid'] === 'cockpit-issues-feedback'));
  find(tree, n => n.props?.['data-testid'] === 'cockpit-issues-feedback-dismiss').props.onClick();
  tree = h.expand(h.React.createElement(CockpitIssuesDrawer, { t: zh, workspace: { workspace_id: 'ws-remote' } }));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'cockpit-issues-feedback'), null);
  h.unmount();
});
