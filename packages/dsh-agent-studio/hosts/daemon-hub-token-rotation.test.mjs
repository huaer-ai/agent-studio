// #189 regression tests: Reverse WebSocket token rotation & revocation MUST close pending
// handshakes and prevent revoked/stale-token connections from hijacking `hub.live` or DB state.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, now } from '../store.mjs';
import { DaemonHub, DAEMON_WS_PATH } from './daemon-hub.mjs';

function encodeClientTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = randomBytes(4);
  const len = payload.length;
  let hdr;
  if (len < 126) { hdr = Buffer.allocUnsafe(2); hdr[0] = 0x81; hdr[1] = 0x80 | len; }
  else { hdr = Buffer.allocUnsafe(4); hdr[0] = 0x81; hdr[1] = 0x80 | 126; hdr.writeUInt16BE(len, 2); }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([hdr, mask, masked]);
}

function dialRawWS(port, hostId, token) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let upgraded = false;
    let buf = Buffer.alloc(0);
    let closed = false;
    let closeResolve;
    const closedPromise = new Promise(r => { closeResolve = r; });
    let reqResolve;
    const firstRequest = new Promise(r => { reqResolve = r; });
    const drainFrames = () => {
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (opcode === 0x1 && reqResolve) {
          const fn = reqResolve; reqResolve = null;
          fn(JSON.parse(payload.toString('utf8')));
        }
      }
    };
    sock.on('error', err => { if (!upgraded) reject(err); });
    sock.on('close', () => { closed = true; closeResolve(); });
    sock.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const statusLine = buf.subarray(0, idx).toString('utf8').split('\r\n')[0];
        buf = buf.subarray(idx + 4);
        upgraded = true;
        resolve({
          statusLine,
          sock,
          firstRequest,
          closedPromise,
          isClosed: () => closed,
          sendJson: obj => { if (!sock.destroyed) sock.write(encodeClientTextFrame(JSON.stringify(obj))); },
        });
        drainFrames();
        return;
      }
      drainFrames();
    });
    sock.once('connect', () => {
      const key = randomBytes(16).toString('base64');
      sock.write(
        `GET ${DAEMON_WS_PATH} HTTP/1.1\r\n`
        + `Host: 127.0.0.1:${port}\r\n`
        + `Upgrade: websocket\r\n`
        + `Connection: Upgrade\r\n`
        + `Sec-WebSocket-Key: ${key}\r\n`
        + `Sec-WebSocket-Version: 13\r\n`
        + `Authorization: Bearer ${token}\r\n`
        + `X-Agent-Studio-Host-Id: ${hostId}\r\n\r\n`,
      );
    });
  });
}

async function setupHub(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-hub-189-'));
  const store = new Store(dir);
  const hostId = 'host-rot-1';
  const identity = 'a'.repeat(64);
  const ts = now();
  store.db.prepare(
    'INSERT INTO hosts(host_id,principal_id,name,transport,alias,state,generation,identity,arch,docker_ready,tools_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(hostId, 'owner', 'rot-host', 'ssh', 'ws://test', 'ready', 1, identity, 'linux/amd64', 1, '{}', ts, ts);

  const registered = [];
  const disconnected = [];
  const daemons = {
    clients: new Map(),
    registerClient(id, c) { this.clients.set(id, c); registered.push(c); },
    disconnectHost(id) { this.clients.delete(id); disconnected.push(id); },
  };
  let onlineCount = 0;
  const hub = new DaemonHub({ root: dir, store, daemons, onHostOnline: async () => { onlineCount += 1; } });

  let upgradeHandler = null;
  const webServer = {
    registerUpgrade({ path, handler }) {
      assert.equal(path, DAEMON_WS_PATH);
      upgradeHandler = handler;
      return () => { upgradeHandler = null; };
    },
  };
  hub.mount(webServer);
  const server = http.createServer();
  server.on('upgrade', (req, sock, head) => upgradeHandler?.(req, sock, head));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  t.after(async () => {
    hub.dispose();
    await new Promise(r => server.close(r));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { hub, store, hostId, identity, port, registered, disconnected, getOnlineCount: () => onlineCount };
}

test('#189: token rotation closes in-flight pending handshake and blocks old connection from hijacking hub.live', async t => {
  const { hub, hostId, identity, port, registered, getOnlineCount } = await setupHub(t);
  const tok1 = hub.issueHostToken(hostId);

  // Old daemon upgrades while holding daemon.info() in flight (pending state).
  const oldConn = await dialRawWS(port, hostId, tok1);
  assert.match(oldConn.statusLine, /^HTTP\/1\.1 101 /);
  const req1 = await oldConn.firstRequest;
  assert.equal(hub.pending.get(hostId)?.size, 1);
  assert.equal(hub.isOnline(hostId), false);

  // Rotate token via stageHostToken.commit() while oldConn is still pending.
  const staged = hub.stageHostToken(hostId);
  staged.commit();

  // Pending socket MUST be closed immediately and purged from pending map.
  await Promise.race([
    oldConn.closedPromise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('pending socket was not closed on token rotation')), 2000)),
  ]);
  assert.equal(hub.pending.has(hostId), false);
  // Even if the old peer tries to send a late daemon.info reply, it can never reach live.
  oldConn.sendJson({ jsonrpc: '2.0', id: req1.id, result: { identity, arch: 'linux/amd64', docker: { available: true } } });
  await new Promise(r => setTimeout(r, 50));
  assert.equal(hub.isOnline(hostId), false);
  assert.equal(registered.length, 0);
  assert.equal(getOnlineCount(), 0);

  // Old token is rejected at upgrade with 401; new token promotes cleanly to live.
  const rejected = await dialRawWS(port, hostId, tok1);
  assert.match(rejected.statusLine, /^HTTP\/1\.1 401 /);

  const newConn = await dialRawWS(port, hostId, staged.token);
  assert.match(newConn.statusLine, /^HTTP\/1\.1 101 /);
  const req2 = await newConn.firstRequest;
  newConn.sendJson({ jsonrpc: '2.0', id: req2.id, result: { identity, arch: 'linux/amd64', docker: { available: true } } });
  for (let i = 0; i < 40 && !hub.isOnline(hostId); i += 1) await new Promise(r => setTimeout(r, 20));
  assert.equal(hub.isOnline(hostId), true);
  assert.equal(registered.length, 1);
  assert.equal(getOnlineCount(), 1);
  newConn.sock.destroy();
});

test('#189: revokeHostToken closes pending handshake and rejects late info() race before touching live or DB', async t => {
  const { hub, store, hostId, identity, port, registered } = await setupHub(t);
  const tok = hub.issueHostToken(hostId);

  const conn = await dialRawWS(port, hostId, tok);
  assert.match(conn.statusLine, /^HTTP\/1\.1 101 /);
  const req = await conn.firstRequest;
  assert.equal(hub.pending.get(hostId)?.size, 1);

  // Race: send a mismatched identity info reply in the exact same turn as revokeHostToken.
  conn.sendJson({ jsonrpc: '2.0', id: req.id, result: { identity: 'b'.repeat(64), arch: 'linux/amd64', docker: { available: true } } });
  hub.revokeHostToken(hostId);

  await Promise.race([
    conn.closedPromise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('pending socket was not closed on revoke')), 2000)),
  ]);
  await new Promise(r => setTimeout(r, 50));
  assert.equal(hub.isOnline(hostId), false);
  assert.equal(registered.length, 0);
  // Stale revoked handshake must NOT have bumped host generation or recorded identity mismatch.
  const row = store.db.prepare('SELECT generation, identity, error_code FROM hosts WHERE host_id=?').get(hostId);
  assert.equal(row.generation, 1);
  assert.equal(row.identity, identity);
  assert.equal(row.error_code, null);
});
