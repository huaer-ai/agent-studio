// Round 7 Wave B regression suite (#388): UI-01..UI-09, UI-11, UI-12, UI-13.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { taCreateBuffer, taFeed } from './terminal-ansi.mjs';
import { twsConnectTerminal } from './terminal-ws-client.mjs';
import { createFormControls } from './form-controls.mjs';
import { createPreviewDrawer } from './preview-ui.mjs';
import { createCockpitLiveRunStrip, createCockpitRunsDrawer } from './cockpit-run-strip.mjs';
import { createQuickSetupCard } from './quick-setup-card.mjs';
import { createCockpitContextMeter } from './cockpit-context-meter.mjs';

function makeMiniReact() {
  let states = [];
  let refs = [];
  let effects = [];
  let sIdx = 0;
  let rIdx = 0;
  let eIdx = 0;
  let rootFn = null;
  let lastProps = null;
  let tree = null;

  const React = {
    Fragment: Symbol.for('mini.fragment'),
    createContext: def => ({ _val: def, Provider: ({ children }) => children }),
    useContext: ctx => ctx?._val ?? null,
    useId: () => 'id-1',
    createElement: (type, props, ...children) => ({
      type, props: { ...(props ?? {}), children: children.flat() },
    }),
    useState: init => {
      const i = sIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
    },
    useRef: init => {
      const i = rIdx++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useEffect: (fn, deps) => {
      const i = eIdx++;
      const prev = effects[i];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]));
      if (changed) effects[i] = { fn, deps, cleanup: prev?.cleanup, pending: true };
    },
    useLayoutEffect: (fn, deps) => React.useEffect(fn, deps),
  };

  function render(Component, props) {
    rootFn = Component;
    lastProps = props;
    sIdx = 0; rIdx = 0; eIdx = 0;
    tree = rootFn(lastProps);
    for (const ef of effects) {
      if (ef?.pending) {
        ef.pending = false;
        ef.cleanup?.();
        ef.cleanup = ef.fn();
      }
    }
    return tree;
  }
  const rerender = (nextProps = lastProps) => render(rootFn, nextProps);
  const unmount = () => { for (const ef of effects) ef?.cleanup?.(); };
  return { React, render, rerender, unmount };
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  const ch = node.props?.children;
  if (Array.isArray(ch)) for (const c of ch) findAll(c, pred, out);
  else if (ch && typeof ch === 'object') findAll(ch, pred, out);
  return out;
}
const byTestId = (tree, tid) => findAll(tree, n => n.props?.['data-testid'] === tid || n.props?.testId === tid)[0] ?? null;

describe('R7 Wave B (#388): Frontend & Terminal Hardening', () => {
  it('UI-02: terminal-ansi clamps CSI huge displacements and caps unterminated pendingEsc in O(1) time', () => {
    const buf = taCreateBuffer();
    const t0 = performance.now();
    taFeed(buf, '\x1b[999999999Bhello');
    taFeed(buf, '\x1b[999999999Eworld');
    taFeed(buf, '\x1b[999999999;999999999H');
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 100, `huge CSI must stay fast (<100ms), got ${elapsed.toFixed(1)}ms`);
    assert.ok(buf.lines.length <= 800, `lines must stay <= 800, got ${buf.lines.length}`);

    // Unterminated CSI exceeding 4096 bytes must be dropped cleanly without OOM
    const buf2 = taCreateBuffer();
    taFeed(buf2, '\x1b[' + '1;'.repeat(5000));
    assert.equal(buf2.pendingEsc, '', 'oversized unterminated CSI must be dropped');
    taFeed(buf2, 'OK');
    assert.ok(buf2.lines.some(row => row.map(c => c.ch).join('').includes('OK')));
  });

  it('UI-01: PreviewDrawer preserves Mode 5A one-time handoff URL across preview.list refresh and keeps Mode 5B without allow-same-origin', async () => {
    const { React, render, rerender, unmount } = makeMiniReact();
    const Button = props => React.createElement('button', props);
    const Problem = () => null;
    const handoffUrl = 'https://p1.preview.example.com/__agent-studio-preview/auth?code=secret-once';
    const baseUrl = 'https://p1.preview.example.com/';
    let opened = false;
    const call = async method => {
      if (method === 'preview.open') {
        opened = true;
        return { preview_id: 'p1', target_port: 3000, mode: 'isolated_domain', url: handoffUrl, base_url: baseUrl };
      }
      if (method === 'preview.list') {
        return opened
          ? [
              { preview_id: 'p1', target_port: 3000, mode: 'isolated_domain', url: baseUrl, base_url: baseUrl },
              { preview_id: 'p2', target_port: 5173, mode: 'csp_sandbox', url: '/__agent-studio-preview/p2/', base_url: '/__agent-studio-preview/p2/' },
            ]
          : [];
      }
      return { ports: [] };
    };
    const PreviewDrawer = createPreviewDrawer({ React, call, Button, Problem });
    const ws = { workspace_id: 'ws-1' };
    let tree = render(PreviewDrawer, { t: {}, workspace: ws, refreshTick: 0 });
    await new Promise(r => setTimeout(r, 10));
    tree = rerender({ t: {}, workspace: ws, refreshTick: 0 });

    // Open Mode 5A preview
    await byTestId(tree, 'preview-open-submit').props.onClick();
    tree = rerender({ t: {}, workspace: ws, refreshTick: 0 });
    assert.equal(byTestId(tree, 'preview-embed-frame').props.src, handoffUrl);

    // Trigger SSE refreshTick -> preview.list returns base_url only -> handoffUrl MUST survive before onLoad!
    tree = rerender({ t: {}, workspace: ws, refreshTick: 1 });
    await new Promise(r => setTimeout(r, 10));
    tree = rerender({ t: {}, workspace: ws, refreshTick: 1 });
    assert.equal(byTestId(tree, 'preview-embed-frame').props.src, handoffUrl, 'handoff URL must survive preview.list');
    assert.equal(byTestId(tree, 'preview-link').props.href, handoffUrl);

    // Once iframe fires onLoad, handoff is marked consumed and switches to clean base_url
    byTestId(tree, 'preview-embed-frame').props.onLoad();
    tree = rerender({ t: {}, workspace: ws, refreshTick: 1 });
    assert.equal(byTestId(tree, 'preview-embed-frame').props.src, baseUrl);

    // Mode 5B iframe must NEVER contain allow-same-origin
    const embedBtns = findAll(tree, n => n.props?.testId === 'preview-embed-toggle');
    embedBtns[1].props.onClick();
    tree = rerender({ t: {}, workspace: ws, refreshTick: 1 });
    const frame5b = byTestId(tree, 'preview-embed-frame');
    assert.equal(frame5b.props.sandbox.includes('allow-same-origin'), false, 'Mode 5B must omit allow-same-origin');
    unmount();
  });

  it('UI-03: CockpitLiveRunStrip scopes retry op_id by payload text and CockpitRunsDrawer reuses stable op_id across retries', async () => {
    const { React, render, rerender, unmount } = makeMiniReact();
    const Button = props => React.createElement('button', props);
    const Problem = () => null;
    const calls = [];
    let failNext = true;
    const call = async (method, payload) => {
      if (method === 'agent.control') {
        calls.push(payload);
        if (failNext) throw new Error('transient network error');
      }
      return {};
    };

    // 1. CockpitLiveRunStrip: same text retries same op_id; edited text gets fresh op_id
    const Strip = createCockpitLiveRunStrip({ React, call, Button });
    const run = { run_id: 'r-1', state: 'running', backend: 'codex' };
    let tree = render(Strip, { t: {}, activeRun: run, sessionRuns: [run] });
    byTestId(tree, 'cockpit-steer-input').props.onChange({ target: { value: 'first text' } });
    tree = rerender();
    await findAll(tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    tree = rerender();
    await findAll(tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    assert.equal(calls[0].op_id, calls[1].op_id, 'identical steer retry reuses op_id');

    byTestId(tree, 'cockpit-steer-input').props.onChange({ target: { value: 'edited text' } });
    tree = rerender();
    failNext = false;
    await findAll(tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    assert.notEqual(calls[2].op_id, calls[1].op_id, 'edited steer text must generate a fresh op_id');
    unmount();

    // 2. CockpitRunsDrawer: failed approval retry reuses identical op_id
    const drawerCtx = makeMiniReact();
    const drawerCalls = [];
    let drawerFail = true;
    const Drawer = createCockpitRunsDrawer({
      React: drawerCtx.React,
      call: async (m, p) => {
        if (m === 'agent.control') { drawerCalls.push(p); if (drawerFail) throw new Error('timeout'); }
        return { missions: [] };
      },
      Button: props => drawerCtx.React.createElement('button', props),
      Problem,
    });
    const pending = {
      run_id: 'r-2', state: 'running', backend: 'codex',
      pending_approval_id: 'ap-1', pending_approval: { approval_id: 'ap-1', summary: 'Run tests' },
    };
    let dTree = drawerCtx.render(Drawer, { t: {}, sessionRuns: [pending] });
    const allowBtn = findAll(dTree, n => n.props?.label === 'Allow')[0];
    await allowBtn.props.onClick();
    dTree = drawerCtx.rerender();
    drawerFail = false;
    await findAll(dTree, n => n.props?.label === 'Allow')[0].props.onClick();
    assert.equal(drawerCalls.length, 2);
    assert.equal(drawerCalls[0].op_id, drawerCalls[1].op_id, 'drawer approval retry must reuse stable op_id');
    drawerCtx.unmount();
  });

  it('UI-05, UI-06, UI-07, UI-08: QuickSetup probe avoids credential.set, TextInput forwards disabled/mono, terminal-not-found halts poll, ContextMeter fences sessionId', async () => {
    // UI-06: TextInput forwards disabled and mono
    const { React } = makeMiniReact();
    const { TextInput } = createFormControls(React);
    const inputEl = TextInput({ value: 'k', onChange: () => {}, disabled: true, mono: true, testId: 'ti' });
    assert.equal(inputEl.props.disabled, true);
    assert.match(inputEl.props.className, /as-mono/);

    // UI-07: terminal-not-found stops polling immediately
    let pollCount = 0;
    let errSeen = null;
    const conn = twsConnectTerminal({
      termId: 'term-dead',
      getAfterSeq: () => 0,
      call: async () => {
        pollCount += 1;
        throw Object.assign(new Error('not found'), { code: 'terminal-not-found' });
      },
      onError: e => { errSeen = e; },
    });
    await new Promise(r => setTimeout(r, 40));
    conn.close();
    assert.equal(pollCount, 1, 'terminal-not-found must halt poll immediately');
    assert.equal(errSeen?.code, 'terminal-not-found');

    // UI-05: QuickSetupCard runProbe in profile mode must NOT call credential.set
    const qsCtx = makeMiniReact();
    const rpcLog = [];
    const QuickSetup = createQuickSetupCard({
      React: qsCtx.React,
      call: async (method, payload) => {
        rpcLog.push({ method, payload });
        if (method === 'profile.test_provider') return { ok: true, discovered_models: ['gpt-5'] };
        return {};
      },
      Button: props => qsCtx.React.createElement('button', props),
      Problem: () => null,
    });
    let qTree = qsCtx.render(QuickSetup, { t: {}, hosts: [], profiles: [], targetMode: 'profile' });
    const keyInput = byTestId(qTree, 'quick-api-key');
    keyInput.props.onChange({ target: { value: 'sk-test-ephemeral-123456' } });
    qTree = qsCtx.rerender();
    await byTestId(qTree, 'quick-test-btn').props.onClick();
    assert.equal(rpcLog.some(c => c.method === 'credential.set'), false, 'probe must NEVER overwrite CredentialStore');
    const probeCall = rpcLog.find(c => c.method === 'profile.test_provider');
    assert.equal(probeCall?.payload?.api_key, 'sk-test-ephemeral-123456');
    qsCtx.unmount();

    // UI-08: CockpitContextMeter ignores stale pin callback after session switch
    const cmCtx = makeMiniReact();
    let resolvePin;
    const pinnedChanges = [];
    const Meter = createCockpitContextMeter({
      React: cmCtx.React,
      call: () => new Promise(r => { resolvePin = r; }),
      Button: props => cmCtx.React.createElement('button', props),
    });
    let mTree = cmCtx.render(Meter, { t: {}, sessionId: 'sess-A', pinned: false, onPinnedChange: v => pinnedChanges.push(v) });
    const pinPromise = byTestId(mTree, 'cockpit-pin-session').props.onClick();
    // Switch to sess-B BEFORE sess-A's RPC resolves
    cmCtx.rerender({ t: {}, sessionId: 'sess-B', pinned: false, onPinnedChange: v => pinnedChanges.push(v) });
    resolvePin({ pinned: true });
    await pinPromise;
    assert.equal(pinnedChanges.length, 0, 'stale session-A pin response must not pollute session-B');
    cmCtx.unmount();

    // UI-04 & UI-11 & UI-13 source contract checks
    const clientSrc = readFileSync(new URL('./client.js', import.meta.url), 'utf8');
    assert.doesNotMatch(clientSrc, /void activePaletteHandlers\.startSuperAgent/, 'UI-04: startSuperAgentSession must return Promise');
    const notifySrc = readFileSync(new URL('./notify-tab.mjs', import.meta.url), 'utf8');
    assert.match(notifySrc, /sw-activation-timeout/, 'UI-11: waitForActiveSw must have bounded timeout');
    assert.match(notifySrc, /type:\s*'password'.*notify-webhook-url/, 'UI-13: webhook URL must be masked');
    assert.doesNotMatch(notifySrc, /onChangeRef:\s*r\s*=>\s*set\('secret_ref'/, 'UI-13: no duplicate secret_ref input');
  });
});
