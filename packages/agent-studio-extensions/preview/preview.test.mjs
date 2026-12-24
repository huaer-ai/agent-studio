// Phase B · M5 Central Preview Proxy, Mode 5A/5B Isolation, Quotas, Fail-Closed Revocation & Mux tests (I14, F12).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createConnection } from 'node:net';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, Store, StudioError, now } from '../../dsh-agent-studio/ext-sdk.mjs';
import {
  FRAME_DATA, FRAME_HALF_CLOSE, FRAME_OPEN, FRAME_OPEN_OK, FRAME_WINDOW_UPDATE,
  MAX_FRAME_PAYLOAD, PreviewMuxSession,
} from './preview-mux.mjs';
import { PreviewWsHub } from './preview-ws-hub.mjs';
import { PreviewIsolationMode, PreviewService, PreviewState, validatePreviewPort } from './preview-service.mjs';
import { MODE_5A_COOKIE_NAME, MODE_5B_CSP, createPreviewProxy } from './preview-proxy.mjs';
import { dispatchPreviewRpc } from '../../dsh-agent-studio/ext-test-sdk.mjs';
import { buildStudioEventSnapshot, createPreviewRuntime } from '../../dsh-agent-studio/ext-test-sdk.mjs';

/** In-memory bidirectional binary transport pairing PreviewMuxSession (central) with a mock host mux responder. */
function makeMockHostMux(onOpenStream) {
  let centralOnBin = null;
  let centralOnClose = null;
  let closed = false;
  const streams = new Map();

  const sendToCentral = (type, id, payload = Buffer.alloc(0)) => {
    if (closed) return;
    const frame = Buffer.allocUnsafe(9 + payload.length);
    frame[0] = type;
    frame.writeUInt32BE(id >>> 0, 1);
    frame.writeUInt32BE(payload.length >>> 0, 5);
    if (payload.length > 0) payload.copy(frame, 9);
    centralOnBin?.(frame);
  };

  let acc = Buffer.alloc(0);
  const handleCentralFrame = (type, id, payload) => {
    if (type === FRAME_OPEN) {
      const meta = JSON.parse(payload.toString('utf8'));
      const emitter = new EventEmitter();
      emitter.writeToCentral = chunk => {
        for (let off = 0; off < chunk.length; off += MAX_FRAME_PAYLOAD) {
          sendToCentral(FRAME_DATA, id, chunk.subarray(off, off + MAX_FRAME_PAYLOAD));
        }
      };
      emitter.endToCentral = () => sendToCentral(FRAME_HALF_CLOSE, id);
      streams.set(id, emitter);
      sendToCentral(FRAME_OPEN_OK, id);
      onOpenStream(meta, emitter);
    } else if (type === FRAME_DATA) {
      streams.get(id)?.emit('data', payload);
    } else if (type === FRAME_HALF_CLOSE) {
      streams.get(id)?.emit('end');
    } else if (type === FRAME_WINDOW_UPDATE) {
      streams.get(id)?.emit('window', payload.readUInt32BE(0));
    }
  };

  const transport = {
    onBinary(fn) { centralOnBin = fn; },
    onClose(fn) { centralOnClose = fn; },
    sendBinary(buf) {
      acc = Buffer.concat([acc, buf]);
      while (acc.length >= 9) {
        const type = acc[0];
        const id = acc.readUInt32BE(1);
        const len = acc.readUInt32BE(5);
        if (acc.length < 9 + len) break;
        const payload = acc.subarray(9, 9 + len);
        acc = acc.subarray(9 + len);
        handleCentralFrame(type, id, payload);
      }
    },
    close() { if (!closed) { closed = true; centralOnClose?.('closed'); } },
  };
  return new PreviewMuxSession(transport);
}

/** Connect a mock mux stream to a real local HTTP server running on 127.0.0.1:<port>. */
async function startAppServer(t, handler) {
  const srv = http.createServer(handler);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  return srv.address().port;
}

function makeProxyFixture(t, { previewDomain = '', appPort, bridgeReady = true, online = true, kind = EnvironmentKind.sandbox } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'as-m5-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());
  const principal = store.principal;
  const at = now();
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,docker_ready,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,1,?,?)`,
  ).run('h1', principal, 'box-m5', 'ssh', 'box-m5', '[]', HostState.ready, 1, at, at);

  let connState = ChannelState.connected;
  const wsListeners = new Set();
  const hostListeners = new Set();
  const workspaces = {
    get: (_p, id) => {
      if (id !== 'env1') throw new Error('workspace-not-found');
      return { workspace_id: 'env1', host_id: 'h1', kind, state: EnvironmentState.ready, connection: { state: connState } };
    },
    onEvent: fn => { wsListeners.add(fn); return () => wsListeners.delete(fn); },
    emit: ev => { for (const fn of wsListeners) fn(ev); },
  };
  const hosts = {
    onEvent: fn => { hostListeners.add(fn); return () => hostListeners.delete(fn); },
    emit: ev => { for (const fn of hostListeners) fn(ev); },
  };
  const closeEnvCalls = [];
  const mux = makeMockHostMux((meta, st) => {
    const sock = createConnection({ host: '127.0.0.1', port: meta.port });
    st.on('data', chunk => sock.write(chunk));
    st.on('end', () => sock.end());
    sock.on('data', chunk => st.writeToCentral(chunk));
    sock.on('end', () => st.endToCentral());
    sock.on('error', () => st.endToCentral());
  });
  t.after(() => mux.close());

  const daemons = {
    getClient: id => (id === 'h1' ? {
      closed: false,
      previewChannelOpen: async () => ({ connected: true, active_streams: 0 }),
      previewStatus: async () => ({ connected: true, active_streams: 0, env_bridges: { env1: bridgeReady } }),
      previewCloseEnv: async envId => { closeEnvCalls.push(envId); return { env_id: envId, closed: true }; },
    } : undefined),
  };
  const daemonHub = { isOnline: id => online && id === 'h1', verifyToken: () => true };
  let clock = 1_700_000_000_000;
  const wsHub = {
    getSession: id => (id === 'h1' ? mux : null),
    ensureHostChannel: async () => mux,
    disconnectHost: () => {},
    mount: () => () => {},
    dispose: () => {},
  };
  const service = new PreviewService({
    store, workspaces, daemons, daemonHub, wsHub, previewDomain,
    getCentralOrigin: () => 'http://127.0.0.1:9000',
    nowFn: () => clock,
  });
  t.after(() => service.dispose());
  workspaces.onEvent(ev => {
    if (ev.type === 'removed' || (ev.type === 'connection' && ev.state === ChannelState.suspended)) {
      service.revokeEnvironment(ev.workspace_id, ev.code ?? ev.type);
    }
  });
  const proxy = createPreviewProxy({
    previewService: service,
    admit: req => (req.headers['x-owner-ok'] === '1' ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 }),
  });
  return {
    store, principal, workspaces, hosts, service, proxy, closeEnvCalls,
    setConnState: s => { connState = s; },
    advanceMs: ms => { clock += ms; },
  };
}

describe('M5 Zero-Hole Preview Proxy (Mode 5A/5B, Quotas, Fail-Closed & RPC)', () => {
  it('enforces port guard (18080 & privileged), bridge fallback, reverse-WS requirement, quotas & TTL', async t => {
    assert.throws(() => validatePreviewPort(18080), { code: 'preview-port-forbidden' });
    assert.throws(() => validatePreviewPort(80), { code: 'preview-port-forbidden' });
    assert.equal(validatePreviewPort(5173), 5173);

    const noBridge = makeProxyFixture(t, { bridgeReady: false });
    await assert.rejects(() => noBridge.service.open(noBridge.principal, { workspace_id: 'env1', port: 3000 }), { code: 'preview-bridge-unsupported' });

    const sshOnly = makeProxyFixture(t, { online: false });
    await assert.rejects(() => sshOnly.service.open(sshOnly.principal, { workspace_id: 'env1', port: 3000 }), { code: 'preview-requires-reverse-ws' });

    const fx = makeProxyFixture(t, { bridgeReady: true });
    const p1 = await dispatchPreviewRpc('preview.open', { workspace_id: 'env1', port: 3001 }, undefined, fx.principal, { previews: fx.service });
    const p2 = await dispatchPreviewRpc('preview.open', { workspace_id: 'env1', port: 3002 }, undefined, fx.principal, { previews: fx.service });
    const p3 = await dispatchPreviewRpc('preview.open', { workspace_id: 'env1', port: 3003 }, undefined, fx.principal, { previews: fx.service });
    assert.equal(p1.state, PreviewState.active);
    assert.equal(p1.mode, PreviewIsolationMode.cspSandbox);
    assert.equal(buildStudioEventSnapshot({ principal: fx.principal, previews: fx.service }).summary.previews.active, 3);
    await assert.rejects(
      () => dispatchPreviewRpc('preview.open', { workspace_id: 'env1', port: 3004 }, undefined, fx.principal, { previews: fx.service }),
      { code: 'preview-quota-exceeded' },
    );

    const ext = await dispatchPreviewRpc('preview.extend', { preview_id: p1.preview_id, ttl_minutes: 60 }, undefined, fx.principal, { previews: fx.service });
    assert.ok(ext.expires_at > p1.expires_at);
    await dispatchPreviewRpc('preview.close', { preview_id: p2.preview_id }, undefined, fx.principal, { previews: fx.service });
    await dispatchPreviewRpc('preview.close', { preview_id: p3.preview_id }, undefined, fx.principal, { previews: fx.service });

    // Expire p1 via virtual clock -> resolveForProxy returns 410 Gone.
    fx.advanceMs(65 * 60 * 1000);
    assert.equal(fx.service.resolveForProxy(p1.preview_id).status, 410);
  });

  it('Mode 5B forces opaque CSP sandbox, strips Cookie/Authorization upstream & Set-Cookie downstream on 200 and 500, and revokes Fail-Closed on suspend', async t => {
    const seenHeaders = [];
    const appPort = await startAppServer(t, (req, res) => {
      seenHeaders.push({ url: req.url, cookie: req.headers.cookie, auth: req.headers.authorization });
      const status = req.url === '/err' ? 500 : 200;
      res.writeHead(status, {
        'content-type': 'text/html',
        'content-security-policy': "default-src * 'unsafe-inline' 'unsafe-eval'",
        'set-cookie': 'evil=1; Path=/',
      });
      res.end(status === 500 ? 'boom' : '<h1>sandbox-app</h1>');
    });
    const fx = makeProxyFixture(t, { previewDomain: '', appPort });
    const proxySrv = http.createServer((req, res) => { void fx.proxy.handleHttp(req, res); });
    await new Promise(resolve => proxySrv.listen(0, '127.0.0.1', resolve));
    t.after(() => { proxySrv.closeAllConnections?.(); proxySrv.close(); });
    const proxyBase = `http://127.0.0.1:${proxySrv.address().port}`;

    const opened = await fx.service.open(fx.principal, { workspace_id: 'env1', port: appPort });
    assert.equal(opened.mode, PreviewIsolationMode.cspSandbox);

    // Unauthenticated request rejected with 401.
    const unauth = await fetch(`${proxyBase}/__agent-studio-preview/${opened.preview_id}/hello`);
    assert.equal(unauth.status, 401);

    // Authenticated Mode 5B request: strips Cookie & Authorization upstream, strips Set-Cookie & overwrites CSP downstream.
    const r200 = await fetch(`${proxyBase}/__agent-studio-preview/${opened.preview_id}/hello`, {
      headers: { 'x-owner-ok': '1', cookie: 'dsh_session=TOPSECRET', authorization: 'Bearer MASTER_KEY' },
    });
    assert.equal(r200.status, 200);
    assert.equal(await r200.text(), '<h1>sandbox-app</h1>');
    assert.equal(r200.headers.get('content-security-policy'), MODE_5B_CSP);
    assert.equal(r200.headers.get('content-security-policy').includes('allow-same-origin'), false);
    assert.equal(r200.headers.get('set-cookie'), null);
    assert.equal(r200.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(r200.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(seenHeaders[0].cookie, undefined, 'Mode 5B MUST strip Cookie before reaching sandbox');
    assert.equal(seenHeaders[0].auth, undefined, 'Mode 5B MUST strip Authorization before reaching sandbox');

    // Even 500 responses must overwrite CSP and strip Set-Cookie.
    const r500 = await fetch(`${proxyBase}/__agent-studio-preview/${opened.preview_id}/err`, { headers: { 'x-owner-ok': '1' } });
    assert.equal(r500.status, 500);
    assert.equal(r500.headers.get('content-security-policy'), MODE_5B_CSP);
    assert.equal(r500.headers.get('set-cookie'), null);

    // Fail-Closed revocation when EnvironmentChannel suspends -> immediate 410 Gone + daemon previewCloseEnv!
    fx.setConnState(ChannelState.suspended);
    fx.workspaces.emit({ type: 'connection', workspace_id: 'env1', state: ChannelState.suspended, code: 'container-destroyed-externally' });
    const afterSuspend = await fetch(`${proxyBase}/__agent-studio-preview/${opened.preview_id}/hello`, { headers: { 'x-owner-ok': '1' } });
    assert.equal(afterSuspend.status, 410);
    assert.deepEqual(fx.closeEnvCalls, ['env1']);
  });

  it('Mode 5A exchanges single-use 30s handoff_code for __Host-as_preview cookie and strips preview cookie & auth before sandbox', async t => {
    const seen = [];
    const appPort = await startAppServer(t, (req, res) => {
      seen.push({ url: req.url, cookie: req.headers.cookie, auth: req.headers.authorization });
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('mode-5a-ok');
    });
    const fx = makeProxyFixture(t, { previewDomain: 'preview-studio.example.net', appPort });
    const proxySrv = http.createServer((req, res) => { void fx.proxy.handleHttp(req, res); });
    await new Promise(resolve => proxySrv.listen(0, '127.0.0.1', resolve));
    t.after(() => { proxySrv.closeAllConnections?.(); proxySrv.close(); });
    const port = proxySrv.address().port;

    const opened = await fx.service.open(fx.principal, { workspace_id: 'env1', port: appPort });
    assert.equal(opened.mode, PreviewIsolationMode.isolatedDomain);
    const handoffUrl = new URL(opened.url);
    const hostHeader = `${opened.preview_id}.preview-studio.example.net`;

    // Helper using node:http so we can supply arbitrary Mode 5A Host header cleanly.
    const req5a = (path, headers = {}) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path, headers: { host: hostHeader, ...headers } }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      });
      r.on('error', reject);
      r.end();
    });

    // 1) Exchange one-time handoff code -> 302 to / with __Host-as_preview HttpOnly Secure SameSite=Lax cookie.
    const authRes = await req5a(`${handoffUrl.pathname}${handoffUrl.search}`);
    assert.equal(authRes.status, 302);
    assert.equal(authRes.headers.location, '/');
    const setCookie = String(authRes.headers['set-cookie'] ?? '');
    assert.ok(setCookie.includes(`${MODE_5A_COOKIE_NAME}=`) && setCookie.includes('HttpOnly') && setCookie.includes('Secure'));
    const previewCookie = setCookie.split(';')[0];

    // 2) Replaying the same handoff_code MUST be rejected with 401!
    const replay = await req5a(`${handoffUrl.pathname}${handoffUrl.search}`);
    assert.equal(replay.status, 401);

    // 3) Proxied request carrying __Host-as_preview + sandbox app cookie + Authorization:
    //    strips __Host-as_preview and Authorization, preserves sandbox's own app_pref cookie!
    const okRes = await req5a('/dashboard', {
      cookie: `${previewCookie}; app_pref=dark`,
      authorization: 'Bearer CENTRAL_OWNER_TOKEN',
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body, 'mode-5a-ok');
    assert.equal(seen[0].auth, undefined, 'Mode 5A MUST strip Authorization');
    assert.equal(seen[0].cookie, 'app_pref=dark', 'Mode 5A MUST strip __Host-as_preview while keeping app cookie');

    // 4) Verify PreviewWsHub upgrade rejects unauthenticated host connections cleanly.
    const hub = new PreviewWsHub({ store: fx.store, daemonHub: { verifyToken: () => false } });
    const upgSrv = http.createServer();
    upgSrv.on('upgrade', (req, sock, head) => {
      let fn;
      hub.mount({ registerUpgrade: ({ handler }) => { fn = handler; return () => {}; } });
      fn(req, sock, head);
    });
    await new Promise(resolve => upgSrv.listen(0, '127.0.0.1', resolve));
    t.after(() => { upgSrv.closeAllConnections?.(); upgSrv.close(); });
    const badUpg = await new Promise(resolve => {
      const r = http.request({
        host: '127.0.0.1', port: upgSrv.address().port, path: '/agent-studio/preview-ws',
        headers: { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': createHash('sha1').update('k').digest('base64'), 'sec-websocket-version': '13' },
      });
      r.on('response', res => resolve(res.statusCode));
      r.end();
    });
    assert.equal(badUpg, 401);

    // 5) Verify createPreviewRuntime wires host & workspace revocation hooks cleanly.
    const rt = createPreviewRuntime({ store: fx.store, hosts: fx.hosts, workspaces: fx.workspaces, daemons: { getClient: () => undefined } });
    rt.dispose();
  });

  it('tears down half-open preview-ws channels on peer FIN (no EPIPE zombie) and transparently reopens stale channels', async t => {
    const fx = makeProxyFixture(t);
    const hub = new PreviewWsHub({ store: fx.store, daemonHub: { verifyToken: () => true } });
    let upgradeFn;
    hub.mount({ registerUpgrade: ({ handler }) => { upgradeFn = handler; return () => {}; } });
    const srv = http.createServer();
    srv.on('upgrade', (req, sock, head) => upgradeFn(req, sock, head));
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    t.after(() => { hub.dispose(); srv.closeAllConnections?.(); srv.close(); });

    const clientSock = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: srv.address().port, path: '/agent-studio/preview-ws',
        headers: {
          upgrade: 'websocket', connection: 'Upgrade',
          authorization: 'Bearer ' + 'a'.repeat(40),
          'x-agent-studio-host-id': 'h1',
          'sec-websocket-key': createHash('sha1').update('half-open-test').digest('base64'),
          'sec-websocket-version': '13',
        },
      });
      req.on('upgrade', (_res, sock) => resolve(sock));
      req.on('error', reject);
      req.end();
    });
    assert.ok(hub.getSession('h1'), 'preview-ws session should be registered after upgrade');

    // Simulate Go daemon 60s idle reap or restart: raw TCP FIN without WS Close frame.
    const closedPromise = new Promise(resolve => hub.getSession('h1').onClose(resolve));
    clientSock.end();
    await Promise.race([
      closedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('half-open preview-ws session lingered after peer FIN')), 1500)),
    ]);
    assert.equal(hub.getSession('h1'), null, 'stale preview-ws session must be evicted immediately on peer FIN');
    clientSock.destroy();

    // Also verify openTargetStream retries once when a reused cached mux closes right at openStream time.
    let reopenCalls = 0;
    const staleMux = { closed: false, async openStream() { this.closed = true; throw new StudioError('preview-unavailable', 'preview channel closed: write EPIPE'); } };
    const freshStream = { once() {}, destroy() {} };
    const freshMux = { closed: false, async openStream() { return freshStream; } };
    const fakeWsHub = {
      getSession: () => (reopenCalls === 0 ? staleMux : freshMux),
      async ensureHostChannel() { reopenCalls += 1; return freshMux; },
    };
    const svc = new PreviewService({
      store: fx.store, workspaces: fx.workspaces, wsHub: fakeWsHub,
      daemons: { getClient: () => ({ previewChannelOpen: async () => ({ connected: true }) }) },
      getCentralOrigin: () => 'http://127.0.0.1:4100',
    });
    t.after(() => svc.dispose());
    const dummyLease = { state: PreviewState.active, host_id: 'h1', environment_id: 'env1', kind: 'sandbox', target_port: 18925, activeSockets: new Set() };
    const st = await svc.openTargetStream(dummyLease);
    assert.equal(st, freshStream);
    assert.equal(reopenCalls, 1);
  });
});
