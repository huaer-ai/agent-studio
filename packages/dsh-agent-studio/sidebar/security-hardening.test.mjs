import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { describe, isChannelFailure } from './wire.mjs';
import { installSidebarBridge } from './bridge.mjs';
import { installRawRoutes, mediaTypeOf } from './raw-routes.mjs';
import { acceptWebSocket } from './ws.mjs';
import { createSandboxEditorGuard, resolveSidebarSession } from './editor-guard.mjs';

function makeWebServer() {
  const exact = new Map(), prefixes = new Map(), upgrades = new Map();
  return {
    exact, prefixes, upgrades,
    register(route) {
      const table = route.kind === 'exact' ? exact : prefixes;
      table.set(route.path, route);
      return () => table.delete(route.path);
    },
    registerUpgrade(route) {
      upgrades.set(route.path, route);
      return () => upgrades.delete(route.path);
    },
  };
}

function mockRes() {
  const res = new EventEmitter();
  res.status = 0; res.headers = {}; res.chunks = []; res.ended = false; res.headersSent = false;
  res.writeHead = (s, h = {}) => { res.status = s; res.headers = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v])); res.headersSent = true; };
  res.write = c => { res.chunks.push(Buffer.from(c)); return true; };
  res.end = c => { if (c !== undefined) res.chunks.push(Buffer.from(c)); res.ended = true; };
  res.destroy = () => { res.destroyed = true; };
  return res;
}

function mockReq(url, { method = 'POST', body = '', headers = {} } = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  return {
    method, url, headers,
    async *[Symbol.asyncIterator]() { if (buf.length > 0) yield buf; },
  };
}

test('#69: /sidebar/file never serves .xml as application/xml and sets sandbox CSP on all responses', async () => {
  assert.notEqual(mediaTypeOf('report.xml'), 'application/xml; charset=utf-8');
  assert.equal(mediaTypeOf('report.xml'), 'application/octet-stream');

  const webServer = makeWebServer();
  for (const path of ['/sidebar/write', '/sidebar/upload', '/sidebar/file', '/sidebar/html']) {
    webServer.register({ kind: path.includes('file') || path.includes('html') ? 'prefix' : 'exact', path, handler: (_req, res) => { res.writeHead(200); res.end('orig'); } });
  }
  const live = { sessionId: 's1', cwd: '/anchors/ws1', anchor: '/anchors/ws1', workspace: { workspace_id: 'ws1', kind: 'sandbox', remote_root: '/workspace', generation: 1 } };
  const payload = Buffer.from('<html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>');
  const files = {
    operate: async () => ({ isFile: true, size: payload.length }),
    download: async () => ({ data: payload.toString('base64'), version: 'v1', length: payload.length }),
  };
  const dispose = installRawRoutes({ webServer, admit: () => true, session: id => (id === 's1' ? live : undefined), files: () => files });
  try {
    for (const [name, expectCsp] of [['report.xml', "sandbox; object-src 'none'"], ['doc.xhtml', "sandbox; object-src 'none'"], ['icon.svg', "sandbox; object-src 'none'"], ['page.html', "sandbox allow-scripts allow-popups allow-downloads allow-modals; object-src 'none'"]]) {
      const res = mockRes();
      await webServer.prefixes.get('/sidebar/file').handler(mockReq(`/sidebar/file?sessionId=s1&path=${name}`, { method: 'GET' }), res);
      assert.equal(res.status, 200, name);
      assert.equal(res.headers['content-security-policy'], expectCsp, name);
      assert.equal(res.headers['x-content-type-options'], 'nosniff', name);
    }
  } finally { dispose(); }
});

test('#22: wire.describe preserves structured v0.5 lifecycle error codes with 409/410/503 statuses', () => {
  for (const code of ['container-destroyed-externally', 'host-identity-changed', 'environment-generation-changed']) {
    const d = describe(Object.assign(new Error('changed'), { code }));
    assert.deepEqual([d.status, d.code], [409, code]);
    assert.equal(isChannelFailure({ code }), true);
  }
  const gone = describe(Object.assign(new Error('gone'), { code: 'workspace-removed' }));
  assert.deepEqual([gone.status, gone.code], [410, 'workspace-removed']);
  for (const code of ['container-stopped', 'remove-result-unknown', 'daemon-disconnected', 'daemon-timeout', 'daemon-offline', 'daemon-unavailable']) {
    const d = describe(Object.assign(new Error('down'), { code }));
    assert.deepEqual([d.status, d.code], [503, code]);
    assert.equal(isChannelFailure({ code }), true);
  }
});

test('#45: per-session read version is paired with mtime-only Save without cross-tab refresh', async () => {
  const fakeStore = { principal: 'owner', db: { prepare: () => ({ get: () => undefined, run: () => {} }) } };
  const editorGuard = createSandboxEditorGuard(fakeStore);
  const webServer = makeWebServer();
  for (const path of ['/sidebar/write', '/sidebar/upload', '/sidebar/file', '/sidebar/html']) {
    webServer.register({ kind: 'exact', path, handler: () => {} });
  }
  const sessA = { sessionId: 'tab-A', cwd: '/anchors/ws1', anchor: '/anchors/ws1', workspace: { workspace_id: 'ws1', kind: 'host', remote_root: '/proj', generation: 1 } };
  const sessB = { sessionId: 'tab-B', cwd: '/anchors/ws1', anchor: '/anchors/ws1', workspace: { workspace_id: 'ws1', kind: 'host', remote_root: '/proj', generation: 1 } };
  let diskVersion = '1:2:17:1000:aaaa';
  const writes = [];
  const files = {
    operate: async op => {
      if (op.op === 'read') return { kind: 'text', content: 'old', size: 17, mtimeMs: 1000, version: diskVersion };
      if (op.op === 'write') {
        writes.push(op);
        if (op.expectedVersion && op.expectedVersion !== diskVersion) {
          throw Object.assign(new Error('file changed'), { code: 'fs-conflict' });
        }
        diskVersion = '1:2:17:1000:cccc';
        return { ok: true, mtimeMs: 1000, version: diskVersion };
      }
      return {};
    },
  };
  const dispose = installSidebarBridge({
    webServer, admit: () => true, editorGuard,
    session: id => (id === 'tab-A' ? sessA : id === 'tab-B' ? sessB : undefined),
    files: () => files, git: () => ({}), original: () => undefined,
  });
  try {
    // Tab A reads v1 (aaaa)
    const r1 = mockRes();
    await webServer.exact.get('/sidebar/api/fs.read').handler(mockReq('/sidebar/api/fs.read', { body: JSON.stringify({ sessionId: 'tab-A', path: 'a.txt' }) }), r1);
    assert.equal(r1.status, 200);
    // External in-place same-length preserved-mtime edit updates hash to bbbb while mtimeMs stays 1000!
    diskVersion = '1:2:17:1000:bbbb';
    // Tab B reads new version (bbbb) — must NOT refresh Tab A's eligibility
    const r2 = mockRes();
    await webServer.exact.get('/sidebar/api/fs.read').handler(mockReq('/sidebar/api/fs.read', { body: JSON.stringify({ sessionId: 'tab-B', path: 'a.txt' }) }), r2);
    assert.equal(r2.status, 200);
    // Tab A clicks native Save (mtime-only, no expectedVersion query param) -> 409 fs-conflict!
    const wA = mockRes();
    await webServer.exact.get('/sidebar/write').handler(mockReq('/sidebar/write?sessionId=tab-A&path=a.txt&expectedMtimeMs=1000', { body: 'draft-A' }), wA);
    assert.equal(wA.status, 409);
    assert.equal(writes[0].expectedVersion, '1:2:17:1000:aaaa');
    // Tab B saves with its fresh baseline -> 200 OK!
    const wB = mockRes();
    await webServer.exact.get('/sidebar/write').handler(mockReq('/sidebar/write?sessionId=tab-B&path=a.txt&expectedMtimeMs=1000', { body: 'draft-B' }), wB);
    assert.equal(wB.status, 200);
  } finally { dispose(); }
});

test('#55: cold session fallback, anchorsRoot fail-closed, changes.ops serving check, fs.trees disconnect, and WS close stop', async () => {
  // 1. Cold persisted session resolves via sessionPersistence.stat
  const cold = await resolveSidebarSession({
    ctx: { sessions: new Map() },
    router: { locate: cwd => (cwd === '/anchors/ws1' ? { anchor: '/anchors/ws1' } : undefined) },
    workspaces: { byAnchor: () => ({ workspace_id: 'ws1', kind: 'host', remote_root: '/proj', state: 'ready', generation: 1 }) },
    sessionPersistence: { stat: async id => (id === 'cold-1' ? { header: { cwd: '/anchors/ws1' } } : undefined) },
  }, 'owner', 'cold-1');
  assert.equal(cold?.anchor, '/anchors/ws1');

  // 2. anchorsRoot path with no session fails closed (never falls back to original)
  let originalCalled = false;
  const webServer = makeWebServer();
  const suspendedSession = { sessionId: 's-down', cwd: '/anchors/ws-down', anchor: '/anchors/ws-down', workspace: { workspace_id: 'ws-down', state: 'removed' } };
  const dispose = installSidebarBridge({
    webServer, admit: () => true, anchorsRoot: '/anchors',
    session: id => (id === 's-down' ? suspendedSession : undefined),
    files: () => { throw Object.assign(new Error('removed'), { code: 'workspace-removed' }); },
    git: () => ({}),
    original: () => () => { originalCalled = true; },
    rawRoutes: false,
  });
  try {
    const rAnchor = mockRes();
    await webServer.exact.get('/sidebar/api/fs.tree').handler(mockReq('/sidebar/api/fs.tree', { body: JSON.stringify({ path: '/anchors/ws-down/a.txt' }) }), rAnchor);
    assert.equal(rAnchor.status, 503);
    assert.equal(originalCalled, false);

    // 3. changes.ops enforces router.serving (files()) and never falls through on removed workspace
    const rOps = mockRes();
    await webServer.exact.get('/sidebar/api/changes.ops').handler(mockReq('/sidebar/api/changes.ops', { body: JSON.stringify({ sessionId: 's-down' }) }), rOps);
    assert.equal(rOps.status, 410);
    assert.equal(originalCalled, false);

    // 4. fs.trees propagates channel failure instead of returning 200 empty
    const rTrees = mockRes();
    await webServer.exact.get('/sidebar/api/fs.trees').handler(mockReq('/sidebar/api/fs.trees', { body: JSON.stringify({ sessionId: 's-down', paths: ['/anchors/ws-down'] }) }), rTrees);
    assert.equal(rTrees.status, 410);
  } finally { dispose(); }

  // 5. sidebar/ws.mjs stops buffering after protocol-error close
  const fakeSocket = new EventEmitter();
  fakeSocket.writes = []; fakeSocket.ended = false; fakeSocket.destroyed = false;
  fakeSocket.write = b => { fakeSocket.writes.push(b); return true; };
  fakeSocket.end = cb => { fakeSocket.ended = true; cb?.(); };
  fakeSocket.destroy = () => { fakeSocket.destroyed = true; };
  const conn = acceptWebSocket({ headers: { upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } }, fakeSocket);
  assert.ok(conn);
  let delivered = 0;
  conn.onMessage(() => { delivered += 1; });
  // Unmasked client frame -> protocol error 1002 -> closed & destroyed
  fakeSocket.emit('data', Buffer.from([0x81, 0x02, 0x68, 0x69]));
  assert.equal(conn.closed, true);
  assert.equal(fakeSocket.destroyed, true);
  // Flood data after close -> ignored cleanly
  for (let i = 0; i < 20; i += 1) fakeSocket.emit('data', Buffer.alloc(65536, 0x41));
  assert.equal(delivered, 0);
});

test('#55: /sidebar/ws/fs-watch rejects upgrade before 101 when workspace is suspended', async () => {
  const server = net.createServer();
  const webServer = makeWebServer();
  webServer.registerUpgrade({ path: '/sidebar/ws/fs-watch', handler: () => {} });
  const live = { sessionId: 's1', cwd: '/anchors/ws1', anchor: '/anchors/ws1', workspace: { workspace_id: 'ws1', kind: 'host', remote_root: '/proj' } };
  const dispose = installRawRoutes({
    webServer, admit: () => true,
    session: id => (id === 's1' ? live : undefined),
    files: () => { throw Object.assign(new Error('destroyed'), { code: 'container-destroyed-externally' }); },
  });
  try {
    const fakeSocket = new EventEmitter();
    let written = '';
    fakeSocket.end = data => { if (data) written += String(data); };
    fakeSocket.destroy = () => { fakeSocket.destroyed = true; };
    webServer.upgrades.get('/sidebar/ws/fs-watch').handler({ url: '/sidebar/ws/fs-watch?sessionId=s1', headers: {} }, fakeSocket, Buffer.alloc(0));
    assert.match(written, /^HTTP\/1\.1 409 /);
    assert.equal(fakeSocket.destroyed, true);
  } finally {
    dispose();
    server.close();
  }
});

test('#192: git.init routes to target GitService and git.commit-info fails closed instead of hitting central anchor', async () => {
  const webServer = makeWebServer();
  let originalCalls = 0;
  let initCalls = 0;
  const hostSession = {
    sessionId: 's-host',
    cwd: '/anchors/ws1',
    anchor: '/anchors/ws1',
    workspace: { workspace_id: 'ws1', name: 'ws1', kind: 'host', remote_root: '/remote/proj' },
  };
  const dispose = installSidebarBridge({
    webServer,
    admit: () => true,
    anchorsRoot: '/anchors',
    session: id => (id === 's-host' ? hostSession : undefined),
    files: () => ({}),
    git: () => ({
      async init(signal) {
        assert.ok(signal instanceof AbortSignal);
        initCalls += 1;
        return { repository: true };
      },
    }),
    original: () => (_req, res) => {
      originalCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, value: { from: 'central' } }));
    },
    rawRoutes: false,
  });
  try {
    const bodyOf = r => JSON.parse(Buffer.concat(r.chunks).toString('utf8'));
    // 1. Host session git.init routes strictly to target GitService.init, never central original.
    const rInit = mockRes();
    await webServer.exact.get('/sidebar/api/git.init').handler(
      mockReq('/sidebar/api/git.init', { body: JSON.stringify({ sessionId: 's-host' }) }),
      rInit,
    );
    assert.equal(rInit.status, 200);
    assert.deepEqual(bodyOf(rInit), { ok: true, value: { ok: true } });
    assert.equal(initCalls, 1);
    assert.equal(originalCalls, 0);

    // 2. Host session git.commit-info fails closed with 503 instead of executing central git.
    const rInfo = mockRes();
    await webServer.exact.get('/sidebar/api/git.commit-info').handler(
      mockReq('/sidebar/api/git.commit-info', { body: JSON.stringify({ sessionId: 's-host', hash: 'abcdef1' }) }),
      rInfo,
    );
    assert.equal(rInfo.status, 503);
    assert.equal(bodyOf(rInfo).error?.code, 'unavailable');
    assert.equal(originalCalls, 0);

    // 3. Ordinary local session still replays both endpoints to original.
    for (const method of ['git.init', 'git.commit-info']) {
      const rLocal = mockRes();
      await webServer.exact.get(`/sidebar/api/${method}`).handler(
        mockReq(`/sidebar/api/${method}`, { body: JSON.stringify({ sessionId: 's-local', hash: 'abcdef1' }) }),
        rLocal,
      );
      assert.equal(rLocal.status, 200);
      assert.deepEqual(bodyOf(rLocal).value, { from: 'central' });
    }
    assert.equal(originalCalls, 2);
  } finally {
    dispose();
  }
});
