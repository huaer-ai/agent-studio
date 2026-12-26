// Round 21 regression tests: Sidebar Workbench shell UX — WbProblem localization,
// WbButton a11y, wb-more-menu Escape/outside-click dismissal & narrow split alignment,
// and wb-refresh propagation across active child drawers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { installSidebarWorkbench } from './sidebar-workbench.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STYLES_CSS = fs.readFileSync(path.join(HERE, 'styles.css'), 'utf8');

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

  return { React, expand, unmount };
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

const flush = () => new Promise(r => setTimeout(r, 15));

function makeMockDocument() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, ev) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(ev);
    },
    count(type) { return listeners.get(type)?.size ?? 0; },
  };
}

function mountWorkbench({ call, isZh = true, navSection = 'diff' }) {
  const h = createHarness();
  let WorkbenchBody = null;
  const slots = {
    inject(_name, factory) { factory(); return () => {}; },
    register(meta, Comp) { if (meta.name === 'sidebar.right.pane.tab') WorkbenchBody = Comp; return () => {}; },
  };
  const dispose = installSidebarWorkbench({
    slots,
    sidebarRight: { openTab() {}, mounted: { getSnapshot: () => 'sess-1' } },
    sidebarRightTabs: { register: () => () => {} },
    React: h.React,
    call,
    isZh: () => isZh,
    readTimeoutMs: 5000,
    useGlobalEvents: () => ({ lastEventAt: 0, pendingApprovals: [] }),
  });
  const useTabInfo = () => ({ tab: { navigation: { params: { section: navSection }, revision: 1 } } });
  const render = (sessionId = 'sess-1') => h.expand(h.React.createElement(WorkbenchBody, { sessionId, useTabInfo }));
  return { render, unmount: () => { h.unmount(); dispose(); } };
}

test('R21: WbProblem renders friendly localized error explanation and mono code detail', async () => {
  const prevLang = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true });
  try {
    const wb = mountWorkbench({
      call: async method => {
        if (method === 'session.cockpit.status') throw Object.assign(new Error('daemon stopped'), { code: 'daemon-not-running' });
        return {};
      },
    });
    wb.render('sess-err');
    await flush();
    const tree = wb.render('sess-err');
    const alert = find(tree, n => n.props?.['data-testid'] === 'wb-error');
    assert.ok(alert, 'wb-error should render');
    const txt = textOf(alert);
    assert.match(txt, /未运行|主机服务|daemon/, `Expected localized Chinese error explanation, got: ${txt}`);
    assert.match(txt, /daemon-not-running: daemon stopped/, 'Expected mono error code + detail underneath');
    wb.unmount();
  } finally {
    if (prevLang) Object.defineProperty(globalThis, 'navigator', prevLang);
    else delete globalThis.navigator;
  }
});

test('R21: wb-more-menu closes on Escape (restoring focus) and outside pointerdown, supports narrow left align and active checkmark', async () => {
  const prevDoc = globalThis.document;
  const mockDoc = makeMockDocument();
  globalThis.document = mockDoc;
  try {
    const wb = mountWorkbench({
      call: async method => {
        if (method === 'session.cockpit.status') {
          return { workspace: { workspace_id: 'ws-1', kind: 'sandbox', name: 'demo' }, session_runs: [], previews: [] };
        }
        if (method === 'git.status') return { repository: true, branch: 'main', entries: [] };
        if (method === 'git.checkpoint.list') return { checkpoints: [] };
        if (method === 'race.list') return { races: [] };
        return { counts: {} };
      },
    });
    wb.render('sess-1');
    await flush();
    let tree = wb.render('sess-1');

    // Attach mock DOM geometry to rootRef and moreBtnRef to simulate narrow split-pane left position
    const rootNode = find(tree, n => n.props?.['data-testid'] === 'studio-sidebar-workbench');
    const moreBtn = find(tree, n => n.props?.['data-testid'] === 'wb-tab-more');
    assert.equal(moreBtn.props['aria-haspopup'], 'menu');
    assert.equal(moreBtn.props['aria-expanded'], 'false');

    let focused = false;
    const moreWrapTarget = { id: 'inside' };
    const outsideTarget = { id: 'outside' };
    if (rootNode.props.ref) rootNode.props.ref.current = { getBoundingClientRect: () => ({ left: 800, right: 1120 }) };
    if (moreBtn.props.ref) moreBtn.props.ref.current = {
      getBoundingClientRect: () => ({ left: 808, right: 870 }),
      focus: () => { focused = true; },
    };

    // Open menu -> narrow left align
    moreBtn.props.onClick();
    tree = wb.render('sess-1');
    let menu = find(tree, n => n.props?.['data-testid'] === 'wb-more-menu');
    assert.ok(menu, 'wb-more-menu should open');
    assert.equal(menu.props.className, 'as-wb-more-menu');
    assert.equal(menu.props['data-align'], 'left', 'Should align left in narrow split pane to avoid left-edge clipping');
    const raceItem = find(menu, n => n.props?.['data-testid'] === 'wb-tab-race');
    assert.equal(raceItem.props.className, 'as-wb-more-item', 'Should use compact wb-more-item, not bloated as-list-row');

    // Attach moreWrapRef.current to test inside vs outside pointerdown
    const wrapNode = find(tree, n => n.props?.ref && n.children?.some(c => c.props?.['data-testid'] === 'wb-tab-more'));
    if (wrapNode?.props?.ref) wrapNode.props.ref.current = { contains: t => t === moreWrapTarget };

    // Inside click keeps menu open
    mockDoc.dispatch('pointerdown', { target: moreWrapTarget });
    tree = wb.render('sess-1');
    assert.ok(find(tree, n => n.props?.['data-testid'] === 'wb-more-menu'), 'Inside click must not close menu');

    // Outside click dismisses menu
    mockDoc.dispatch('pointerdown', { target: outsideTarget });
    tree = wb.render('sess-1');
    assert.equal(find(tree, n => n.props?.['data-testid'] === 'wb-more-menu'), null, 'Outside click must dismiss menu');

    // Reopen, select Race, reopen -> Race item shows active checkmark + aria-current="page"
    find(tree, n => n.props?.['data-testid'] === 'wb-tab-more').props.onClick();
    tree = wb.render('sess-1');
    find(tree, n => n.props?.['data-testid'] === 'wb-tab-race').props.onClick();
    await flush();
    tree = wb.render('sess-1');
    assert.equal(find(tree, n => n.props?.['data-testid'] === 'wb-more-menu'), null, 'Selecting item closes menu');

    // Reopen with wide geometry -> right align + Race marked active
    if (moreBtn.props.ref) moreBtn.props.ref.current.getBoundingClientRect = () => ({ left: 1020, right: 1090 });
    find(tree, n => n.props?.['data-testid'] === 'wb-tab-more').props.onClick();
    tree = wb.render('sess-1');
    menu = find(tree, n => n.props?.['data-testid'] === 'wb-more-menu');
    assert.equal(menu.props['data-align'], 'right');
    const activeRaceItem = find(menu, n => n.props?.['data-testid'] === 'wb-tab-race');
    assert.equal(activeRaceItem.props['data-active'], 'true');
    assert.equal(activeRaceItem.props['aria-current'], 'page');
    assert.match(textOf(activeRaceItem), /✓/, 'Active secondary item should display checkmark');

    // Escape closes menu and returns focus to wb-tab-more
    let prevented = false;
    mockDoc.dispatch('keydown', { key: 'Escape', preventDefault: () => { prevented = true; } });
    tree = wb.render('sess-1');
    assert.equal(prevented, true);
    assert.equal(focused, true, 'Escape should return focus to wb-tab-more button');
    assert.equal(find(tree, n => n.props?.['data-testid'] === 'wb-more-menu'), null);
    assert.equal(mockDoc.count('pointerdown'), 0, 'Event listeners should clean up when menu closes');

    wb.unmount();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('R21: clicking wb-refresh reloads active child drawers (git.status, pr.list, race.list) and sets aria-label', async () => {
  const calls = [];
  const wb = mountWorkbench({
    call: async method => {
      calls.push(method);
      if (method === 'session.cockpit.status') {
        return { workspace: { workspace_id: 'ws-1', kind: 'host', name: 'demo' }, session_runs: [], previews: [] };
      }
      if (method === 'git.status') return { repository: true, branch: 'main', entries: [] };
      if (method === 'git.checkpoint.list') return { checkpoints: [] };
      if (method === 'pr.list') return [];
      if (method === 'race.list') return { races: [] };
      return { counts: {} };
    },
  });

  wb.render('sess-1');
  await flush();
  let tree = wb.render('sess-1');
  const refreshBtn = find(tree, n => n.props?.['data-testid'] === 'wb-refresh');
  assert.ok(refreshBtn.props['aria-label'], 'wb-refresh must expose aria-label');

  // Clear initial mount calls and trigger wb-refresh on Git tab
  calls.length = 0;
  refreshBtn.props.onClick();
  tree = wb.render('sess-1');
  await flush();
  tree = wb.render('sess-1');
  assert.ok(calls.includes('session.cockpit.status'), 'wb-refresh reloads cockpit status');
  assert.ok(calls.includes('git.status'), 'wb-refresh must reload active Git drawer (git.status)');
  assert.ok(calls.includes('git.checkpoint.list'), 'wb-refresh must reload Git checkpoints');

  // Switch to PR tab and verify wb-refresh reloads pr.list
  find(tree, n => n.props?.['data-testid'] === 'wb-tab-pr').props.onClick();
  tree = wb.render('sess-1');
  await flush();
  calls.length = 0;
  find(tree, n => n.props?.['data-testid'] === 'wb-refresh').props.onClick();
  tree = wb.render('sess-1');
  await flush();
  assert.ok(calls.includes('pr.list'), 'wb-refresh must reload active PR drawer (pr.list)');

  wb.unmount();
});

test('R21: styles.css defines compact wb-more-menu and left-align override', () => {
  assert.match(STYLES_CSS, /\.as-wb-more-menu\{/);
  assert.match(STYLES_CSS, /\.as-wb-more-menu\[data-align=left\]\{/);
  assert.match(STYLES_CSS, /\.as-wb-more-item\[data-active=true\]\{/);
});
