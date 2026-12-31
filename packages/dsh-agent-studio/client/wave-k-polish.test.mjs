// Wave K finishing polish regressions: read-timeout resilience, goals-board status alignment, and emoji-free client UI.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createAssistantGoalsSection } from './assistant-goals-section.mjs';
import { TEXT } from './i18n.mjs';

const CLIENT_DIR = fileURLToPath(new URL('.', import.meta.url));
const CLIENT_JS = join(CLIENT_DIR, 'client.js');

function makeMiniReact() {
  const states = new Map();
  let cur = 'r', idx = 0, effects = [];
  const React = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useId: () => 'id-k',
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useRef: init => {
      const s = states.get(cur); const i = idx++;
      return s[i] ??= { current: init };
    },
    useState: init => {
      const s = states.get(cur); const i = idx++;
      if (!(i in s)) s[i] = typeof init === 'function' ? init() : init;
      return [s[i], v => { s[i] = typeof v === 'function' ? v(s[i]) : v; }];
    },
    useEffect: (fn, deps) => {
      const s = states.get(cur); const i = idx++;
      const prev = s[i];
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, j) => !Object.is(d, prev.deps[j]))) {
        effects.push({ cur, i, fn, deps, prev });
      }
    },
  };
  const collect = (node, p = 'r', out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { node.forEach((c, i) => collect(c, `${p}.${i}`, out)); return out; }
    out.push(node);
    if (typeof node.type === 'function') {
      const key = `${p}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`;
      if (!states.has(key)) states.set(key, []);
      const pc = cur, pi = idx; cur = key; idx = 0;
      const rendered = node.type({ ...node.props, children: node.children });
      cur = pc; idx = pi;
      return collect(rendered, key, out);
    }
    (node.children ?? []).forEach((c, i) => collect(c, `${p}.${i}`, out));
    return out;
  };
  const render = el => {
    const out = collect(el);
    const pending = effects; effects = [];
    for (const e of pending) { e.prev?.cleanup?.(); states.get(e.cur)[e.i] = { deps: e.deps, cleanup: e.fn() }; }
    return out;
  };
  return { React, render };
}

test('Wave K: client.js uses >=15s READ_TIMEOUT_MS and suppresses a single transient background-poll timeout', async () => {
  const src = readFileSync(CLIENT_JS, 'utf8');
  const m = src.match(/const READ_TIMEOUT_MS=(\d+);/);
  assert.ok(m && Number(m[1]) >= 15000, `expected READ_TIMEOUT_MS >= 15000, got ${m?.[1]}`);

  const { React, render } = makeMiniReact();
  let exported = null;
  let pollFn = null;
  let failTimeout = false;
  const ctxObj = {
    window: { __ModuleLoader__: { load: ({ factory }) => { exported = factory(id => (id === 'react' ? React : {})); } } },
    __import: async spec => mods[spec],
    navigator: { language: 'zh-CN' },
    console: { warn: () => {}, log: () => {}, error: () => {} },
    fetch: async () => {
      if (failTimeout) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      return { ok: true, json: async () => ({ result: { ok: true, value: [] } }) };
    },
    crypto: { randomUUID: () => 'uuid-k' },
    Promise, Set, Map, URL, Error, Object, Array, String, Number, Boolean, Math, Date, JSON, Symbol, RegExp, Uint8Array,
    setTimeout, clearTimeout,
    setInterval: fn => { pollFn = fn; return 1; },
    clearInterval: () => {},
    AbortController,
  };
  ctxObj.globalThis = ctxObj;
  const mods = {
    '/agent-studio-assets/i18n.mjs': { dictionary: () => TEXT.zh },
    '/agent-studio-assets/hosts-tab.mjs': {
      createFormControls: () => ({}), hostAvailability: () => 'ready',
      createHostsTab: () => () => null, createMulticaSidebar: () => () => null, createWorkHubTab: () => () => null,
    },
    '/agent-studio-assets/workspaces-tab.mjs': {
      sessionReady: () => true, createWorkspacesTab: () => () => null, createRunsTab: () => () => null,
    },
    '/agent-studio-assets/profiles-tab.mjs': { createProfilesTab: () => () => null },
  };
  new vm.Script(src.replace(/\bimport\(/g, '__import('), { filename: 'client.js' }).runInContext(vm.createContext(ctxObj));

  let PanelComp = null;
  exported.apply({ slots: { inject: (_n, fn) => fn(), register: (meta, comp) => { if (meta.name === 'main') PanelComp = comp; } } });
  render({ type: PanelComp, props: {} });
  await new Promise(r => setTimeout(r, 25));
  let nodes = render({ type: PanelComp, props: {} });
  assert.equal(nodes.some(n => n.props?.testId === 'error' || n.props?.['data-testid'] === 'error'), false);

  // 1st transient background poll timeout: silently absorbed (no red banner).
  failTimeout = true;
  assert.equal(typeof pollFn, 'function');
  pollFn();
  await new Promise(r => setTimeout(r, 25));
  nodes = render({ type: PanelComp, props: {} });
  assert.equal(nodes.some(n => n.props?.testId === 'error' || n.props?.['data-testid'] === 'error'), false, 'single transient bg timeout should not flash red banner');

  // 2nd consecutive background poll timeout: surfaces banner so real outages stay visible.
  pollFn();
  await new Promise(r => setTimeout(r, 25));
  nodes = render({ type: PanelComp, props: {} });
  assert.equal(nodes.some(n => n.props?.testId === 'error' || n.props?.['data-testid'] === 'error'), true, 'consecutive bg timeouts must surface error banner');
});

test('Wave K: AssistantGoalsSection aligns in_progress blue accent tone, 待你处理 wording, danger-ghost remove, and CSS accent chip', () => {
  const css = readFileSync(join(CLIENT_DIR, 'styles.css'), 'utf8');
  assert.match(css, /\.as-chip\[data-tone=accent\]/);
  assert.match(css, /button\.as-chip\[data-tone=accent\]/);

  const { React, render } = makeMiniReact();
  const Goals = createAssistantGoalsSection({
    React, call: async () => ({}),
    Button: p => ({ type: 'button', props: p, children: [p.label] }),
    Field: p => ({ type: 'div', props: p, children: p.children }),
    TextInput: p => ({ type: 'input', props: p, children: [] }),
    Empty: p => ({ type: 'div', props: p, children: [p.text] }),
    SectionHead: p => ({ type: 'div', props: p, children: p.children }),
  });
  const nodes = render({
    type: Goals,
    props: {
      t: TEXT.zh, run: async (_k, fn) => fn(), busy: null, loaded: true, workspaces: [],
      tasks: [
        { task_id: 't1', title: 'Alpha', status: 'in_progress', priority: 'high', live_run_state: 'running' },
        { task_id: 't2', title: 'Beta', status: 'waiting_human', priority: 'normal' },
      ],
    },
  });
  const chips = nodes.filter(n => n.props?.className === 'as-chip');
  assert.ok(chips.some(c => c.props['data-tone'] === 'accent' && c.children.includes('进行中')), 'in_progress must use blue accent tone');
  assert.ok(chips.some(c => c.props['data-tone'] === 'warn' && c.children.includes('待你处理')), 'waiting_human must say 待你处理');
  const rmBtn = nodes.find(n => n.props?.testId === 'ag-task-remove-t1');
  assert.equal(rmBtn?.props?.variant, 'danger-ghost');
});

test('Wave K: all production client .mjs modules remain free of cartoon emojis', () => {
  const emojiRe = /[\u{1F300}-\u{1FAFF}\u{26A1}\u{2728}\u{23F3}]/u;
  const offenders = [];
  for (const name of readdirSync(CLIENT_DIR).filter(f => f.endsWith('.mjs') && !f.endsWith('.test.mjs')).sort()) {
    const lines = readFileSync(join(CLIENT_DIR, name), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (emojiRe.test(line)) offenders.push(`${name}:${i + 1}`);
    });
  }
  assert.deepEqual(offenders, [], `unexpected cartoon emojis found in client modules: ${offenders.join(', ')}`);
});
