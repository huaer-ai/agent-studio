// Acceptance tests for Phase B · M5 Zero-Hole Sandbox Port Preview Tunnel (E24, E25).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, Store, now } from '../../packages/dsh-agent-studio/store.mjs';
import { DaemonDeployer } from '../../packages/dsh-agent-studio/hosts/daemon-deployer.mjs';
import { DaemonHub, DAEMON_WS_PATH } from '../../packages/dsh-agent-studio/hosts/daemon-hub.mjs';
import { PreviewMuxSession } from '../../packages/agent-studio-extensions/preview/preview-mux.mjs';
import { PreviewWsHub, PREVIEW_WS_PATH } from '../../packages/agent-studio-extensions/preview/preview-ws-hub.mjs';
import { PreviewIsolationMode, PreviewService, PreviewState, validatePreviewPort } from '../../packages/agent-studio-extensions/preview/preview-service.mjs';
import { MODE_5A_COOKIE_NAME, MODE_5B_CSP, createPreviewProxy } from '../../packages/agent-studio-extensions/preview/preview-proxy.mjs';

function findDaemonBinary() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  const bin = join(process.cwd(), 'daemon', 'dist', `agent-studio-daemon-linux-${arch}`);
  return existsSync(bin) ? bin : null;
}

async function freeLoopbackPort() {
  const srv = net.createServer();
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise(resolve => srv.close(resolve));
  return port;
}

describe('M5 Zero-Hole Sandbox Port Preview Acceptance Suite (E24, E25)', () => {
  it('E24: real Node PreviewProxy <-> real Go Host Daemon (/agent-studio/preview-ws) & real Go PID 1 uds-bridge (--preview-socket) forward HTTP while hard-blocking port 18080 (E24)', async t => {
    const bin = findDaemonBinary();
    assert.ok(bin, 'compiled static Go daemon binary expected under daemon/dist');

    // 1) Local target web app simulating a dev server on 127.0.0.1:<appPort>.
    const appSrv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'leaked=1; Path=/' });
      res.end(`real-go-preview:${req.url}`);
    });
    await new Promise(resolve => appSrv.listen(0, '127.0.0.1', resolve));
    t.after(() => { appSrv.closeAllConnections?.(); appSrv.close(); });
    const appPort = appSrv.address().port;

    // 2) Verify real Go PID 1 `uds-bridge --preview-socket` binary directly over a Unix socket:
    //    connects outbound to preview.sock, forwards 127.0.0.1:<appPort>, and rejects 18080 & its own --listen port!
    const bridgeDir = mkdtempSync(join(tmpdir(), 'as-m5-b-'));
    t.after(() => rmSync(bridgeDir, { recursive: true, force: true }));
    const previewSock = join(bridgeDir, 'preview.sock');
    const listenPort = await freeLoopbackPort();
    const uSrv = net.createServer();
    const connPromise = new Promise(resolve => uSrv.once('connection', resolve));
    await new Promise(resolve => uSrv.listen(previewSock, resolve));
    t.after(() => uSrv.close());

    const bridgeProc = spawn(bin, [
      'uds-bridge', '--listen', `127.0.0.1:${listenPort}`,
      '--socket', join(bridgeDir, 'egress.sock'),
      '--preview-socket', previewSock,
    ], { stdio: 'ignore' });
    t.after(() => { try { bridgeProc.kill('SIGTERM'); } catch (err) { void err; } });

    const uConn = await connPromise;
    t.after(() => uConn.destroy());
    const bridgeMux = new PreviewMuxSession({
      onBinary: fn => uConn.on('data', fn),
      onClose: fn => uConn.once('close', () => fn('closed')),
      sendBinary: buf => uConn.write(buf),
      close: () => uConn.destroy(),
    });
    t.after(() => bridgeMux.close());

    await assert.rejects(() => bridgeMux.openStream({ port: 18080 }), { code: 'preview-port-forbidden' });
    await assert.rejects(() => bridgeMux.openStream({ port: listenPort }), { code: 'preview-port-forbidden' });
    const s = await bridgeMux.openStream({ port: appPort });
    s.write('GET /via-uds-bridge HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
    const chunks = [];
    for await (const c of s) chunks.push(c);
    assert.match(Buffer.concat(chunks).toString('utf8'), /real-go-preview:\/via-uds-bridge/);

    // 3) Full Central Node <-> Real Go Host Daemon over dedicated /agent-studio/preview-ws!
    const rootDir = mkdtempSync(join(tmpdir(), 'as-m5-c-'));
    const daemonState = mkdtempSync(join(tmpdir(), 'as-m5-d-'));
    t.after(() => { rmSync(rootDir, { recursive: true, force: true }); rmSync(daemonState, { recursive: true, force: true }); });
    const store = new Store(rootDir);
    t.after(() => store.close());
    const at = now();
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,docker_ready,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,1,?,?)`,
    ).run('h-go', store.principal, 'go-box', 'ssh', 'go-box', '[]', HostState.ready, 1, at, at);

    const daemons = new DaemonDeployer({ store, profiles: { assigned: () => null }, distDir: join(process.cwd(), 'daemon', 'dist') });
    let onlineResolve;
    const onlineReady = new Promise(resolve => { onlineResolve = resolve; });
    const daemonHub = new DaemonHub({ root: rootDir, store, daemons, onHostOnline: id => { if (id === 'h-go') onlineResolve(); } });
    const wsHub = new PreviewWsHub({ store, daemonHub });
    const hostTok = daemonHub.issueHostToken('h-go');
    const tokFile = join(daemonState, 'host.token');
    writeFileSync(tokFile, `${hostTok}\n`, { mode: 0o600 });

    const workspaces = {
      get: (_p, id) => ({ workspace_id: id, host_id: 'h-go', kind: EnvironmentKind.host, state: EnvironmentState.ready, connection: { state: ChannelState.connected } }),
    };
    const centralSrv = http.createServer();
    const upgradeHandlers = new Map();
    const fakeWebServer = {
      register: () => () => {},
      registerUpgrade: ({ path, handler }) => { upgradeHandlers.set(path, handler); return () => upgradeHandlers.delete(path); },
    };
    daemonHub.mount(fakeWebServer);
    wsHub.mount(fakeWebServer);

    let service;
    let proxy;
    centralSrv.on('request', (req, res) => { void proxy.handleHttp(req, res); });
    centralSrv.on('upgrade', (req, sock, head) => {
      const p = new URL(req.url, 'http://127.0.0.1').pathname;
      const fn = upgradeHandlers.get(p);
      if (fn) fn(req, sock, head);
      else sock.destroy();
    });
    await new Promise(resolve => centralSrv.listen(0, '127.0.0.1', resolve));
    t.after(() => { centralSrv.closeAllConnections?.(); centralSrv.close(); });
    const centralPort = centralSrv.address().port;

    service = new PreviewService({
      store, workspaces, daemons, daemonHub, wsHub,
      getCentralOrigin: () => `http://127.0.0.1:${centralPort}`,
    });
    t.after(() => { service.dispose(); daemonHub.dispose(); daemons.dispose(); });
    proxy = createPreviewProxy({
      previewService: service,
      admit: req => (req.headers['x-owner-ok'] === '1' ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 }),
    });

    const daemonProc = spawn(bin, [
      '--state-dir', daemonState,
      '--connect-url', `ws://127.0.0.1:${centralPort}${DAEMON_WS_PATH}`,
      '--host-id', 'h-go',
      '--token-file', tokFile,
    ], { stdio: 'ignore' });
    t.after(() => { try { daemonProc.kill('SIGTERM'); } catch (err) { void err; } });

    await onlineReady;
    assert.ok(upgradeHandlers.has(PREVIEW_WS_PATH));
    const opened = await service.open(store.principal, { workspace_id: 'env-host-1', port: appPort });
    assert.equal(opened.state, PreviewState.active);

    // Real HTTP GET through Central Preview Proxy -> /agent-studio/preview-ws -> Real Go Host Daemon -> 127.0.0.1:<appPort>!
    const res = await fetch(`http://127.0.0.1:${centralPort}/__agent-studio-preview/${opened.preview_id}/live`, {
      headers: { 'x-owner-ok': '1', cookie: 'dsh_owner=SECRET', authorization: 'Bearer SECRET' },
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'real-go-preview:/live');
    assert.equal(res.headers.get('content-security-policy'), MODE_5B_CSP);
    assert.equal(res.headers.get('set-cookie'), null);

    // Co-located central dsh loopback port & 18080 MUST be refused!
    assert.throws(() => validatePreviewPort(18080), { code: 'preview-port-forbidden' });
    const bad = await service.open(store.principal, { workspace_id: 'env-host-1', port: centralPort });
    const blockedRes = await fetch(`http://127.0.0.1:${centralPort}/__agent-studio-preview/${bad.preview_id}/`, {
      headers: { 'x-owner-ok': '1' },
    });
    assert.equal(blockedRes.status, 403);
  });

  it('E25: Mode 5A isolates domain & strips __Host-as_preview/Authorization; Mode 5B forces opaque CSP & strips Set-Cookie; suspend revokes immediately to 410 (E25)', async t => {
    const seen = [];
    const appSrv = http.createServer((req, res) => {
      seen.push({ cookie: req.headers.cookie, auth: req.headers.authorization });
      res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src *", 'set-cookie': 'toss=1; Path=/' });
      res.end('ok');
    });
    await new Promise(resolve => appSrv.listen(0, '127.0.0.1', resolve));
    t.after(() => { appSrv.closeAllConnections?.(); appSrv.close(); });
    const appPort = appSrv.address().port;

    const dir = mkdtempSync(join(tmpdir(), 'as-m5-e25-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(dir);
    t.after(() => store.close());

    // Pair PreviewService directly with a real loopback socket bridge for Mode 5A & Mode 5B verification.
    const fakeWsHub = {
      getSession: () => ({
        openStream: async ({ port }) => {
          const sock = net.createConnection({ host: '127.0.0.1', port });
          await new Promise((resolve, reject) => { sock.once('connect', resolve); sock.once('error', reject); });
          return sock;
        },
      }),
      ensureHostChannel: async () => fakeWsHub.getSession(),
      disconnectHost: () => {},
      dispose: () => {},
    };
    let connState = ChannelState.connected;
    const workspaces = {
      get: (_p, id) => ({ workspace_id: id, host_id: 'h1', kind: EnvironmentKind.sandbox, state: EnvironmentState.ready, connection: { state: connState } }),
    };
    const daemons = {
      getClient: () => ({
        previewChannelOpen: async () => ({ connected: true }),
        previewStatus: async () => ({ connected: true, env_bridges: { env1: true } }),
        previewCloseEnv: async () => ({ closed: true }),
      }),
    };
    const daemonHub = { isOnline: () => true };

    const svc5a = new PreviewService({ store, workspaces, daemons, daemonHub, wsHub: fakeWsHub, previewDomain: 'preview-studio.example.net' });
    t.after(() => svc5a.dispose());
    const proxy5a = createPreviewProxy({ previewService: svc5a, admit: () => ({ peer: { principal: { kind: 'owner' } } }) });
    const srv5a = http.createServer((req, res) => { void proxy5a.handleHttp(req, res); });
    await new Promise(resolve => srv5a.listen(0, '127.0.0.1', resolve));
    t.after(() => { srv5a.closeAllConnections?.(); srv5a.close(); });

    const lease5a = await svc5a.open(store.principal, { workspace_id: 'env1', port: appPort });
    assert.equal(lease5a.mode, PreviewIsolationMode.isolatedDomain);
    const u5a = new URL(lease5a.url);
    const reqHost = (p, hdrs = {}) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: srv5a.address().port, path: p, headers: { host: `${lease5a.preview_id}.preview-studio.example.net`, ...hdrs } }, res => {
        const b = [];
        res.on('data', c => b.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(b).toString('utf8') }));
      });
      r.on('error', reject);
      r.end();
    });
    const ex = await reqHost(`${u5a.pathname}${u5a.search}`);
    assert.equal(ex.status, 302);
    const ck = String(ex.headers['set-cookie']).split(';')[0];
    assert.ok(ck.startsWith(`${MODE_5A_COOKIE_NAME}=`));
    assert.equal((await reqHost(`${u5a.pathname}${u5a.search}`)).status, 401, 'handoff_code must be single-use');

    const ok5a = await reqHost('/', { cookie: `${ck}; app=1`, authorization: 'Bearer OWNER' });
    assert.equal(ok5a.status, 200);
    assert.equal(seen[0].cookie, 'app=1');
    assert.equal(seen[0].auth, undefined);

    // Suspend environment -> instant 410 Gone Fail-Closed!
    connState = ChannelState.suspended;
    svc5a.revokeEnvironment('env1', 'channel-disconnected');
    assert.equal((await reqHost('/', { cookie: ck })).status, 410);
  });
});
