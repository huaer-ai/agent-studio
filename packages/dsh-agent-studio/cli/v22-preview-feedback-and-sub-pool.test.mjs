// v2.2 Verification Tests:
// 1. P1-3 Interactive Preview Diagnostics Probe (`preview.inspect`), dev-server error correlation & Feedback-to-Agent formatters
// 2. P1-5 Multi-Account Subscription Pool, zero-plaintext SQLite metadata, active projection switching & automatic 429 cooldown failover
// 3. EN/ZH copy symmetry & 5-asset ESM client bundle integrity
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { analyzePreviewBody, inspectPreview, parseRawHttpResponse, sanitizePreviewPath } from './preview-inspect.mjs';
import { dispatchPreviewRpc } from './preview-rpc.mjs';
import { SubscriptionAuthHub } from './subscription-auth-hub.mjs';
import { SubscriptionPoolService, isRateLimitError } from './subscription-pool.mjs';
import { CODE_AGENT_RPC_METHODS, dispatchCodeAgentRpc } from './code-agents-wire.mjs';
import { pvfBuildFrameUrl, pvfFormatPreviewPrompt } from '../client/preview-feedback.mjs';
import { INBOX_TEXT } from '../client/inbox-text.mjs';
import { installClientAssets } from '../client/assets.mjs';

const OWNER = 'owner';

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v22-store-'));
  const store = new Store(dir);
  return { store, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function makeFakeMemoryCreds() {
  const map = new Map();
  return {
    map,
    resolve: async ref => (map.has(ref) ? { value: map.get(ref) } : null),
    set: async (ref, val) => { map.set(ref, typeof val === 'string' ? val : val?.value); },
    unset: async ref => { map.delete(ref); },
  };
}

function makeFakeStream(responsePayload, failErr = null) {
  const s = new EventEmitter();
  s.written = '';
  s.destroyed = false;
  s.destroy = () => { s.destroyed = true; };
  s.write = chunk => {
    s.written += String(chunk);
    queueMicrotask(() => {
      if (failErr) { s.emit('error', failErr); return; }
      s.emit('data', Buffer.from(responsePayload, 'utf8'));
      s.emit('end');
    });
  };
  return s;
}

test('v2.2 P1-3: preview.inspect HTTP probe, Vite/500 error detection, script log correlation & feedback prompt', async () => {
  assert.equal(sanitizePreviewPath('settings?tab=1\r\nX-Inject: 1'), '/settings?tab=1X-Inject: 1');

  const okParsed = parseRawHttpResponse('HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<html><head><title>Studio App</title></head><body><h1>Hello</h1></body></html>');
  const okAnalysis = analyzePreviewBody({ status: okParsed.status, statusText: okParsed.statusText, contentType: okParsed.headers['content-type'], body: okParsed.body });
  assert.equal(okAnalysis.title, 'Studio App');
  assert.deepEqual(okAnalysis.detected_errors, []);

  const errHtml = 'HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/html\r\n\r\n<html><head><title>Error</title></head><body><vite-error-overlay></vite-error-overlay><pre>SyntaxError: Unexpected token at App.tsx:12</pre></body></html>';
  let lastStream = null;
  const fakePreviews = {
    resolveForProxy: id => (id === 'pv-1'
      ? { status: 200, session: { preview_id: 'pv-1', principal_id: OWNER, environment_id: 'ws-1', target_port: 5173 } }
      : { status: 410, code: 'preview-closed' }),
    openTargetStream: async () => {
      lastStream = makeFakeStream(errHtml);
      return lastStream;
    },
  };
  const fakeScriptRunner = {
    list: () => [{
      name: 'vite-dev', preview_port: 5173, state: 'running',
      output_tail: 'VITE v6 ready\nTypeError: Cannot read properties of undefined (reading "map")\n',
    }],
  };

  const res = await dispatchPreviewRpc('preview.inspect', { preview_id: 'pv-1', path: '/dashboard' }, undefined, OWNER, {
    previews: fakePreviews, scriptRunner: fakeScriptRunner,
  });
  assert.match(lastStream.written, /^GET \/dashboard HTTP\/1\.1/);
  assert.equal(res.ok, false);
  assert.equal(res.http_status, 500);
  assert.ok(res.detected_errors.some(e => e.includes('HTTP 500')));
  assert.ok(res.detected_errors.some(e => e.includes('Vite error overlay')));
  assert.ok(res.detected_errors.some(e => e.includes('SyntaxError')));
  assert.ok(res.server_log_errors.some(e => e.includes('[vite-dev]') && e.includes('TypeError')));

  // Non-owner cannot inspect another principal's preview
  await assert.rejects(
    () => inspectPreview('other-user', { preview_id: 'pv-1' }, { previews: fakePreviews }),
    err => err?.code === 'preview-not-found',
  );

  // Unreachable port returns clean diagnostic object with server_log_errors intact
  const downRes = await inspectPreview(OWNER, { preview_id: 'pv-1', path: '/' }, {
    previews: {
      resolveForProxy: fakePreviews.resolveForProxy,
      openTargetStream: async () => makeFakeStream('', new Error('ECONNREFUSED 127.0.0.1:5173')),
    },
    scriptRunner: fakeScriptRunner,
  });
  assert.equal(downRes.ok, false);
  assert.equal(downRes.http_status, 0);
  assert.match(downRes.probe_error, /ECONNREFUSED/);
  assert.equal(downRes.server_log_errors.length, 1);

  // Client URL join & feedback prompt formatter
  assert.equal(pvfBuildFrameUrl('/__agent-studio-preview/pv-1/?token=abc', '/settings?x=1'), '/__agent-studio-preview/pv-1/settings?x=1&token=abc');
  const prompt = pvfFormatPreviewPrompt({
    preview: { target_port: 5173 }, path: '/dashboard', viewport: 'mobile', inspect: res,
    clientErrors: [{ kind: 'error', message: 'ReferenceError: foo is not defined' }],
    note: 'Header overflows on mobile 390px',
  });
  assert.match(prompt, /port :5173, route `\/dashboard`, viewport Mobile \(390px\)/);
  assert.match(prompt, /Header overflows on mobile 390px/);
  assert.match(prompt, /Vite error overlay/);
  assert.match(prompt, /ReferenceError: foo is not defined/);
});

test('v2.2 P1-5: Multi-Account Subscription Pool, zero-plaintext SQLite, active switch & automatic 429 failover', async () => {
  assert.equal(isRateLimitError('Error: HTTP 429 Too Many Requests'), true);
  assert.equal(isRateLimitError('quota exceeded for model gpt-5'), true);
  assert.equal(isRateLimitError('SyntaxError: unexpected identifier'), false);

  const { store, cleanup } = makeTempStore();
  try {
    const creds = makeFakeMemoryCreds();
    let nowSec = 1_750_000_000;
    const hub = new SubscriptionAuthHub({
      store, getCredentialProvider: () => creds, nowSecFn: () => nowSec, proactiveIntervalMs: 0,
    });
    const poolChanges = [];
    const pool = new SubscriptionPoolService({
      store, subAuthHub: hub, nowSecFn: () => nowSec,
      onPoolChanged: (b, s) => poolChanges.push(`${b}:${s}`),
    });
    hub.setPoolResolvers({
      activeSlotResolver: b => pool.getActiveSlotId(b),
      slotListResolver: b => pool.listSlotIds(b),
    });

    const tokA = 'access-secret-account-A-111';
    const refA = 'refresh-secret-account-A-111';
    const tokB = 'access-secret-account-B-222';
    const refB = 'refresh-secret-account-B-222';

    // Store account A in default and account B in work slot
    await hub.storeFromRawJson('codex', 'default', JSON.stringify({
      tokens: { access_token: tokA, refresh_token: refA, id_token: '', account_id: 'acct-A' },
      email: 'alice@example.com', expires_at: nowSec + 3600,
    }));
    await pool.saveSlot(OWNER, {
      backend: 'codex', slot_id: 'work', label: 'Work Pro',
      raw_json: JSON.stringify({
        tokens: { access_token: tokB, refresh_token: refB, id_token: '', account_id: 'acct-B' },
        email: 'work@example.com', expires_at: nowSec + 3600,
      }),
    });

    // Zero plaintext tokens in SQLite deployment table (I1/I2)
    const dump = JSON.stringify(store.db.prepare('SELECT key, value FROM deployment').all());
    assert.ok(!dump.includes(tokA) && !dump.includes(refA) && !dump.includes(tokB) && !dump.includes(refB), 'SQLite must NEVER hold plaintext tokens');

    // Default active slot projects tokA and NEVER leaks refresh_token
    const wire1 = await hub.buildSyncSubscriptionTokens();
    assert.equal(wire1.codex?.access_token, tokA);
    assert.equal(wire1.codex?.refresh_token, undefined);

    // Switch via RPC to work slot -> projects tokB immediately
    for (const m of ['agent_auth.pool.list', 'agent_auth.pool.save_slot', 'agent_auth.pool.activate', 'agent_auth.pool.failover', 'agent_auth.pool.remove_slot']) {
      assert.ok(CODE_AGENT_RPC_METHODS.includes(m), `expected RPC ${m}`);
    }
    const fakeCodeAgents = { subPool: pool, subAuthHub: hub };
    const fakeHosts = { list: () => [] };
    const actRes = await dispatchCodeAgentRpc('agent_auth.pool.activate', { backend: 'codex', slot_id: 'work' }, OWNER, {
      hosts: fakeHosts, codeAgents: fakeCodeAgents, store,
    });
    assert.equal(actRes.activated, true);
    assert.equal(actRes.pool.active_slot, 'work');
    assert.equal((await hub.buildSyncSubscriptionTokens()).codex?.access_token, tokB);

    // Automatic 429 run-failure failover puts `work` into cooldown and promotes `default`
    const fail1 = await pool.handleFailedRunEvent(OWNER, { runId: 'run-429-1', backend: 'codex', errorText: 'HTTP 429 Too Many Requests: usage limit reached' });
    assert.equal(fail1.failed_over, true);
    assert.equal(fail1.from_slot, 'work');
    assert.equal(fail1.to_slot, 'default');
    assert.equal((await hub.buildSyncSubscriptionTokens()).codex?.access_token, tokA);

    // Duplicate error event for same runId is deduplicated (no double-flip!)
    const dup = await pool.handleFailedRunEvent(OWNER, { runId: 'run-429-1', backend: 'codex', errorText: 'HTTP 429 Too Many Requests' });
    assert.equal(dup, null);

    const listed = await dispatchCodeAgentRpc('agent_auth.pool.list', { backend: 'codex' }, OWNER, {
      hosts: fakeHosts, codeAgents: fakeCodeAgents, store,
    });
    assert.equal(listed.pool.active_slot, 'default');
    assert.equal(listed.pool.failover_count, 1);
    assert.equal(listed.pool.cooldown_slots, 1);
    assert.equal(listed.pool.slots.find(s => s.slot_id === 'work')?.status, 'cooldown');

    // Clear cooldown on `work` cleanly
    const clr = await dispatchCodeAgentRpc('agent_auth.pool.failover', { backend: 'codex', slot_id: 'work', clear_cooldown: true }, OWNER, {
      hosts: fakeHosts, codeAgents: fakeCodeAgents, store,
    });
    assert.equal(clr.cleared, true);
    assert.equal(clr.pool.cooldown_slots, 0);

    // Remove `default` slot -> revokes CredentialStore entry and auto-promotes `work`
    const rm = await dispatchCodeAgentRpc('agent_auth.pool.remove_slot', { backend: 'codex', slot_id: 'default' }, OWNER, {
      hosts: fakeHosts, codeAgents: fakeCodeAgents, store,
    });
    assert.equal(rm.removed, true);
    assert.equal(rm.pool.active_slot, 'work');
    assert.equal(creds.map.has('AGENT_STUDIO_SUB_AUTH_CODEX_DEFAULT'), false);
    assert.equal((await hub.buildSyncSubscriptionTokens()).codex?.access_token, tokB);

    hub.dispose();
  } finally {
    cleanup();
  }
});

test('v2.2 EN/ZH copy parity and 5-asset ESM bundle integrity', () => {
  assert.deepEqual(Object.keys(INBOX_TEXT.en).sort(), Object.keys(INBOX_TEXT.zh).sort());
  const routes = new Map();
  installClientAssets({ webServer: { register: r => { routes.set(r.path, r.handler); return () => {}; } }, admit: () => ({ ok: true }) });
  assert.equal(routes.size, 5);
  for (const [p, handler] of routes) {
    if (!p.endsWith('.mjs')) continue;
    let body = '';
    handler({ method: 'GET' }, { setHeader() {}, end(b) { body = b.toString('utf8'); } });
    const tmp = join(tmpdir(), `as-v22-${p.split('/').pop()}`);
    writeFileSync(tmp, body);
    execFileSync('node', ['--check', tmp]);
    unlinkSync(tmp);
    if (p.endsWith('workspaces-tab.mjs')) {
      for (const tok of ['pvfFormatPreviewPrompt', 'preview-inspect-btn', 'preview-send-to-agent']) {
        assert.ok(body.includes(tok), `expected ${tok} in workspaces-tab.mjs`);
      }
    }
    if (p.endsWith('profiles-tab.mjs')) {
      for (const tok of ['createSubscriptionPoolPanel', 'agent-pool-toggle-', 'agent-pool-failover-']) {
        assert.ok(body.includes(tok), `expected ${tok} in profiles-tab.mjs`);
      }
    }
  }
});
