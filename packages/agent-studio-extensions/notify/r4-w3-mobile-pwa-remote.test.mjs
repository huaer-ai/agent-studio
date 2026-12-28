// Wave 3 · PR 3/4 Regression Tests: Mobile PWA Remote Control, Valid PNG Icons, Safe-Area, Deep-Link, High-Risk Confirm & Durable Telegram Replay Guard (UX-P1-5, SEC-P2-5).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Store } from '../../dsh-agent-studio/ext-sdk.mjs';
import { ApprovalCallbackMode, NotificationChannelKind } from './constants.mjs';
import { ICON_PNG_180, ICON_PNG_192, ICON_PNG_512 } from './mobile-pwa-icons.mjs';
import { MANIFEST_JSON, MOBILE_HTML } from './mobile-pwa-assets.mjs';
import { createMobileApprovalHttp } from './mobile-pwa.mjs';
import { assessApprovalRisk, verifyImCallbackRequest } from './im-adapters.mjs';
import { NotifyService } from './notify-service.mjs';

function pngDims(buf) {
  assert.ok(Buffer.isBuffer(buf) && buf.length > 33, 'PNG buffer must be non-empty');
  assert.deepEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'valid PNG signature');
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function hit(handler, method, url, headers = {}) {
  const resHeaders = new Map();
  let body = null;
  const res = {
    statusCode: 0,
    setHeader(k, v) { resHeaders.set(String(k).toLowerCase(), String(v)); },
    end(chunk) { body = chunk ?? null; },
  };
  handler({ method, url, headers }, res);
  return { status: res.statusCode, headers: resHeaders, body };
}

describe('Wave 3 PR 3/4: Mobile PWA Remote Control & IM Hardening', () => {
  it('serves real 180/192/512 PNG icons anonymously, declares PNG manifest icons & iOS safe-area HTML', () => {
    assert.deepEqual(pngDims(ICON_PNG_180), { width: 180, height: 180 });
    assert.deepEqual(pngDims(ICON_PNG_192), { width: 192, height: 192 });
    assert.deepEqual(pngDims(ICON_PNG_512), { width: 512, height: 512 });

    const manifest = JSON.parse(MANIFEST_JSON);
    assert.ok(manifest.icons.some(i => i.src === '/agent-studio-mobile/icon-192.png' && i.type === 'image/png' && i.sizes === '192x192'));
    assert.ok(manifest.icons.some(i => i.src === '/agent-studio-mobile/icon-512.png' && i.type === 'image/png' && i.sizes === '512x512'));
    assert.match(MOBILE_HTML, /rel="apple-touch-icon" sizes="180x180" href="\/agent-studio-mobile\/apple-touch-icon\.png"/);
    assert.match(MOBILE_HTML, /env\(safe-area-inset-top\)/);
    assert.match(MOBILE_HTML, /env\(safe-area-inset-bottom\)/);
    assert.match(MOBILE_HTML, /data-testid="mobile-tabs"/);

    const registered = [];
    const pwa = createMobileApprovalHttp({
      notifyService: {},
      admit: req => (req.headers?.cookie ? { principal: 'owner' } : { rejection: 401 }),
    });
    const dispose = pwa.mount({ register(spec) { registered.push(spec); return () => {}; } });
    try {
      for (const [path, dim] of [
        ['/agent-studio-mobile/icon-192.png', 192],
        ['/agent-studio-mobile/icon-512.png', 512],
        ['/agent-studio-mobile/apple-touch-icon.png', 180],
      ]) {
        assert.ok(registered.some(r => r.path === path && r.auth === 'anonymous'), `${path} mounted anonymously`);
        const g = hit(pwa.handlePwa, 'GET', path);
        assert.equal(g.status, 200);
        assert.equal(g.headers.get('content-type'), 'image/png');
        assert.deepEqual(pngDims(g.body), { width: dim, height: dim });
        const h = hit(pwa.handlePwa, 'HEAD', path);
        assert.equal(h.status, 200);
        assert.equal(h.body, null);
        assert.equal(h.headers.get('content-length'), String(g.body.length));
      }
    } finally {
      dispose();
    }
  });

  it('app.mjs has valid JS syntax, structured risk-badged approval cards, 2-tap high-risk confirm, no premature hydrated=1 & Live Run Remote Control', () => {
    const pwa = createMobileApprovalHttp({ notifyService: {}, admit: () => ({ principal: 'owner' }) });
    const app = hit(pwa.handlePwa, 'GET', '/agent-studio-mobile/app.mjs');
    assert.equal(app.status, 200);
    const js = String(app.body || '');
    assert.doesNotThrow(() => new Function(js), 'assembled app.mjs must parse cleanly');

    // Premature hydrated='1' fix: only mark hydrated when reqEv was actually found!
    assert.match(js, /if \(reqEv\) card\.dataset\.hydrated = '1';/);
    // High-risk 2-tap confirm, deep-link focus, remote run drawer & steer/diff RPCs
    assert.match(js, /card\.dataset\.highRisk === '1'/);
    assert.match(js, /readDeepLinkParams/);
    assert.match(js, /data-testid="mobile-risk-badge"/);
    assert.match(js, /data-testid="mobile-run-drawer"/);
    assert.match(js, /data-testid="mobile-steer-form"/);
    assert.match(js, /rpc\('agent\.diff'/);
    assert.match(js, /command:\s*'input'/);

    // Execute pure helper functions from MOBILE_REMOTE_JS directly to verify runtime extraction & rendering behavior!
    const helpers = new Function(`
      const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      ${js.slice(js.indexOf('const HIGH_RISK_RE ='), js.indexOf('const remoteState ='))}
      return { extractApprovalFields, renderApprovalBody, extractTailLines };
    `)();

    const danger = helpers.extractApprovalFields(
      { detail: { tool_name: 'bash', command: 'git push --force origin main', file_paths: ['.github/workflows/ci.yml'], reason: 'Force deploy' } },
      'ap-1',
    );
    assert.equal(danger.tool, 'bash');
    assert.equal(danger.highRisk, true);
    assert.deepEqual(danger.paths, ['.github/workflows/ci.yml']);

    const safe = helpers.extractApprovalFields({ detail: { tool_name: 'bash', command: 'npm test' } }, 'ap-2');
    assert.equal(safe.highRisk, false);

    const box = { innerHTML: '' };
    helpers.renderApprovalBody(box, danger, { highRiskTag: 'High Risk', rawPayload: 'Raw JSON' });
    assert.match(box.innerHTML, /data-testid="mobile-risk-badge"/);
    assert.match(box.innerHTML, /git push --force origin main/);
    assert.match(box.innerHTML, /<details class="ap-raw">/);

    const tail = helpers.extractTailLines([
      { kind: 'output', data: { text: 'Running tests...\nPASS 12/12' } },
      { kind: 'tool_use', data: { tool_name: 'bash', command: 'npm test' } },
    ]);
    assert.deepEqual(tail, ['Running tests...', 'PASS 12/12', '[bash] npm test']);
  });

  it('SEC-P2-5: expands #162 high-risk patterns and persists Telegram update_id replay guard across restarts', async t => {
    for (const cmd of ['git reset --hard HEAD~1', 'git clean -fd', 'kubectl delete deploy prod', 'git push -f origin main', 'rm --recursive --force /tmp/x', 'sh -c "id"']) {
      assert.equal(assessApprovalRisk({ command: cmd }).highRisk, true, `must flag high-risk: ${cmd}`);
    }
    assert.equal(assessApprovalRisk({ command: 'git status' }).highRisk, false);

    // Telegram callback_query extracts updateId
    const secret = 'tg-sec-secret-2026';
    const verified = verifyImCallbackRequest({
      kind: NotificationChannelKind.telegram,
      signingSecret: secret,
      headers: { 'x-telegram-bot-api-secret-token': secret },
      rawBody: JSON.stringify({ update_id: 500, callback_query: { id: 'cq-500', from: { id: 42 }, data: 'as:nonce1' } }),
    });
    assert.equal(verified.ok, true);
    assert.equal(verified.updateId, 500);

    // Durable Telegram update_id replay protection survives control-plane restart (new NotifyService on same SQLite store)!
    const dir = mkdtempSync(join(tmpdir(), 'as-w3-tg-replay-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(dir);
    t.after(() => store.close());

    let statusCalls = 0;
    const makeSvc = () => new NotifyService({
      store,
      coordinator: { async controlAgentRun() { return { applied: true }; } },
      credentials: { async resolve(ref) { return ref === 'AGENT_STUDIO_TG_SIGN' ? secret : null; } },
      commandHost: {
        async getStatus() { statusCalls += 1; return { hosts: { ready: 1, total: 1 }, workspaces: { connected: 1, total: 1 }, runs: { running: 0, pending_approvals: 0, failed_or_interrupted: 0 } }; },
        async listRuns() { return { runs: [], workspaces: [] }; },
      },
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    });

    const svc1 = makeSvc();
    const ch = svc1.createChannel(store.principal, {
      kind: NotificationChannelKind.telegram, name: 'tg-wh',
      config: { chat_id: '42', commands_enabled: true, reply_via_webhook: false },
      signing_secret_ref: 'AGENT_STUDIO_TG_SIGN',
      callback_mode: ApprovalCallbackMode.interactiveCallback,
      allowed_user_ids: ['42'],
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({ update_id: 9001, message: { message_id: 1, date: nowSec, from: { id: 42, is_bot: false }, chat: { id: 42 }, text: '/status' } });
    const hdrs = { 'x-telegram-bot-api-secret-token': secret };

    const first = await svc1.handleImCallback({ channelId: ch.channel_id, headers: hdrs, rawBody: body });
    assert.equal(first.status, 200);
    assert.equal(statusCalls, 1);
    svc1.dispose();

    // Simulate central restart: fresh NotifyService with empty in-memory #telegramOffset!
    const svc2 = makeSvc();
    t.after(() => svc2.dispose());
    const replayed = await svc2.handleImCallback({ channelId: ch.channel_id, headers: hdrs, rawBody: body });
    assert.equal(replayed.status, 200);
    assert.equal(replayed.body.deduplicated, true, 'replayed Telegram update_id must be deduplicated after restart');
    assert.equal(statusCalls, 1, 'replayed command must not execute twice');
  });
});
