import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { TEXT } from './i18n.mjs';
import { createCockpitInboxDrawer } from './cockpit-inbox-drawer.mjs';
import { createMissionBoardCard, createAutoCheckConfigPanel, createAutoCheckFailureStrip } from './mission-board-ui.mjs';
import { createSuperAgentLauncherPanel, createRunRetryBar } from './super-agent-launcher-ui.mjs';
import { createSuperAgentFleetCard } from './worktree-integrate-ui.mjs';
import { createWorkbenchSectionView } from './sidebar-workbench.mjs';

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
    cursor = 0; effCursor = 0; refCursor = 0;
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
  const Problem = ({ error, testId }) => h('div', { 'data-testid': testId, role: 'alert' }, String(error?.message ?? error));
  return { Button, Problem };
}

const flush = () => new Promise(r => setTimeout(r, 15));

test('R28: client.js Button supports danger prop for red destructive action buttons', () => {
  const src = fs.readFileSync(new URL('./client.js', import.meta.url), 'utf8');
  assert.match(src, /function Button\(\{[^}]*danger[^}]*\}\)/);
  assert.match(src, /danger&&`as-btn-danger`/);
});

test('R28: CockpitInboxDrawer localizes autopilot trigger, adds chime/close ARIA, and reloads on refreshTick', async () => {
  const { React, render } = makeHarness();
  const { Button, Problem } = makeControls(React);
  const t = TEXT.zh;
  let calls = 0;
  const call = async method => {
    if (method === 'inbox.summary') {
      calls++;
      return {
        counts: { approvals: 0, running: 0, prs: 0, autopilot: 1, unread: 0, total_attention: 1 },
        approvals: [], running: [], prs: [], unread: [],
        autopilot: [{ id: 'ap-1', kind: 'autopilot', ap_run_id: 'ap-run-1', trigger_kind: 'cron', state: 'awaiting_human', timestamp: new Date().toISOString() }],
      };
    }
    return {};
  };
  const Inbox = createCockpitInboxDrawer({ React, call, Button, Problem });
  render(Inbox, { t, eventTick: 0, onClose: () => {} });
  await flush();
  const tree = render(Inbox, { t, eventTick: 0, onClose: () => {} });
  assert.ok(byId(tree, 'inbox-chime-toggle').props['aria-label']);
  assert.ok(byId(tree, 'inbox-close').props['aria-label']);
  const apCardText = textOf(byId(tree, 'inbox-item-ap-1'));
  assert.match(apCardText, /定时/);
  assert.doesNotMatch(apCardText, /cron/);

  // WorkbenchSectionView forwards refreshTick into inbox reload
  const wbH = makeHarness();
  const wbC = makeControls(wbH.React);
  const WbView = createWorkbenchSectionView({ React: wbH.React, call, ...wbC });
  const before = calls;
  wbH.render(WbView, { section: 'inbox', t, eventTick: 0, refreshTick: 0 });
  await flush();
  wbH.render(WbView, { section: 'inbox', t, eventTick: 0, refreshTick: 1 });
  await flush();
  assert.ok(calls >= before + 2, 'refreshTick should trigger inbox.summary reload');
});

test('R28: MissionBoardCard clears steer draft across missions, handles Escape, and dismisses notice', async () => {
  const { React, render } = makeHarness();
  const { Button, Problem } = makeControls(React);
  const t = TEXT.zh;
  const Board = createMissionBoardCard({
    React, Button, Problem,
    call: async () => ({ delivered_live_runs: ['r1'] }),
  });
  const missions = [
    { mission_id: 'm1', kind: 'review_loop', title: 'M1', state: 'running', current_step: 1, total_steps: 2 },
    { mission_id: 'm2', kind: 'pipeline', title: 'M2', state: 'running', current_step: 1, total_steps: 2 },
  ];
  let tree = render(Board, { t, missions });
  byId(tree, 'mb-steer-toggle-m1').props.onClick();
  tree = render(Board, { t, missions });
  byId(tree, 'mb-steer-input').props.onChange({ target: { value: 'draft for m1' } });
  tree = render(Board, { t, missions });
  assert.equal(byId(tree, 'mb-steer-input').props.value, 'draft for m1');

  // Switch steer to m2 -> draft is cleared
  byId(tree, 'mb-steer-toggle-m2').props.onClick();
  tree = render(Board, { t, missions });
  assert.equal(byId(tree, 'mb-steer-input').props.value, '');

  // Escape closes steer input
  byId(tree, 'mb-steer-input').props.onKeyDown({ key: 'Escape', preventDefault() {} });
  tree = render(Board, { t, missions });
  assert.equal(byId(tree, 'mb-steer-input'), null);

  // Submit steer -> dismissible status notice
  byId(tree, 'mb-steer-toggle-m1').props.onClick();
  tree = render(Board, { t, missions });
  byId(tree, 'mb-steer-input').props.onChange({ target: { value: 'focus tests' } });
  tree = render(Board, { t, missions });
  await byId(tree, 'mb-steer-form-m1').props.onSubmit({ preventDefault() {} });
  await flush();
  tree = render(Board, { t, missions });
  assert.equal(byId(tree, 'mb-notice').props.role, 'status');
  byId(tree, 'mb-notice-dismiss').props.onClick();
  tree = render(Board, { t, missions });
  assert.equal(byId(tree, 'mb-notice'), null);
});

test('R28: AutoCheckConfigPanel Escape/dismiss & AutoCheckFailureStrip resets sent on new failure', async () => {
  const { React, render } = makeHarness();
  const { Button, Problem } = makeControls(React);
  const t = TEXT.zh;
  let closed = false;
  const Panel = createAutoCheckConfigPanel({
    React, Button, Problem,
    call: async m => (m === 'workspace.autocheck.set' ? { enabled: true, command: 'npm test' } : { enabled: false, command: '' }),
  });
  const props = { t, workspaces: [{ workspace_id: 'w1', name: 'repo' }], onClose: () => { closed = true; } };
  render(Panel, props);
  await flush();
  let tree = render(Panel, props);
  byId(tree, 'ac-command-input').props.onChange({ target: { value: 'npm test' } });
  tree = render(Panel, props);
  await byId(tree, 'ac-panel').props.onSubmit({ preventDefault() {} });
  await flush();
  tree = render(Panel, props);
  assert.equal(byId(tree, 'ac-saved').props.role, 'status');
  byId(tree, 'ac-saved-dismiss').props.onClick();
  tree = render(Panel, props);
  assert.equal(byId(tree, 'ac-saved'), null);
  byId(tree, 'ac-panel').props.onKeyDown({ key: 'Escape', stopPropagation() {} });
  assert.equal(closed, true);

  // AutoCheckFailureStrip resets sent state when a new failure result arrives
  const h2 = makeHarness();
  const c2 = makeControls(h2.React);
  const Strip = createAutoCheckFailureStrip({ React: h2.React, Button: c2.Button });
  let sentCount = 0;
  const r1 = { passed: false, command: 'npm test', exit_code: 1, duration_ms: 100, ran_at: '2026-12-26T10:00:00Z' };
  const r2 = { passed: false, command: 'npm test', exit_code: 2, duration_ms: 120, ran_at: '2026-12-26T10:01:00Z' };
  let sTree = h2.render(Strip, { t, result: r1, running: false, onSendPrompt: () => { sentCount++; }, onDismiss: () => {} });
  assert.equal(byId(sTree, 'ac-dock-failure').props.role, 'alert');
  byId(sTree, 'ac-dock-fix-btn').props.onClick();
  sTree = h2.render(Strip, { t, result: r1, running: false, onSendPrompt: () => { sentCount++; }, onDismiss: () => {} });
  assert.equal(sentCount, 1);
  assert.match(textOf(byId(sTree, 'ac-dock-fix-btn')), /已发送|Sent/);
  // Re-render with newer failure result -> sent resets!
  sTree = h2.render(Strip, { t, result: r2, running: false, onSendPrompt: () => { sentCount++; }, onDismiss: () => {} });
  sTree = h2.render(Strip, { t, result: r2, running: false, onSendPrompt: () => { sentCount++; }, onDismiss: () => {} });
  assert.doesNotMatch(textOf(byId(sTree, 'ac-dock-fix-btn')), /已发送|Sent/);
});

test('R28: SuperAgentLauncherPanel, RunRetryBar, and SuperAgentFleetCard polish Escape, ARIA, and mark_read errors', async () => {
  const { React, render } = makeHarness();
  const { Button, Problem } = makeControls(React);
  const t = TEXT.zh;

  let salClosed = false;
  const Launcher = createSuperAgentLauncherPanel({ React, Button });
  const lProps = { t, workspaces: [{ workspace_id: 'w1', name: 'sb', kind: 'sandbox' }], onSendPrompt: () => {}, onClose: () => { salClosed = true; } };
  let lTree = render(Launcher, lProps);
  assert.ok(findAll(lTree, n => n.props?.role === 'radiogroup')[0].props['aria-label']);
  byId(lTree, 'sal-goal-input').props.onChange({ target: { value: 'Add unit tests' } });
  lTree = render(Launcher, lProps);
  byId(lTree, 'sal-dispatch-btn').props.onClick();
  lTree = render(Launcher, lProps);
  assert.equal(byId(lTree, 'sal-sent-note').props.role, 'status');
  byId(lTree, 'sal-sent-dismiss').props.onClick();
  lTree = render(Launcher, lProps);
  assert.equal(byId(lTree, 'sal-sent-note'), null);
  byId(lTree, 'sal-panel').props.onKeyDown({ key: 'Escape', stopPropagation() {} });
  assert.equal(salClosed, true);

  // RunRetryBar Escape + close testId
  const h2 = makeHarness();
  const c2 = makeControls(h2.React);
  let retryClosed = false;
  const Retry = createRunRetryBar({ React: h2.React, call: async () => ({}), ...c2 });
  const rTree = h2.render(Retry, { t, run: { run_id: 'r1', backend: 'codex' }, onClose: () => { retryClosed = true; } });
  assert.ok(byId(rTree, 'run-retry-close-r1'));
  assert.ok(byId(rTree, 'run-retry-backend-r1').props['aria-label']);
  byId(rTree, 'run-retry-bar-r1').props.onKeyDown({ key: 'Escape', stopPropagation() {} });
  assert.equal(retryClosed, true);

  // SuperAgentFleetCard surfaces agent.mark_read errors via Problem
  const h3 = makeHarness();
  const c3 = makeControls(h3.React);
  const Fleet = createSuperAgentFleetCard({
    React: h3.React, ...c3,
    call: async () => { throw new Error('mark_read network error'); },
  });
  const fProps = {
    t, runScope: 'session', onScopeChange: () => {},
    fleet: { hosts_ready: 1, hosts_total: 1, workspaces_connected: 1, sandboxes_connected: 1, active_runs: 0, max_concurrent_runs: 6, workspaces: [] },
    resume: { unread_terminal_runs: [{ run_id: 'r1', state: 'failed' }] },
  };
  let fTree = h3.render(Fleet, fProps);
  assert.ok(findAll(fTree, n => n.props?.role === 'group')[0].props['aria-label']);
  await byId(fTree, 'sa-mark-read-btn').props.onClick();
  fTree = h3.render(Fleet, fProps);
  assert.match(textOf(byId(fTree, 'sa-mark-read-error')), /mark_read network error/);
});
