// Round 2 Audit Wave 3 regression tests: Frontend UX, HTTP assets, SSE, Queue, Drawers & ARIA.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installClientAssets } from './assets.mjs';
import { ewBackgroundAlertForChange } from './event-widgets.mjs';
import { createEventStreamController } from './event-stream.mjs';
import { mutateSessionPromptQueue } from '../cli/prompt-queue.mjs';
import { Store } from '../store.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function mockReq(method, url, headers = {}) {
  return { method, url, headers };
}
function mockRes() {
  const headers = new Map();
  let body = null;
  return {
    statusCode: 0,
    headers,
    setHeader(k, v) { headers.set(String(k).toLowerCase(), String(v)); },
    end(chunk) { body = chunk ?? null; },
    get body() { return body; },
  };
}

test('R2-W3 P1-7: assets.mjs enforces RFC 9110 Accept-Encoding q=0, per-encoding ETags, HEAD Content-Length & 405 Allow', () => {
  const routes = new Map();
  const dispose = installClientAssets({
    webServer: { register: r => { routes.set(r.path, r.handler); return () => {}; } },
    admit: () => ({ principal: 'owner' }),
  });
  try {
    const handler = routes.get('/agent-studio-assets/workspaces-tab.mjs');
    assert.ok(handler);

    // 1) gzip;q=0 must NOT receive gzipped response
    const rNoGzip = mockRes();
    handler(mockReq('GET', '/agent-studio-assets/workspaces-tab.mjs', { 'accept-encoding': 'gzip;q=0, identity;q=1' }), rNoGzip);
    assert.equal(rNoGzip.statusCode, 200);
    assert.equal(rNoGzip.headers.get('content-encoding'), undefined);
    const rawEtag = rNoGzip.headers.get('etag');
    assert.ok(rawEtag && rawEtag.startsWith('"') && !rawEtag.endsWith('-gzip"'));
    assert.equal(Number(rNoGzip.headers.get('content-length')), rNoGzip.body.length);

    // 2) gzip gets representation-specific ETag distinct from rawEtag
    const rGzip = mockRes();
    handler(mockReq('GET', '/agent-studio-assets/workspaces-tab.mjs', { 'accept-encoding': 'br, gzip;q=0.8' }), rGzip);
    assert.equal(rGzip.statusCode, 200);
    assert.equal(rGzip.headers.get('content-encoding'), 'gzip');
    const gzipEtag = rGzip.headers.get('etag');
    assert.notEqual(gzipEtag, rawEtag);
    assert.ok(gzipEtag.endsWith('-gzip"'));

    // 3) rawEtag must NOT produce 304 when negotiating gzip
    const rCross = mockRes();
    handler(mockReq('GET', '/agent-studio-assets/workspaces-tab.mjs', { 'accept-encoding': 'gzip', 'if-none-match': rawEtag }), rCross);
    assert.equal(rCross.statusCode, 200);

    // 4) gzipEtag produces 304 when negotiating gzip
    const r304 = mockRes();
    handler(mockReq('GET', '/agent-studio-assets/workspaces-tab.mjs', { 'accept-encoding': 'gzip', 'if-none-match': gzipEtag }), r304);
    assert.equal(r304.statusCode, 304);

    // 5) HEAD includes accurate Content-Length and no body
    const rHead = mockRes();
    handler(mockReq('HEAD', '/agent-studio-assets/workspaces-tab.mjs', {}), rHead);
    assert.equal(rHead.statusCode, 200);
    assert.equal(rHead.body, null);
    assert.equal(Number(rHead.headers.get('content-length')), rNoGzip.body.length);

    // 6) 405 includes Allow: GET, HEAD
    const r405 = mockRes();
    handler(mockReq('POST', '/agent-studio-assets/workspaces-tab.mjs', {}), r405);
    assert.equal(r405.statusCode, 405);
    assert.equal(r405.headers.get('allow'), 'GET, HEAD');
  } finally {
    dispose();
  }
});

test('R2-W3 P1-2: ewBackgroundAlertForChange matches live server SSE topic/action/detail schema', () => {
  const doneRun = ewBackgroundAlertForChange({
    topic: 'run', action: 'exited', resource_id: 'run-42', detail: { state: 'completed', label: 'Fix auth' },
  }, false);
  assert.equal(doneRun?.tone, 'done');
  assert.equal(doneRun?.body, 'Fix auth');

  const failRun = ewBackgroundAlertForChange({
    topic: 'run', action: 'exited', resource_id: 'run-99', detail: { state: 'failed' },
  }, true);
  assert.equal(failRun?.tone, 'warn');
  assert.equal(failRun?.body, 'run-99');

  const prFail = ewBackgroundAlertForChange({
    topic: 'pr', action: 'updated', resource_id: 'pr-1', detail: { ci_state: 'failing', repo: 'org/repo' },
  }, false);
  assert.equal(prFail?.tone, 'warn');
  assert.equal(prFail?.body, 'org/repo');

  const apHold = ewBackgroundAlertForChange({
    topic: 'autopilot', action: 'updated', resource_id: 'ap-7', detail: { state: 'awaiting_human' },
  }, false);
  assert.equal(apHold?.tone, 'warn');
  assert.equal(apHold?.body, 'ap-7');
});

test('R2-W3 P1-6: prompt-queue prepend restores popped items to front even at 30-item capacity', () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-w3-q-'));
  const store = new Store(dir);
  try {
    for (let i = 1; i <= 30; i++) {
      mutateSessionPromptQueue('owner', { session_id: 's1', action: 'add', text: `item-${i}` }, { store });
    }
    const popped = mutateSessionPromptQueue('owner', { session_id: 's1', action: 'pop_next' }, { store });
    assert.equal(popped.popped.text, 'item-1');
    // Re-add one more while popped item is in flight (queue now back at 30)
    mutateSessionPromptQueue('owner', { session_id: 's1', action: 'add', text: 'item-31' }, { store });
    // Prepend popped item back to front without hitting queue-limit-reached
    const requeued = mutateSessionPromptQueue('owner', {
      session_id: 's1', action: 'prepend', item_id: popped.popped.id, text: popped.popped.text, mode: 'steer',
    }, { store });
    assert.equal(requeued.items[0].id, popped.popped.id);
    assert.equal(requeued.items[0].text, 'item-1');
    assert.equal(requeued.items[0].mode, 'steer');
    assert.equal(requeued.items[1].text, 'item-2');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R2-W3 P1-13: event-stream fences stale HEAD probe on visibility recovery and degrades on hide', async () => {
  let resolveProbe;
  const sources = [];
  class FakeES {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      this.closed = false;
      sources.push(this);
    }
    addEventListener(ev, fn) { this.listeners.set(ev, fn); }
    emit(ev, data) { this.listeners.get(ev)?.({ data: JSON.stringify(data) }); }
    close() { this.closed = true; }
  }
  const visListeners = [];
  const doc = {
    hidden: false,
    addEventListener(ev, fn) { if (ev === 'visibilitychange') visListeners.push(fn); },
    removeEventListener(ev, fn) { const i = visListeners.indexOf(fn); if (i >= 0) visListeners.splice(i, 1); },
  };
  const states = [];
  const ctrl = createEventStreamController({
    endpoint: '/agent-studio-events',
    EventSourceImpl: FakeES,
    fetchImpl: () => new Promise(r => { resolveProbe = r; }),
    documentObj: doc,
    locks: null,
    BroadcastChannelImpl: null,
    onState: s => states.push(s.mode),
  });
  ctrl.start();
  assert.equal(sources.length, 1);
  // Trigger error -> starts HEAD probe
  sources[0].onerror?.();
  // Tab hides -> degrades mode instead of leaving 'live'
  doc.hidden = true;
  visListeners.forEach(fn => fn());
  assert.equal(ctrl.getState().mode, 'degraded');
  // Tab unhides -> new EventSource opens and becomes live
  doc.hidden = false;
  visListeners.forEach(fn => fn());
  assert.equal(sources.length, 2);
  sources[1].emit('snapshot', { cursor: 1, summary: {} });
  assert.equal(ctrl.getState().mode, 'live');
  // Now resolve the stale HEAD probe from sources[0] -> MUST NOT kill sources[1] or downgrade mode!
  resolveProbe({ status: 204 });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(ctrl.getState().mode, 'live');
  assert.equal(sources[1].closed, false);
  ctrl.stop();
});

test('R2-W3 source contract checks: P1-1, P1-3, P1-4, P1-8, P1-9, P1-10, P1-11, P1-12, P2-4..P2-10', () => {
  const read = f => readFileSync(new URL(`./${f}`, import.meta.url), 'utf8');

  // P1-1 & P2-7: worktree-integrate-ui uses inbox.settle & tracks remaining skippedCleanupIds
  const wti = read('worktree-integrate-ui.mjs');
  assert.match(wti, /call\('inbox\.settle',\s*\{\s*run_ids:\s*unreadIds\s*\}\)/);
  assert.doesNotMatch(wti, /agent\.mark_read.*run_ids/);
  assert.match(wti, /remaining\.splice/);

  // P1-3 & P1-10: cockpit-inbox-drawer validates https?:// and clears loading even when silent
  const ibx = read('cockpit-inbox-drawer.mjs');
  assert.match(ibx, /\^https\?:\\\/\\\//);
  assert.match(ibx, /if\s*\(alive\.current\s*&&\s*loadSeqRef\.current\s*===\s*seq\)\s*setLoading\(false\)/);

  // P1-4: notify-tab waits for active service worker
  const nt = read('notify-tab.mjs');
  assert.match(nt, /waitForActiveSw/);

  // P1-8: cockpit-diff-drawer stores atomic { wsId, comments } state and branchSeqRef
  const cdd = read('cockpit-diff-drawer.mjs');
  assert.match(cdd, /reviewState/);
  assert.match(cdd, /branchSeqRef/);

  // P1-9: profile-builder-extras stable plugin key, blur clamp & collision-free MCP ID
  const pbe = read('profile-builder-extras.mjs');
  assert.match(pbe, /pbeNextMcpId/);
  assert.doesNotMatch(pbe, /key:\s*`\$\{idx\}:\$\{pl\.name\}`/);
  assert.match(pbe, /onBlur:/);

  // P1-11: sidebar-session-badge separates lastResyncSeq from topicTick
  const ssb = read('sidebar-session-badge.mjs');
  assert.match(ssb, /lastResyncSeq/);

  // P1-12 & P2-8: terminal drawer fences wsIdRef, command-palette exempts .as-term-screen & restores focus selectively
  const ctm = read('cockpit-terminal-drawer.mjs');
  assert.match(ctm, /wsIdRef\.current\s*!==\s*targetWsId/);
  assert.match(ctm, /writeQueueRef\.current\s*=\s*writeQueueRef\.current\.filter/);
  const pal = read('command-palette.mjs');
  assert.match(pal, /\.as-term-screen/);
  assert.match(pal, /restoreFocus:\s*false/);

  // P2-4, P2-6, P2-8, P2-10
  const crs = read('cockpit-run-strip.mjs');
  assert.match(crs, /inlineAllowKey/);
  assert.match(crs, /pr-fix\|autopilot\|race\|verifier/);
  const pv = read('preview-ui.mjs');
  assert.match(pv, /targetPort\s*>\s*65535/);
  assert.match(pv, /safeFrameSrc\s*=\s*pvSafeHref/);
  const pvf = read('preview-feedback.mjs');
  assert.match(pvf, /data:image\\\/\(png\|jpeg\|webp\);base64/);
  const pt = read('profiles-tab.mjs');
  assert.doesNotMatch(pt, /M8_UI_PRESETS|insertHarnessPresetJson/);
  const at = read('automation-text.mjs');
  assert.match(at, /←→ Agent/);
  assert.match(at, /←→ 切代理/);
});
