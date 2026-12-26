import test from 'node:test';
import assert from 'node:assert/strict';
import { createMobileApprovalHttp } from './mobile-pwa.mjs';

function fetchRoute(handlePwa, path, { admit = true } = {}) {
  const headers = {};
  let body = '';
  const res = {
    statusCode: 0,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    end(chunk) { body = chunk ? String(chunk) : ''; },
  };
  handlePwa({ method: 'GET', url: path, headers: admit ? { cookie: 'ok' } : {} }, res);
  return { status: res.statusCode, headers, body };
}

test('R30: Mobile Approval PWA serves accessible HTML and fail-closed 401/403 auth-expiry handling in app.mjs', () => {
  const { handlePwa } = createMobileApprovalHttp({
    notifyService: {},
    admit: req => (req.headers?.cookie ? { principalId: 'owner-1' } : { rejection: 401 }),
  });

  // Unauthenticated access to HTML/JS fails closed with 401, while manifest remains accessible
  assert.equal(fetchRoute(handlePwa, '/agent-studio-mobile/', { admit: false }).status, 401);
  assert.equal(fetchRoute(handlePwa, '/agent-studio-mobile/app.mjs', { admit: false }).status, 401);
  assert.equal(fetchRoute(handlePwa, '/agent-studio-mobile/manifest.json', { admit: false }).status, 200);

  const html = fetchRoute(handlePwa, '/agent-studio-mobile/').body;
  assert.match(html, /id="status"[^>]*role="status"[^>]*aria-live="polite"/);

  const appJs = fetchRoute(handlePwa, '/agent-studio-mobile/app.mjs').body;
  // Valid JS syntax check (parse without executing)
  assert.doesNotThrow(() => new Function(appJs));
  // Fail-closed 401/403 handling in rpc() and EventSource onerror HEAD probe
  assert.match(appJs, /res\.status === 401 \|\| res\.status === 403/);
  assert.match(appJs, /function markUnauthorized\(\)/);
  assert.match(appJs, /method:\s*'HEAD'/);
  assert.match(appJs, /sseMode === 'unauthorized'/);
  assert.match(appJs, /addEventListener\('snapshot'/);
  assert.match(appJs, /starting:\s*'启动中'/);
  assert.match(appJs, /queued:\s*'排队中'/);
});
