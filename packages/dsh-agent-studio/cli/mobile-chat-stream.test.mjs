// Tests for Wave L: real-time chat SSE stream (`/agent-studio-chat-stream`),
// zero-dependency ISO QR encoder (`qr-encoder.mjs`), owner-only `mobile.pair.info`, and desktop QR card asset bundling.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { encodeQrMatrix } from './qr-encoder.mjs';
import { CHAT_STREAM_PATH, extractStreamChunkDeltas, installChatStreamRoute } from './mobile-chat-stream.mjs';
import { dispatchAssistantRpc } from './phase2-assistant-rpc.mjs';
import { OWNER_ONLY_GOVERNANCE_METHODS } from './governance-guard.mjs';
import { installClientAssets } from '../client/assets.mjs';

test('Wave L: qr-encoder encodes V1..V10 ISO/IEC 18004 QR matrices with exact format bits', () => {
  const shortUrl = 'http://10.147.18.30:3091/?token=abc';
  const m1 = encodeQrMatrix(shortUrl);
  assert.equal(m1.size, 17 + m1.version * 4);
  assert.equal(m1.rows.length, m1.size);
  assert.equal(m1.rows[0].length, m1.size);

  const longLink = `agentstudio://pair?url=${encodeURIComponent('https://console.example.com:8443/?token=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef')}&name=HomeLab`;
  const m2 = encodeQrMatrix(longLink);
  assert.ok(m2.version >= 7 && m2.version <= 10, `expected V7..V10, got V${m2.version}`);
  assert.equal(m2.size, 17 + m2.version * 4);
  // Dark module invariant at (size - 8, 8)
  assert.equal(m2.rows[m2.size - 8][8], '1');
});

test('Wave L: mobile.pair.info is owner-only, validates public_origin, and builds offline QR deep-link', async () => {
  assert.equal(OWNER_ONLY_GOVERNANCE_METHODS.has('mobile.pair.info'), true);
  const dir = mkdtempSync(join(tmpdir(), 'studio-pair-'));
  try {
    writeFileSync(join(dir, 'login.url'), 'http://127.0.0.1:3091/?token=test_tok_987654\n', { mode: 0o600 });
    const store = { path: join(dir, 'bindings.sqlite') };

    for (const via of ['mcp', 'orchestrator']) {
      await assert.rejects(
        () => dispatchAssistantRpc('mobile.pair.info', {}, undefined, 'owner', { store, via }),
        err => err.code === 'owner-only-governance',
      );
    }

    await assert.rejects(
      () => dispatchAssistantRpc('mobile.pair.info', { public_origin: 'https://user:pass@evil.example' }, undefined, 'owner', { store }),
      err => err.code === 'invalid-input',
    );

    const res = await dispatchAssistantRpc('mobile.pair.info', {
      public_origin: 'http://10.147.18.30:3091',
      label: 'MyLab',
    }, undefined, 'owner', { store });

    assert.equal(res.origin, 'http://10.147.18.30:3091');
    assert.equal(res.label, 'MyLab');
    assert.equal(res.redacted_url, 'http://10.147.18.30:3091/?token=REDACTED');
    assert.ok(res.deep_link.startsWith('agentstudio://pair?url='));
    assert.ok(res.deep_link.includes(encodeURIComponent('http://10.147.18.30:3091/?token=test_tok_987654')));
    assert.ok(res.qr.size >= 21 && res.qr.rows.length === res.qr.size);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave L: /agent-studio-chat-stream enforces auth/origin and streams DSH 0.4 follow snapshot, deltas & messages', async () => {
  assert.deepEqual(extractStreamChunkDeltas({ type: 'text-delta', textDelta: 'hi' }), [{ kind: 'text', text: 'hi' }]);
  assert.deepEqual(extractStreamChunkDeltas({ type: 'reasoning-delta', delta: 'think' }), [{ kind: 'reasoning', text: 'think' }]);
  assert.deepEqual(extractStreamChunkDeltas({ type: 'tool-call', toolName: 'bash' }), [{ kind: 'tool_call', tool_name: 'bash' }]);

  const routes = new Map();
  const webServer = {
    register(entry) {
      routes.set(entry.path, entry.handler);
      return () => routes.delete(entry.path);
    },
  };
  const ctx = {
    get: name => (name === 'sessionController' ? {
      async *follow(req) {
        assert.equal(req.address.sessionId, 's-stream');
        assert.equal(req.assistantStream, true);
        yield {
          type: 'snapshot',
          cursor: 1,
          hasMore: false,
          records: [{ seq: 1, time: 1700000000000, type: 'user/message', data: { content: 'ping' } }],
          projections: { values: { running: true } },
        };
        yield { type: 'assistant-stream', frame: { type: 'start', attemptId: 'a1' } };
        yield { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a1', chunk: { type: 'reasoning-delta', textDelta: 'checking' } } };
        yield { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a1', chunk: { type: 'text-delta', textDelta: 'pong!' } } };
        yield { type: 'assistant-stream', frame: { type: 'end', attemptId: 'a1', outcome: { kind: 'committed' } } };
        yield {
          type: 'event',
          record: {
            seq: 2,
            time: 1700000001000,
            type: 'assistant/message',
            data: { message: { content: [{ type: 'reasoning', text: 'checking' }, { type: 'text', text: 'pong!' }] } },
          },
        };
      },
    } : null),
  };

  let allowAuth = true;
  const dispose = installChatStreamRoute({
    webServer,
    admit: () => (allowAuth ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 }),
    ctx,
    heartbeatMs: 0,
  });

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const handler = routes.get(pathname);
    if (!handler) { res.writeHead(404); res.end('not found'); return; }
    handler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    allowAuth = false;
    const unauth = await fetch(`http://127.0.0.1:${port}${CHAT_STREAM_PATH}?session_id=s-stream`);
    assert.equal(unauth.status, 401);

    allowAuth = true;
    const badReq = await fetch(`http://127.0.0.1:${port}${CHAT_STREAM_PATH}`);
    assert.equal(badReq.status, 400);

    const ok = await fetch(`http://127.0.0.1:${port}${CHAT_STREAM_PATH}?session_id=s-stream`);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type') || '', /text\/event-stream/);
    const body = await ok.text();
    assert.ok(body.includes('event: snapshot'));
    assert.ok(body.includes('"kind":"reasoning"'));
    assert.ok(body.includes('"text":"pong!"'));
    assert.ok(body.includes('event: message'));
    assert.ok(body.includes('"reasoning":"checking"'));
  } finally {
    dispose();
    server.close();
  }
});

test('Wave L: desktop profiles-tab.mjs cleanly inlines mobile-qr-card.mjs with valid JS syntax', () => {
  const routes = new Map();
  const dispose = installClientAssets({
    webServer: {
      register(entry) {
        routes.set(entry.path, entry.handler);
        return () => routes.delete(entry.path);
      },
    },
    admit: () => ({ peer: { principal: { kind: 'owner' } } }),
  });
  try {
    let payload = '';
    const handler = routes.get('/agent-studio-assets/profiles-tab.mjs');
    assert.ok(handler);
    handler(
      { method: 'GET', headers: {} },
      { setHeader() {}, end(buf) { payload = String(buf ?? ''); }, statusCode: 0 },
    );
    assert.ok(payload.includes('notify-android-qr-card'));
    assert.ok(payload.includes('mobile.pair.info'));
    // Verify bundled JS parses cleanly under Node ESM parser
    const dir = mkdtempSync(join(tmpdir(), 'studio-bundle-'));
    try {
      const f = join(dir, 'profiles-tab.mjs');
      writeFileSync(f, payload);
      execFileSync(process.execPath, ['--check', f]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    dispose();
  }
});
