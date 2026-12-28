// Wave 3 · PR 2/4 Regression Tests: Zero-Config Mode 5A `*.localhost` SPA & HMR Preview (Product-P0-7).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ChannelState, EnvironmentKind, EnvironmentState, Store } from '../../dsh-agent-studio/ext-sdk.mjs';
import { PreviewIsolationMode, PreviewService } from './preview-service.mjs';
import { MODE_5A_COOKIE_NAME, MODE_5A_LOCAL_COOKIE_NAME, createPreviewProxy } from './preview-proxy.mjs';
import { PreviewWsHub } from './preview-ws-hub.mjs';
import net from 'node:net';

function startAppServer(t, handler, onUpgrade) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler);
    if (onUpgrade) srv.on('upgrade', onUpgrade);
    srv.listen(0, '127.0.0.1', () => {
      t.after(() => { srv.closeAllConnections?.(); srv.close(); });
      resolve(srv.address().port);
    });
    srv.on('error', reject);
  });
}

function makeLocalFixture(t, { appPort }) {
  const dir = mkdtempSync(join(tmpdir(), 'as-w3-localhost-pv-'));
  const store = new Store(join(dir, 'bindings.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const ws = {
    workspace_id: 'env-spa', host_id: 'h1', kind: EnvironmentKind.sandbox,
    state: EnvironmentState.ready, connection: { state: ChannelState.connected },
  };
  const workspaces = { get: (_p, id) => { assert.equal(id, 'env-spa'); return ws; }, onEvent: () => () => {} };
  const fakeMux = {
    closed: false,
    openStream: async meta => new Promise((resolve, reject) => {
      assert.equal(meta.port, appPort);
      const sock = net.createConnection({ host: '127.0.0.1', port: appPort }, () => resolve(sock));
      sock.on('error', reject);
    }),
  };
  const wsHub = new PreviewWsHub({ store, daemonHub: { verifyToken: () => true } });
  wsHub.getSession = () => fakeMux;
  wsHub.ensureHostChannel = async () => fakeMux;
  const daemons = {
    getClient: () => ({
      previewChannelOpen: async () => ({ ok: true }),
      previewStatus: async () => ({ env_bridges: { 'env-spa': true } }),
      previewCloseEnv: async () => ({ ok: true }),
    }),
  };
  const service = new PreviewService({
    store, workspaces, daemons, daemonHub: { isOnline: () => true }, wsHub,
    previewDomain: 'localhost',
    getCentralOrigin: () => 'http://127.0.0.1:4100',
  });
  t.after(() => service.dispose());
  const proxy = createPreviewProxy({ previewService: service, admit: () => ({ rejection: 401 }) });
  return { service, proxy, principal: store.principal };
}

describe('Wave 3 PR 2/4: Zero-Config Mode 5A *.localhost SPA & HMR Preview', () => {
  it('auto-binds local listener on mount, exchanges handoff with safe ?next, proxies SPA + HMR WS & strips cookies', async t => {
    const seen = [];
    const appPort = await startAppServer(
      t,
      (req, res) => {
        seen.push({ url: req.url, cookie: req.headers.cookie, auth: req.headers.authorization });
        res.writeHead(200, {
          'content-type': 'text/html',
          'set-cookie': [
            'spa_theme=dark; Path=/',
            `${MODE_5A_LOCAL_COOKIE_NAME}=forged; Path=/`,
            'bad_domain=1; Domain=localhost; Path=/',
          ],
        });
        res.end(`spa:${req.url}`);
      },
      (req, sock) => {
        const key = req.headers['sec-websocket-key'];
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        sock.end();
      },
    );

    const fx = makeLocalFixture(t, { appPort });
    const fakeWebServer = { register: () => () => {}, registerUpgrade: () => () => {} };
    const unmount = fx.proxy.mount(fakeWebServer, { listen: '' });
    t.after(() => unmount());

    // Wait briefly for ephemeral 127.0.0.1:0 listener to report its bound port to PreviewService.
    for (let i = 0; i < 40 && !fx.service.localPort; i += 1) await new Promise(r => setTimeout(r, 10));
    assert.ok(Number.isInteger(fx.service.localPort) && fx.service.localPort > 0, 'mount auto-bound localPreviewPort');

    const opened = await fx.service.open(fx.principal, { workspace_id: 'env-spa', port: appPort });
    assert.equal(opened.mode, PreviewIsolationMode.isolatedDomain);
    assert.equal(opened.base_url, `http://${opened.preview_id}.localhost:${fx.service.localPort}/`);
    assert.ok(opened.url.startsWith(`http://${opened.preview_id}.localhost:${fx.service.localPort}/__agent-studio-preview/auth?code=`));

    const hostHeader = `${opened.preview_id}.localhost:${fx.service.localPort}`;
    const port = fx.service.localPort;
    const reqLocal = (path, headers = {}) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path, headers: { host: hostHeader, ...headers } }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      });
      r.on('error', reject);
      r.end();
    });

    // 1) Exchange handoff with ?next=/dashboard?tab=1 -> sets non-Secure local HttpOnly cookie and redirects to /dashboard?tab=1.
    const handoffUrl = new URL(opened.url);
    const authRes = await reqLocal(`${handoffUrl.pathname}${handoffUrl.search}&next=%2Fdashboard%3Ftab%3D1`);
    assert.equal(authRes.status, 302);
    assert.equal(authRes.headers.location, '/dashboard?tab=1');
    const setCookie = String(authRes.headers['set-cookie'] ?? '');
    assert.ok(setCookie.includes(`${MODE_5A_LOCAL_COOKIE_NAME}=`) && setCookie.includes('HttpOnly') && !setCookie.includes('Secure'));
    const localCookie = setCookie.split(';')[0];

    // 2) Open-redirect guard on ?next=//evil.com -> forces redirect to '/'.
    const opened2 = await fx.service.open(fx.principal, { workspace_id: 'env-spa', port: appPort });
    const h2 = new URL(opened2.url);
    const openRedir = await new Promise((resolve, reject) => {
      const r = http.request({
        host: '127.0.0.1', port, path: `${h2.pathname}${h2.search}&next=%2F%2Fevil.example`,
        headers: { host: `${opened2.preview_id}.localhost:${port}` },
      }, res => { res.resume(); resolve({ status: res.statusCode, loc: res.headers.location }); });
      r.on('error', reject);
      r.end();
    });
    assert.equal(openRedir.status, 302);
    assert.equal(openRedir.loc, '/');

    // 3) Root SPA asset request strips BOTH preview cookies & Authorization upstream and filters forged/Domain Set-Cookie downstream.
    const spaRes = await reqLocal('/assets/index.js', {
      cookie: `${localCookie}; ${MODE_5A_COOKIE_NAME}=leaked; spa_sess=ok`,
      authorization: 'Bearer SECRET',
    });
    assert.equal(spaRes.status, 200);
    assert.equal(spaRes.body, 'spa:/assets/index.js');
    assert.equal(seen[0].auth, undefined);
    assert.equal(seen[0].cookie, 'spa_sess=ok', 'strips both local & __Host preview cookies while preserving app cookie');
    const downstreamCookies = Array.isArray(spaRes.headers['set-cookie']) ? spaRes.headers['set-cookie'] : [spaRes.headers['set-cookie']];
    assert.deepEqual(downstreamCookies, ['spa_theme=dark; Path=/'], 'strips forged preview cookie and Domain= cookie');

    // 4) HMR WebSocket upgrade: rejects evil origin (403) and missing cookie (401), accepts exact *.localhost:<port> Origin (101)!
    const wsKey = 'dGhlIHNhbXBsZSBub25jZQ==';
    const tryWs = (origin, cookie) => new Promise((resolve, reject) => {
      const r = http.request({
        host: '127.0.0.1', port, path: '/@vite/hmr',
        headers: {
          host: hostHeader, upgrade: 'websocket', connection: 'Upgrade',
          'sec-websocket-key': wsKey, 'sec-websocket-version': '13',
          ...(origin ? { origin } : {}),
          ...(cookie ? { cookie } : {}),
        },
      });
      r.on('upgrade', (_res, sock) => { sock.destroy(); resolve(101); });
      r.on('response', res => { res.resume(); resolve(res.statusCode); });
      r.on('error', reject);
      r.end();
    });
    assert.equal(await tryWs(`http://evil.localhost:${port}`, localCookie), 403);
    assert.equal(await tryWs(`http://127.0.0.1:${port}`, localCookie), 403);
    assert.equal(await tryWs(`http://${hostHeader}`, ''), 401);
    assert.equal(await tryWs(`http://${hostHeader}`, localCookie), 101);
  });
});
