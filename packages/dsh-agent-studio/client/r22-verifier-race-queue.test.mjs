// Round 22 regression tests: Read-Only :ro Verifier drawer, Parallel Agent Race drawer,
// and Prompt Queue drawer + live count badge in Runs drawer.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createVerifierDrawer } from './verifier-ui.mjs';
import { createCockpitRaceDrawer } from './cockpit-race-drawer.mjs';
import { createCockpitQueueDrawer } from './cockpit-queue-drawer.mjs';
import { createCockpitRunsDrawer } from './cockpit-run-strip.mjs';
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
  const Button = ({ label, onClick, disabled, testId, variant, small, pressed, title, submit, danger, ariaLabel }) =>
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

test('R22: VerifierDrawer renders commands_run, approval timeout chip, localized unknown badge, Cmd+Enter submit, and clears result on workspace change', async () => {
  const h = createHarness();
  const zh = getDict('zh-CN');
  let resolveRun;
  const VerifierDrawer = createVerifierDrawer({
    React: h.React,
    Button: h.Button,
    Problem: h.Problem,
    call: async method => {
      if (method === 'verifier.run') {
        return new Promise(r => { resolveRun = r; });
      }
      return {};
    },
  });

  const ws1 = { workspace_id: 'ws-sb-1', kind: 'sandbox' };
  const ws2 = { workspace_id: 'ws-sb-2', kind: 'sandbox' };
  let tree = h.expand(h.React.createElement(VerifierDrawer, { t: zh, workspace: ws1 }));

  // Cmd+Enter in verifier-prompt launches run and shows running hint
  const ta = find(tree, n => n.props?.['data-testid'] === 'verifier-prompt');
  let prevented = false;
  ta.props.onKeyDown({ metaKey: true, key: 'Enter', preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  tree = h.expand(h.React.createElement(VerifierDrawer, { t: zh, workspace: ws1 }));
  assert.ok(find(tree, n => n.props?.['data-testid'] === 'verifier-running-hint'), 'Running status hint must appear');

  // Resolve with commands_run + approval_timed_out + workspace_read_only=false to test localized unknown badge
  resolveRun({
    verdict: 'needs_human',
    summary: 'Approval timed out',
    findings: ['Check stderr'],
    commands_run: ['pytest -q', 'npm test'],
    approval_timed_out: true,
    workspace_read_only: false,
  });
  await flush();
  tree = h.expand(h.React.createElement(VerifierDrawer, { t: zh, workspace: ws1 }));
  assert.ok(find(tree, n => n.props?.['data-testid'] === 'verifier-approval-timeout'), 'Approval timed out chip should render');
  assert.match(textOf(find(tree, n => n.props?.['data-testid'] === 'verifier-ro-badge')), /未知/, 'False workspace_read_only should localize instead of raw "unknown"');
  const cmds = textOf(find(tree, n => n.props?.['data-testid'] === 'verifier-commands-run'));
  assert.match(cmds, /\$ pytest -q/);
  assert.match(cmds, /\$ npm test/);

  // Switching workspace clears stale verdict from ws1
  tree = h.expand(h.React.createElement(VerifierDrawer, { t: zh, workspace: ws2 }));
  tree = h.expand(h.React.createElement(VerifierDrawer, { t: zh, workspace: ws2 }));
  assert.equal(find(tree, n => n.props?.['data-testid'] === 'verifier-result'), null, 'Switching workspace must clear previous verifier result');
  h.unmount();
});

test('R22: CockpitRaceDrawer stops runaway timer for terminal candidates, localizes ZH duration, and requires 2-click confirm for cleanup', async () => {
  const h = createHarness();
  const zh = getDict('zh-CN');
  const calls = [];
  const startIso = '2026-12-26T00:00:00.000Z';
  const finishIso = '2026-12-26T00:01:05.000Z';
  const raceList = [{
    race_id: 'race-1',
    prompt: 'Implement helper',
    status: 'completed',
    candidates: [
      { id: 'c1', label: 'Claude', state: 'completed', workspace_id: 'wt-1', started_at: startIso, finished_at: finishIso },
      { id: 'c2', label: 'Codex', state: 'failed', workspace_id: 'wt-2', started_at: startIso, finished_at: null },
    ],
  }];
  const CockpitRaceDrawer = createCockpitRaceDrawer({
    React: h.React,
    Button: h.Button,
    Problem: h.Problem,
    call: async (method, payload) => {
      calls.push([method, payload]);
      if (method === 'race.list') return { races: raceList };
      return { ok: true };
    },
  });

  const ws = { workspace_id: 'ws-1', kind: 'host' };
  const rich = {
    code_agents: [
      { id: 'claude-code', name: 'Claude', icon: '✴', ready: true, models: [{ id: 'm1' }] },
      { id: 'codex', name: 'Codex', icon: '◎', ready: true, models: [{ id: 'm2' }] },
    ],
  };
  h.expand(h.React.createElement(CockpitRaceDrawer, { t: zh, workspace: ws, rich }));
  await flush();
  let tree = h.expand(h.React.createElement(CockpitRaceDrawer, { t: zh, workspace: ws, rich }));

  // Launch button disabled tooltip explains missing prompt
  const submitBtn = find(tree, n => n.props?.['data-testid'] === 'race-launch-submit');
  assert.equal(submitBtn.props.disabled, true);
  assert.match(submitBtn.props.title, /任务目标/);

  // Duration localized in ZH for completed candidate; terminal failed candidate with null finished_at must NOT tick
  const c1Text = textOf(find(tree, n => n.props?.['data-testid'] === 'race-cand-c1'));
  const c2Text = textOf(find(tree, n => n.props?.['data-testid'] === 'race-cand-c2'));
  assert.match(c1Text, /1分5秒/, `Expected localized ZH duration, got: ${c1Text}`);
  assert.doesNotMatch(c2Text, /⏱/, `Terminal failed candidate without finished_at must not tick elapsed timer, got: ${c2Text}`);

  // Cleanup requires 2-click inline confirmation + offers Cancel
  find(tree, n => n.props?.['data-testid'] === 'race-cleanup-race-1').props.onClick();
  tree = h.expand(h.React.createElement(CockpitRaceDrawer, { t: zh, workspace: ws, rich }));
  assert.equal(calls.filter(([m]) => m === 'race.cleanup').length, 0, 'First click on Cleanup must arm confirmation, not execute');
  assert.ok(find(tree, n => n.props?.['data-testid'] === 'race-cleanup-confirm-race-1'));
  assert.ok(find(tree, n => n.props?.['data-testid'] === 'race-cleanup-cancel-race-1'));

  // Confirm cleanup executes race.cleanup
  find(tree, n => n.props?.['data-testid'] === 'race-cleanup-confirm-race-1').props.onClick();
  await flush();
  assert.equal(calls.filter(([m]) => m === 'race.cleanup').length, 1);

  // Adopt confirm offers Cancel button too
  tree = h.expand(h.React.createElement(CockpitRaceDrawer, { t: zh, workspace: ws, rich }));
  find(tree, n => n.props?.['data-testid'] === 'race-adopt-c1').props.onClick();
  tree = h.expand(h.React.createElement(CockpitRaceDrawer, { t: zh, workspace: ws, rich }));
  assert.ok(find(tree, n => n.props?.['data-testid'] === 'race-adopt-cancel-c1'));
  h.unmount();
});

test('R22: CockpitQueueDrawer requires 2-click Clear confirm, handles Escape/Ctrl+Enter in edit, labels icon buttons, and updates Runs sub-tab count', async () => {
  const h = createHarness();
  const zh = getDict('zh-CN');
  let queueItems = [
    { id: 'q1', text: 'First follow-up' },
    { id: 'q2', text: 'Second follow-up' },
  ];
  const calls = [];
  const call = async (method, payload) => {
    calls.push([method, payload]);
    if (method === 'queue.list') return { items: queueItems };
    if (method === 'queue.mutate') {
      if (payload.action === 'clear') queueItems = [];
      if (payload.action === 'edit') queueItems = queueItems.map(it => (it.id === payload.item_id ? { ...it, text: payload.text } : it));
      return { items: queueItems };
    }
    return { missions: [] };
  };

  // 1) Runs drawer displays live Queue count badge `(2)` even on Runs sub-tab
  const CockpitRunsDrawer = createCockpitRunsDrawer({ React: h.React, call, Button: h.Button, Problem: h.Problem });
  h.expand(h.React.createElement(CockpitRunsDrawer, { t: zh, sessionRuns: [], currentSessionId: 'sess-q' }));
  await flush();
  let runsTree = h.expand(h.React.createElement(CockpitRunsDrawer, { t: zh, sessionRuns: [], currentSessionId: 'sess-q' }));
  const queueTabBtn = find(runsTree, n => n.props?.['data-testid'] === 'runs-subtab-queue');
  assert.match(textOf(queueTabBtn), /\(2\)/, 'Queue sub-tab should display live count badge (2)');

  // 2) Switch to Queue sub-tab and verify icon button a11y, Escape/Ctrl+Enter edit, and 2-click Clear
  queueTabBtn.props.onClick();
  runsTree = h.expand(h.React.createElement(CockpitRunsDrawer, { t: zh, sessionRuns: [], currentSessionId: 'sess-q' }));
  await flush();
  runsTree = h.expand(h.React.createElement(CockpitRunsDrawer, { t: zh, sessionRuns: [], currentSessionId: 'sess-q' }));

  const downBtn = find(runsTree, n => n.props?.['data-testid'] === 'queue-down-q1');
  const rmBtn = find(runsTree, n => n.props?.['data-testid'] === 'queue-rm-q1');
  assert.equal(downBtn.props['aria-label'], zh.queueMoveDown);
  assert.equal(rmBtn.props['aria-label'], zh.queueRemove);

  // Edit q1 -> Escape cancels
  find(runsTree, n => n.props?.['data-testid'] === 'queue-edit-q1').props.onClick();
  runsTree = h.expand(h.React.createElement(CockpitRunsDrawer, { t: zh, sessionRuns: [], currentSessionId: 'sess-q' }));
  let editInput = find(runsTree, n => n.props?.['data-testid'] === 'queue-edit-input-q1');
  assert.ok(editInput);
  editInput.props.onKeyDown({ key: 'Escape', preventDefault() {} });
  runsTree = h.expand(h.React.createElement(CockpitRunsDrawer, { t: zh, sessionRuns: [], currentSessionId: 'sess-q' }));
  assert.equal(find(runsTree, n => n.props?.['data-testid'] === 'queue-edit-input-q1'), null, 'Escape must exit edit mode');

  // Edit q1 -> Ctrl+Enter saves
  find(runsTree, n => n.props?.['data-testid'] === 'queue-edit-q1').props.onClick();
  runsTree = h.expand(h.React.createElement(CockpitRunsDrawer, { t: zh, sessionRuns: [], currentSessionId: 'sess-q' }));
  editInput = find(runsTree, n => n.props?.['data-testid'] === 'queue-edit-input-q1');
  editInput.props.onChange({ target: { value: 'Updated via shortcut' } });
  runsTree = h.expand(h.React.createElement(CockpitRunsDrawer, { t: zh, sessionRuns: [], currentSessionId: 'sess-q' }));
  find(runsTree, n => n.props?.['data-testid'] === 'queue-edit-input-q1').props.onKeyDown({ ctrlKey: true, key: 'Enter', preventDefault() {} });
  await flush();
  assert.equal(queueItems[0].text, 'Updated via shortcut');

  // Clear requires 2-click inline confirmation
  runsTree = h.expand(h.React.createElement(CockpitRunsDrawer, { t: zh, sessionRuns: [], currentSessionId: 'sess-q' }));
  find(runsTree, n => n.props?.['data-testid'] === 'queue-clear-btn').props.onClick();
  runsTree = h.expand(h.React.createElement(CockpitRunsDrawer, { t: zh, sessionRuns: [], currentSessionId: 'sess-q' }));
  assert.equal(queueItems.length, 2, 'First click on Clear must not immediately wipe queue');
  assert.ok(find(runsTree, n => n.props?.['data-testid'] === 'queue-clear-confirm'));
  find(runsTree, n => n.props?.['data-testid'] === 'queue-clear-confirm').props.onClick();
  await flush();
  runsTree = h.expand(h.React.createElement(CockpitRunsDrawer, { t: zh, sessionRuns: [], currentSessionId: 'sess-q' }));
  assert.equal(queueItems.length, 0);
  assert.doesNotMatch(textOf(find(runsTree, n => n.props?.['data-testid'] === 'runs-subtab-queue')), /\(2\)/, 'Count badge clears after queue emptied');

  // Also test standalone QueueDrawer responds to eventTick refresh
  const CockpitQueueDrawer = createCockpitQueueDrawer({ React: h.React, call, Button: h.Button, Problem: h.Problem });
  calls.length = 0;
  h.expand(h.React.createElement(CockpitQueueDrawer, { t: zh, sessionId: 'sess-q', eventTick: 1 }));
  await flush();
  const before = calls.filter(([m]) => m === 'queue.list').length;
  h.expand(h.React.createElement(CockpitQueueDrawer, { t: zh, sessionId: 'sess-q', eventTick: 2 }));
  await flush();
  assert.ok(calls.filter(([m]) => m === 'queue.list').length > before, 'eventTick bump must reload queue.list');
  h.unmount();
});
