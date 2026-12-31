// Wave N regression tests: Desktop one-click session.fork in CockpitContextMeter + bundled asset validation.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCockpitContextMeter } from './cockpit-context-meter.mjs';
import { installClientAssets } from './assets.mjs';
import { TEXT } from './i18n.mjs';

function makeHarness() {
  let active = null;
  const instances = new Map();
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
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
      if (!prev || !deps || !sameDeps(prev.deps, deps)) {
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
  const Button = ({ label, onClick, disabled, testId }) =>
    React.createElement('button', { type: 'button', disabled, onClick, 'data-testid': testId }, label);
  return { React, expand, Button };
}

function find(node, pred) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) { for (const x of node) { const r = find(x, pred); if (r) return r; } return null; }
  if (pred(node)) return node;
  if (Array.isArray(node.children)) { for (const c of node.children) { const r = find(c, pred); if (r) return r; } }
  return null;
}

test('Wave N: CockpitContextMeter triggers session.fork and opens forked session', async () => {
  const { React, expand, Button } = makeHarness();
  const calls = [];
  const opened = [];
  const Meter = createCockpitContextMeter({
    React,
    Button,
    call: async (method, payload) => {
      calls.push([method, payload]);
      return { session_id: 'sess-forked-42', title: 'Forked', carried_messages: 6 };
    },
  });
  const render = () => expand(React.createElement(Meter, {
    t: TEXT.zh,
    sessionId: 'sess-origin-1',
    meter: { used_tokens: 12000, context_window: 128000, pct: 9, level: 'ok', backend: 'codex', model: 'gpt-5.3' },
    onOpenSession: sid => opened.push(sid),
  }));

  let tree = render();
  const pill = find(tree, n => n.props?.['data-testid'] === 'cockpit-context-meter');
  assert.ok(pill, 'context meter pill should render');
  pill.props.onClick();

  tree = render();
  const forkBtn = find(tree, n => n.props?.['data-testid'] === 'cockpit-fork-session-btn');
  assert.ok(forkBtn, 'fork button should render inside context popover');
  forkBtn.props.onClick();
  await new Promise(r => setTimeout(r, 420));

  tree = render();
  assert.deepEqual(calls, [['session.fork', { session_id: 'sess-origin-1' }]]);
  assert.deepEqual(opened, ['sess-forked-42']);
});

test('Wave N: CockpitContextMeter surfaces session.fork failure cleanly in status note', async () => {
  const { React, expand, Button } = makeHarness();
  const Meter = createCockpitContextMeter({
    React,
    Button,
    call: async () => { throw new Error('session-not-found'); },
  });
  const render = () => expand(React.createElement(Meter, {
    t: TEXT.en,
    sessionId: 'sess-missing',
    meter: { used_tokens: 1000, context_window: 128000, pct: 1, level: 'ok' },
    onOpenSession: () => {},
  }));

  let tree = render();
  find(tree, n => n.props?.['data-testid'] === 'cockpit-context-meter').props.onClick();
  tree = render();
  find(tree, n => n.props?.['data-testid'] === 'cockpit-fork-session-btn').props.onClick();
  await new Promise(r => setTimeout(r, 20));

  tree = render();
  const note = find(tree, n => n.props?.['data-testid'] === 'cockpit-context-note');
  assert.ok(note, 'error note should render');
  assert.equal(note.props['data-tone'], 'bad');
  assert.match(String(note.children.join('')), /session-not-found/);
});

test('Wave N: workspaces-tab bundled asset includes cockpit-fork-session-btn and valid ESM syntax', () => {
  const routes = new Map();
  const dispose = installClientAssets({
    webServer: {
      register(entry) {
        routes.set(entry.path, entry.handler);
        return () => routes.delete(entry.path);
      },
    },
    admit: () => true,
  });
  let body = '';
  try {
    const handler = routes.get('/agent-studio-assets/workspaces-tab.mjs');
    assert.ok(handler, 'workspaces-tab.mjs route should be registered');
    handler(
      { method: 'GET', headers: {} },
      { statusCode: 0, setHeader() {}, end(buf) { body = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? ''); } },
    );
  } finally {
    dispose();
  }
  assert.match(body, /cockpit-fork-session-btn/);
  assert.match(body, /session\.fork/);
  const tmpFile = join(tmpdir(), `wave-n-ws-tab-${process.pid}.mjs`);
  writeFileSync(tmpFile, body);
  try {
    execFileSync(process.execPath, ['--check', tmpFile]);
  } finally {
    unlinkSync(tmpFile);
  }
});
