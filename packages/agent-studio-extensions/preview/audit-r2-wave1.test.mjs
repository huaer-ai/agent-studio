// Round 2 Multi-Agent Audit Wave 1 Extensions Security Regression Suite (S2-P1-4, S2-P1-5, S2-P2-2).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import test from 'node:test';
import { Store } from '../../dsh-agent-studio/ext-sdk.mjs';
import { createForgeRequester } from '../forge/forge-adapter.mjs';
import { PreviewService, PreviewState } from './preview-service.mjs';
import { createPreviewProxy } from './preview-proxy.mjs';

function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-r2w1-ext-'));
  const store = new Store(join(dir, 'bindings.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store };
}

test('S2-P1-4 & S2-P2-2: Forge blocks cross-host private redirect & cancels runaway log streams', async () => {
  const reqGitlab = createForgeRequester({
    fetchImpl: async url => {
      if (url.startsWith('https://10.0.0.9/')) {
        return { status: 302, headers: new Headers({ location: 'https://10.0.0.10/internal-admin' }), text: async () => '' };
      }
      throw new Error('must never follow cross-host private redirect');
    },
  });
  await assert.rejects(() => reqGitlab({
    provider: 'gitlab', host: '10.0.0.9', path: '/api/v4/projects/1/jobs/2/trace', api_route: 'central_direct',
  }), { code: 'forge-redirect-blocked' });

  let cancelled = false;
  let produced = 0;
  const runawayStream = new ReadableStream({
    pull(ctrl) {
      produced += 1024 * 1024;
      ctrl.enqueue(new Uint8Array(1024 * 1024).fill(65));
      if (produced > 32 * 1024 * 1024) ctrl.close();
    },
    cancel() { cancelled = true; },
  });
  const reqStream = createForgeRequester({
    fetchImpl: async () => ({ status: 200, headers: new Headers(), body: runawayStream }),
  });
  const logOut = await reqStream({
    provider: 'github', host: 'github.com', path: '/repos/a/b/actions/jobs/1/logs', api_route: 'central_direct', max_bytes: 1024,
  });
  assert.equal(cancelled, true, 'totalRead cap must cancel streaming log reader');
  assert.equal(logOut.truncated, true);
});

test('S2-P1-5: PreviewService rejects shared parent domain & PreviewProxy validates WS handshake/Origin/Accept', async t => {
  const { store } = makeStore(t);

  assert.throws(() => new PreviewService({
    store, workspaces: {}, daemons: {}, wsHub: {},
    previewDomain: 'preview.example.com',
    getCentralOrigin: () => 'https://studio.example.com',
  }), { code: 'invalid-input' });

  const okSvc = new PreviewService({
    store, workspaces: {}, daemons: {}, wsHub: {},
    previewDomain: 'preview-sandbox.example.net',
    getCentralOrigin: () => 'https://studio.example.com',
  });
  okSvc.dispose();

  const fakeSession = { preview_id: 'aaaaaaaaaaaaaaaaaaaa', state: PreviewState.active, target_port: 3000, activeSockets: new Set() };
  const proxy = createPreviewProxy({
    previewService: {
      previewDomain: '',
      resolveForProxy: () => ({ status: 200, session: fakeSession }),
      openTargetStream: async () => new Duplex({ read() {}, write(_c, _e, cb) { cb(); } }),
    },
    admit: () => ({ ok: true }),
  });

  const badKeySock = new PassThrough();
  const badKeyOut = [];
  badKeySock.on('data', d => badKeyOut.push(d.toString('latin1')));
  await proxy.handleUpgrade({
    url: '/__agent-studio-preview/aaaaaaaaaaaaaaaaaaaa/ws',
    headers: { host: 'studio.local', upgrade: 'websocket', 'sec-websocket-key': 'bad' },
    rawHeaders: ['Host', 'studio.local'],
  }, badKeySock, Buffer.alloc(0));
  assert.match(badKeyOut.join(''), /400 Bad Request/);

  const badOriginSock = new PassThrough();
  const badOriginOut = [];
  badOriginSock.on('data', d => badOriginOut.push(d.toString('latin1')));
  await proxy.handleUpgrade({
    url: '/__agent-studio-preview/aaaaaaaaaaaaaaaaaaaa/ws',
    headers: { host: 'studio.local', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', origin: 'https://evil.attacker' },
    rawHeaders: ['Host', 'studio.local'],
  }, badOriginSock, Buffer.alloc(0));
  assert.match(badOriginOut.join(''), /403 Forbidden/);

  const muxBadAccept = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
  const proxy2 = createPreviewProxy({
    previewService: { previewDomain: '', resolveForProxy: () => ({ status: 200, session: fakeSession }), openTargetStream: async () => muxBadAccept },
    admit: () => ({ ok: true }),
  });
  const forgedSock = new PassThrough();
  const forgedOut = [];
  forgedSock.on('data', d => forgedOut.push(d.toString('latin1')));
  await proxy2.handleUpgrade({
    url: '/__agent-studio-preview/aaaaaaaaaaaaaaaaaaaa/ws',
    headers: { host: 'studio.local', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
    rawHeaders: ['Host', 'studio.local'],
  }, forgedSock, Buffer.alloc(0));
  muxBadAccept.push('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: WRONG=\r\n\r\n');
  await new Promise(r => setTimeout(r, 15));
  assert.match(forgedOut.join(''), /502 Upgrade Rejected/);

  assert.equal(
    createHash('sha1').update('dGhlIHNhbXBsZSBub25jZQ==258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64'),
    's3pPLMBiTxaQ9kYGzzhZRbK+xOo=',
  );
});
