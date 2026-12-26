// Round 2 Audit Wave 3 regression tests: Mobile PWA installability, HTTP semantics, WebPush SW activation & I11 idempotency.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMobileApprovalHttp } from './mobile-pwa.mjs';
import { MANIFEST_JSON, SERVICE_WORKER_JS } from './mobile-pwa-assets.mjs';

function hit(handler, method, url) {
  const headers = new Map();
  let body = null;
  const res = {
    statusCode: 0,
    setHeader(k, v) { headers.set(String(k).toLowerCase(), String(v)); },
    end(chunk) { body = chunk ?? null; },
  };
  handler({ method, url, headers: {} }, res);
  return { status: res.statusCode, headers, body };
}

test('R2-W3 P1-4, P1-5 & P2-9: Mobile PWA serves manifest icons, icon.svg, Allow, HEAD Content-Length & hardened client JS', () => {
  const manifest = JSON.parse(MANIFEST_JSON);
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0, 'manifest must declare installable icons');
  assert.equal(manifest.icons[0].src, '/agent-studio-mobile/icon.svg');
  assert.match(SERVICE_WORKER_JS, /await c\.navigate\(target\)/);
  assert.match(SERVICE_WORKER_JS, /startsWith\('\/agent-studio-mobile'\)/);

  const registered = [];
  const pwa = createMobileApprovalHttp({
    notifyService: { handleImCallback: async () => ({ status: 200, body: { ok: true } }) },
    admit: () => ({ principal: 'owner' }),
  });
  const dispose = pwa.mount({
    register(spec) { registered.push(spec); return () => {}; },
  });
  try {
    assert.ok(registered.some(r => r.path === '/agent-studio-mobile/icon.svg' && r.auth === 'anonymous'));

    // Anonymous icon.svg & manifest.json work with GET & HEAD Content-Length
    const iconGet = hit(pwa.handlePwa, 'GET', '/agent-studio-mobile/icon.svg');
    assert.equal(iconGet.status, 200);
    assert.match(iconGet.headers.get('content-type') || '', /image\/svg\+xml/);
    assert.ok(Number(iconGet.headers.get('content-length')) > 20);

    const iconHead = hit(pwa.handlePwa, 'HEAD', '/agent-studio-mobile/icon.svg');
    assert.equal(iconHead.status, 200);
    assert.equal(iconHead.body, null);
    assert.equal(iconHead.headers.get('content-length'), iconGet.headers.get('content-length'));

    // 405 sets Allow: GET, HEAD
    const r405 = hit(pwa.handlePwa, 'POST', '/agent-studio-mobile/');
    assert.equal(r405.status, 405);
    assert.equal(r405.headers.get('allow'), 'GET, HEAD');

    // App JS enforces waitForActiveSw, stable I11 op_id, card reconciliation, resync_required, probeGen & unauthorized reload/lang
    const appGet = hit(pwa.handlePwa, 'GET', '/agent-studio-mobile/app.mjs');
    assert.equal(appGet.status, 200);
    const js = String(appGet.body || '');
    assert.match(js, /async function waitForActiveSw/);
    assert.match(js, /inFlightApprovals/);
    assert.match(js, /getStableOpId/);
    assert.match(js, /card\.dataset\.hydrated/);
    assert.match(js, /addEventListener\('resync_required'/);
    assert.match(js, /probeGen/);
    assert.match(js, /sseMode === 'unauthorized'\) location\.reload\(\)/);
    assert.match(js, /RELEVANT_TOPICS/);
  } finally {
    dispose();
  }
});
