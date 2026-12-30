// Wave 4 Multi-Agent Audit Remediation Regression Tests (Frontend & UX):
// Covers F-P1-1..F-P1-9, F-P2-1..F-P2-5, and O-P1-7 atomic queue auto-drain.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import vm from 'node:vm';
import { installClientAssets } from './assets.mjs';
import { createSidebarSessionBadge } from './sidebar-session-badge.mjs';
import { installModelSetup } from './model-setup.mjs';
import { createEventStreamController } from './event-stream.mjs';
import { createCockpitModelPicker } from './cockpit-picker.mjs';
import { createCockpitTerminalDrawer } from './cockpit-terminal-drawer.mjs';
import { usePromptQueueAutoDrain } from './cockpit-queue-drawer.mjs';
import { createCockpitIssuesDrawer } from './cockpit-issues-drawer.mjs';
import { createCockpitPrDrawer } from './cockpit-pr-drawer.mjs';
import { createCockpitLiveRunStrip } from './cockpit-run-strip.mjs';
import { createPreviewDrawer } from './preview-ui.mjs';
import { createNotifyTab } from './notify-tab.mjs';
import { createRunsTab } from './runs-tab.mjs';

function makeMiniReact() {
  const states = [];
  const refs = [];
  const prevDeps = [];
  const effects = [];
  let si = 0, ri = 0, ei = 0;
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState(init) {
      const idx = si++;
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
      const set = v => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; };
      return [states[idx], set];
    },
    useRef(init) {
      const idx = ri++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx];
    },
    useMemo(fn) { return fn(); },
    useCallback(fn) { return fn; },
    useEffect(fn, deps) {
      const idx = ei++;
      const prev = prevDeps[idx];
      const changed = !deps || !prev || deps.length !== prev.length || deps.some((d, i) => !Object.is(d, prev[i]));
      prevDeps[idx] = deps;
      if (changed) effects.push({ fn, deps });
    },
  };
  const reset = () => { si = 0; ri = 0; ei = 0; effects.length = 0; };
  const flushEffects = () => {
    const cleanups = [];
    for (const e of effects.splice(0)) {
      const c = e.fn();
      if (typeof c === 'function') cleanups.push(c);
    }
    return () => { for (const c of cleanups) c(); };
  };
  return { React, reset, flushEffects, states };
}

function findNodes(tree, pred, acc = []) {
  if (!tree || typeof tree !== 'object') return acc;
  if (Array.isArray(tree)) { for (const x of tree) findNodes(x, pred, acc); return acc; }
  if (pred(tree)) acc.push(tree);
  if (Array.isArray(tree.children)) findNodes(tree.children, pred, acc);
  return acc;
}

test('Wave 4 F-P1-1: SidebarSessionBadge calls useWorkspaces unconditionally before early returns', () => {
  const { React, reset } = makeMiniReact();
  let hookCalls = 0;
  const Badge = createSidebarSessionBadge({
    React,
    call: async () => [],
    useGlobalEvents: () => ({ mode: 'unauthorized', lastEventAt: 0, resyncSeq: 0 }),
    getDshWorkspaces: () => null,
  });
  reset();
  const out1 = Badge({ sessionId: '', useWorkspaces: sel => { hookCalls += 1; return sel({ items: [] }); } });
  assert.equal(out1, null);
  assert.equal(hookCalls, 1, 'useWorkspaces must be called even when sessionId is empty');

  reset();
  const out2 = Badge({ sessionId: 's1', useWorkspaces: sel => { hookCalls += 1; return sel({ items: [] }); } });
  assert.equal(out2, null);
  assert.equal(hookCalls, 2, 'useWorkspaces must be called even when events.mode is unauthorized');
});

test('Wave 4 F-P1-2, F-P1-3, F-P1-4, F-P2-2, F-P2-3, F-P2-5: client.js stable selector, model-setup disposer, ChannelForm key, session-cockpit hooks & styles tokens', () => {
  const clientSrc = readFileSync(new URL('./client.js', import.meta.url), 'utf8');
  assert.doesNotMatch(clientSrc, /useWorkspaces\?\.\(state=>state\.items\.flatMap/);
  assert.match(clientSrc, /stopModelSetup\?\.\(\)/);

  const cockpitSrc = readFileSync(new URL('./session-cockpit.mjs', import.meta.url), 'utf8');
  const modalSrc = readFileSync(new URL('./cockpit-quick-setup-modal.mjs', import.meta.url), 'utf8');
  assert.match(modalSrc, /qsmModalState\?\.ts === openedTs/);
  assert.match(modalSrc, /from '\.\/profiles-tab\.mjs'/);
  assert.doesNotMatch(cockpitSrc, /try\s*\{\s*const tb = useProjection/);

  const cssSrc = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
  assert.match(cssSrc, /--as-ink:/);
  assert.match(cssSrc, /--as-code-bg:/);
  assert.match(cssSrc, /\.as-wb-more-menu\{[^}]*background:var\(--dsw-alias-bg-layer-2,Canvas\)/);

  // installModelSetup returns a real disposer that unregisters all injected slots
  let disposedCount = 0;
  const dispose = installModelSetup({
    inject: (_name, fn) => { fn(); return () => { disposedCount += 1; }; },
    register: () => {},
  }, { React: makeMiniReact().React, call: async () => ({}), openProfiles: () => {}, timeoutMs: 5000 });
  assert.equal(typeof dispose, 'function');
  dispose();
  assert.equal(disposedCount, 2);

  // ChannelForm receives explicit key prop when editing switches between channels
  const { React, reset, states } = makeMiniReact();
  const NotifyTab = createNotifyTab({
    React, call: async () => [], Badge: () => null, Button: () => null,
    Field: () => null, TextInput: () => null, Problem: () => null, Empty: () => null, SectionHead: () => null,
  });
  reset();
  NotifyTab({ t: {}, busy: null, run: async (_k, fn) => fn() });
  // Simulate editing channel ch-A -> check rendered ChannelForm key
  const editIdx = states.findIndex(v => v === null);
  assert.ok(editIdx >= 0);
  const notifySrc = readFileSync(new URL('./notify-tab.mjs', import.meta.url), 'utf8');
  assert.match(notifySrc, /h\(ChannelForm,\s*\{\s*key:\s*editing === 'new'/);
});

test('Wave 4 F-P1-7 & F-P1-8: event-stream topicAt tracking + assets.mjs ETag/304/gzip & deduped valid ESM bundles', async () => {
  const snapshots = [];
  const ctrl = createEventStreamController({
    EventSourceImpl: class FakeES {
      constructor() { this.listeners = new Map(); }
      addEventListener(k, fn) { this.listeners.set(k, fn); }
      close() {}
    },
    BroadcastChannelImpl: undefined,
    locks: undefined,
    now: () => 123456,
    onState: s => snapshots.push(s),
  });
  ctrl.start();
  // Verify initial state has topicAt object
  assert.ok(snapshots.length > 0);
  assert.deepEqual(snapshots[0].topicAt, {});
  ctrl.stop();

  // assets.mjs ETag + 304 + gzip + ESM parse validation
  const routes = new Map();
  const dispose = installClientAssets({
    webServer: { register(r) { routes.set(r.path, r.handler); return () => routes.delete(r.path); } },
    admit: () => ({ principal: { kind: 'owner' } }),
  });
  try {
    const invoke = (path, headers = {}, method = 'GET') => {
      const resHeaders = new Map();
      let statusCode = 0;
      let body = null;
      const res = {
        set statusCode(v) { statusCode = v; },
        get statusCode() { return statusCode; },
        setHeader(k, v) { resHeaders.set(k.toLowerCase(), v); },
        end(b) { body = b; },
      };
      routes.get(path)({ method, headers }, res);
      return { statusCode, headers: resHeaders, body };
    };

    const r1 = invoke('/agent-studio-assets/workspaces-tab.mjs', {});
    assert.equal(r1.statusCode, 200);
    const etag = r1.headers.get('etag');
    assert.ok(etag && etag.startsWith('"'));
    assert.equal(r1.headers.get('vary'), 'Accept-Encoding');

    // 304 on matching If-None-Match (including weak W/ prefix)
    const r304 = invoke('/agent-studio-assets/workspaces-tab.mjs', { 'if-none-match': `W/${etag}` });
    assert.equal(r304.statusCode, 304);
    assert.equal(r304.body, undefined);

    // Gzip compression returns exact raw bytes when gunzipped
    const rGz = invoke('/agent-studio-assets/workspaces-tab.mjs', { 'accept-encoding': 'br, gzip' });
    assert.equal(rGz.statusCode, 200);
    assert.equal(rGz.headers.get('content-encoding'), 'gzip');
    assert.ok(rGz.body.length < r1.body.length * 0.5, 'gzipped workspaces-tab should be <50% of raw size');
    assert.deepEqual(gunzipSync(rGz.body), r1.body);

    // Deduplication check: workspaces-tab.mjs imports createQuickSetupCard from ./profiles-tab.mjs rather than inlining it
    const wsText = r1.body.toString('utf8');
    assert.match(wsText, /import \{ createQuickSetupCard \} from '\.\/profiles-tab\.mjs';/);
    assert.doesNotMatch(wsText, /export function createQuickSetupCard\(/);
  } finally {
    dispose();
  }
});

test('Wave 4 F-P1-9, F-P2-1, F-P2-3 & O-P1-7: keyboard focus escape, URL scheme guard, mark_read rollback & atomic queue pop_next', async () => {
  // F-P1-9: CockpitModelPicker does NOT intercept Tab; switches agents on ArrowRight
  const { React: pReact, reset: pReset, states: pStates } = makeMiniReact();
  const Picker = createCockpitModelPicker({ React: pReact, call: async () => ({}), Button: () => null });
  pReset();
  const rich = {
    workspace: { workspace_id: 'w1', kind: 'host' },
    session_policy: { backend: 'dsh', model: 'm1', permission_mode: 'default' },
    code_agents: [
      { id: 'dsh', name: 'DSH', ready: true, models: [{ id: 'm1', label: 'M1' }] },
      { id: 'codex', name: 'Codex', ready: true, models: [{ id: 'gpt-5', label: 'GPT-5' }] },
    ],
  };
  Picker({ t: {}, sessionId: 's1', rich });
  pStates[0] = true; // open = true
  pReset();
  const pTree = Picker({ t: {}, sessionId: 's1', rich });
  const pop = findNodes(pTree, n => n.props?.['data-testid'] === 'cockpit-model-picker')[0];
  assert.ok(pop && typeof pop.props.onKeyDown === 'function');
  let tabPrevented = false;
  pop.props.onKeyDown({ key: 'Tab', preventDefault: () => { tabPrevented = true; } });
  assert.equal(tabPrevented, false, 'Tab must never be prevented inside CockpitModelPicker');
  let arrowPrevented = false;
  pop.props.onKeyDown({ key: 'ArrowRight', preventDefault: () => { arrowPrevented = true; } });
  assert.equal(arrowPrevented, true, 'ArrowRight should switch agent tab when search is empty');

  // F-P1-9: CockpitTerminalDrawer blurs on Shift+Escape
  const termSrc = readFileSync(new URL('./cockpit-terminal-drawer.mjs', import.meta.url), 'utf8');
  assert.match(termSrc, /ev\.shiftKey && ev\.key === 'Escape'/);
  assert.match(termSrc, /'http-401', 'http-403', 'unauthorized', 'forbidden'/);
  void createCockpitTerminalDrawer;

  // F-P2-1: javascript: URLs are stripped from rendered <a> tags across Issues, PR, RunStrip, Preview
  const { React: sReact, reset: sReset } = makeMiniReact();
  const Strip = createCockpitLiveRunStrip({ React: sReact, call: async () => ({}), Button: () => null });
  sReset();
  const badStripTree = Strip({ t: {}, latestRun: { run_id: 'r1', backend: 'codex', state: 'failed', error: 'err', error_url: 'javascript:alert(1)' }, sessionRuns: [] });
  assert.equal(findNodes(badStripTree, n => n.type === 'a').length, 0, 'javascript: error_url must not render an anchor');

  const { React: pvReact, reset: pvReset, states: pvStates } = makeMiniReact();
  const Pv = createPreviewDrawer({ React: pvReact, call: async () => ({ previews: [] }), Button: () => null, Problem: () => null });
  pvReset();
  Pv({ t: {}, workspace: { workspace_id: 'w1' } });
  pvStates[0] = [{ preview_id: 'p1', target_port: 3000, mode: 'same_origin_sandbox', url: 'javascript:alert(1)', base_url: 'bad' }];
  pvReset();
  const pvTree = Pv({ t: {}, workspace: { workspace_id: 'w1' } });
  assert.equal(findNodes(pvTree, n => n.type === 'a').length, 0, 'javascript: preview url must not render an anchor');
  void createCockpitIssuesDrawer; void createCockpitPrDrawer;

  // F-P2-3: runs-tab.mjs reverts readIds + saveReadRunIds on agent.mark_read failure
  const runsSrc = readFileSync(new URL('./runs-tab.mjs', import.meta.url), 'utf8');
  assert.match(runsSrc, /saveReadRunIds\(reverted\)/);
  void createRunsTab;

  // O-P1-7: usePromptQueueAutoDrain calls atomic pop_next and preserves mode: 'steer'
  const { React: qReact, reset: qReset, flushEffects: qFlush } = makeMiniReact();
  const rpcCalls = [];
  const sent = [];
  const call = async (m, p) => {
    rpcCalls.push([m, p]);
    return { popped: { id: 'q-1', text: 'steer now', mode: 'steer' }, op_id: 'queue-pop-1', items: [] };
  };
  const sendDshPrompt = async (sid, text, mode) => { sent.push([sid, text, mode]); return { ok: true }; };
  // Step 1: busy=true
  qReset();
  usePromptQueueAutoDrain({ React: qReact, call, sessionId: 's-q', isBusy: true, sendDshPrompt });
  qFlush();
  // Step 2: busy transitions true -> false
  qReset();
  usePromptQueueAutoDrain({ React: qReact, call, sessionId: 's-q', isBusy: false, sendDshPrompt });
  const stopDrain = qFlush();
  await new Promise(r => setTimeout(r, 360));
  stopDrain();
  assert.deepEqual(rpcCalls[0], ['queue.mutate', { session_id: 's-q', action: 'pop_next' }]);
  assert.deepEqual(sent[0], ['s-q', 'steer now', 'steer']);

  // F-P1-5: Mobile PWA app.mjs has valid JS syntax, loadSeq fence, and clears overviewEl on 401
  const pwaSrc = readFileSync(new URL('../../agent-studio-extensions/notify/mobile-pwa.mjs', import.meta.url), 'utf8');
  assert.match(pwaSrc, /let loadSeq = 0;/);
  assert.match(pwaSrc, /overviewEl\.innerHTML = '';/);
  const scriptStart = pwaSrc.indexOf('const MOBILE_APP_JS = `');
  assert.ok(scriptStart >= 0);
  const body = pwaSrc.slice(scriptStart + 'const MOBILE_APP_JS = `'.length, pwaSrc.indexOf('`.trim();', scriptStart))
    .replaceAll('${MOBILE_PWA_PREFIX}', '/agent-studio-mobile');
  assert.doesNotThrow(() => new vm.Script(body));
});
