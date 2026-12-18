import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StudioError } from '../store.mjs';
import { LIMITS } from '../transfer/file-transfer.mjs';
import { installSidebarBridge } from './bridge.mjs';
import { resolveSidebarSession } from './editor-guard.mjs';
import { decodeHtmlPath, mediaTypeOf } from './raw-routes.mjs';
import { pathUnderAnchors } from './wire.mjs';
import { acceptWebSocket } from './ws.mjs';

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

function makeRes() {
  const res = new EventEmitter();
  res.headersSent = false;
  res.destroyed = false;
  res.ended = false;
  res.chunks = [];
  res.writeHead = (status, headers = {}) => { res.status = status; res.headers = headers; res.headersSent = true; };
  res.write = chunk => { res.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); return true; };
  res.end = body => {
    if (body !== undefined) res.chunks.push(Buffer.isBuffer(body) ? body : Buffer.from(body));
    res.ended = true;
    res.text = Buffer.concat(res.chunks).toString('utf8');
    try { res.body = JSON.parse(res.text); } catch (err) { void err; }
  };
  res.destroy = () => { res.destroyed = true; };
  return res;
}

function makeReq({ method = 'GET', url = '/', headers = {}, body = '' } = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  return {
    method, url, headers,
    async *[Symbol.asyncIterator]() { if (buf.length > 0) yield buf; },
  };
}

function makeSocket() {
  const sock = new EventEmitter();
  sock.destroyed = false;
  sock.writable = true;
  sock.written = [];
  sock.write = chunk => { sock.written.push(String(chunk)); return true; };
  sock.end = chunk => { if (chunk) sock.written.push(String(chunk)); sock.writable = false; };
  sock.destroy = () => { sock.destroyed = true; sock.writable = false; };
  return sock;
}

const WS_HEADERS = Object.freeze({
  upgrade: 'websocket',
  'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
  'sec-websocket-version': '13',
});

test('#217-1: /sidebar/html fails closed on double-slash UNC paths, malformed tails, and unknown anchor probes', async t => {
  const relAnchors = '.r3-g2-test-anchors';
  const anchorsRoot = join(homedir(), relAnchors);
  const wsAnchor = `${anchorsRoot}/ws-1`;
  let originalCalls = 0;
  const webServer = makeWebServer();
  const originalHandler = (_req, res) => { originalCalls++; res.writeHead(200); res.end('{"native":true}'); };
  webServer.register({ kind: 'prefix', path: '/sidebar/html', handler: originalHandler });
  webServer.register({ kind: 'prefix', path: '/sidebar/file', handler: originalHandler });
  webServer.register({ kind: 'exact', path: '/sidebar/write', handler: originalHandler });
  webServer.register({ kind: 'exact', path: '/sidebar/upload', handler: originalHandler });

  const managed = {
    sessionId: 'managed',
    cwd: wsAnchor,
    anchor: wsAnchor,
    workspace: { workspace_id: 'ws-1', kind: 'sandbox', anchor_path: wsAnchor, remote_root: '/workspace', state: 'ready', generation: 1 },
  };
  let filesImpl = () => ({ operate: async () => ({ isFile: true, size: 4 }), download: async () => ({ data: Buffer.from('ok').toString('base64'), version: 'v1' }) });
  t.after(installSidebarBridge({
    webServer, admit: () => true, anchorsRoot,
    session: id => (id === 'managed' ? managed : undefined),
    files: anchor => filesImpl(anchor),
    git: () => ({}),
    original: () => originalHandler,
  }));

  assert.deepEqual(decodeHtmlPath('/sidebar/html/managed/workspace/index.html'), { sessionId: 'managed', path: '/workspace/index.html' });
  assert.equal(decodeHtmlPath('/sidebar/html/managed//etc/passwd'), undefined);

  const htmlHandler = webServer.prefixes.get('/sidebar/html').handler;
  for (const url of [
    '/sidebar/html/managed//etc/passwd',
    '/sidebar/html/managed/',
    '/sidebar/html/managed/workspace//index.html',
    '/sidebar/html/managed/%E0%A4%A',
  ]) {
    const res = makeRes();
    await htmlHandler(makeReq({ method: 'GET', url }), res);
    assert.equal(res.status, 400, `managed malformed path ${url} must return 400`);
    assert.equal(res.body?.error?.code, 'bad-request');
  }
  assert.equal(originalCalls, 0, 'managed session must NEVER fall through to native sidebar');

  // Suspended/removed managed session targeting //etc/passwd fails closed with 410/503.
  filesImpl = () => { throw new StudioError('workspace-removed', 'removed'); };
  const removedRes = makeRes();
  await htmlHandler(makeReq({ method: 'GET', url: '/sidebar/html/managed//etc/passwd' }), removedRes);
  assert.equal(removedRes.status, 410);
  assert.equal(originalCalls, 0);

  // Unknown/removed session probing anchorsRoot via UNC double-slash or home-relative ~/ fails closed (503).
  for (const url of [
    `/sidebar/html/unknown//${anchorsRoot.slice(1)}/ws-1/index.html`,
    `/sidebar/html/unknown/~/${relAnchors}/ws-1/index.html`,
    `/sidebar/html//${anchorsRoot.slice(1)}/ws-1/index.html`,
  ]) {
    const res = makeRes();
    await htmlHandler(makeReq({ method: 'GET', url }), res);
    assert.equal(res.status, 503, `unknown anchor probe ${url} must return 503`);
  }
  assert.equal(originalCalls, 0);

  // Normal local session still reaches native handler.
  const localRes = makeRes();
  await htmlHandler(makeReq({ method: 'GET', url: '/sidebar/html/local/tmp/page.html' }), localRes);
  assert.equal(localRes.status, 200);
  assert.equal(originalCalls, 1);
});

test('#217-5: ?cwd=, ~/, and // anchor bypasses fail closed on raw routes and JSON API', async t => {
  const relAnchors = '.r3-g2-test-anchors-5';
  const anchorsRoot = join(homedir(), relAnchors);
  assert.equal(pathUnderAnchors(anchorsRoot, `${anchorsRoot}/ws1/a.txt`), true);
  assert.equal(pathUnderAnchors(anchorsRoot, `//${anchorsRoot.slice(1)}/ws1/a.txt`), true);
  assert.equal(pathUnderAnchors(anchorsRoot, `~/${relAnchors}/ws1/a.txt`), true);
  assert.equal(pathUnderAnchors(anchorsRoot, `/~/${relAnchors}/ws1/a.txt`), true);
  assert.equal(pathUnderAnchors(anchorsRoot, `${anchorsRoot}-other/ws1`), false);
  assert.equal(pathUnderAnchors(anchorsRoot, `${anchorsRoot}/ws1\0x`), false);

  let originalCalls = 0;
  const webServer = makeWebServer();
  const original = (_req, res) => { originalCalls++; res.writeHead(200); res.end('{}'); };
  webServer.register({ kind: 'prefix', path: '/sidebar/file', handler: original });
  webServer.register({ kind: 'exact', path: '/sidebar/write', handler: original });

  t.after(installSidebarBridge({
    webServer, admit: () => true, anchorsRoot,
    session: () => undefined,
    files: () => { throw new Error('should not call files'); },
    git: () => ({}),
    original: () => original,
  }));

  const fileHandler = webServer.prefixes.get('/sidebar/file').handler;
  for (const qs of [
    `sessionId=local&cwd=${encodeURIComponent(`${anchorsRoot}/ws1`)}&path=/tmp/a.txt`,
    `sessionId=local&path=${encodeURIComponent(`~/${relAnchors}/ws1/a.txt`)}`,
    `sessionId=local&dir=${encodeURIComponent(`//${anchorsRoot.slice(1)}/ws1`)}`,
  ]) {
    const res = makeRes();
    await fileHandler(makeReq({ method: 'GET', url: `/sidebar/file?${qs}` }), res);
    assert.equal(res.status, 503, `raw file query ${qs} must fail closed`);
  }

  const treeHandler = webServer.exact.get('/sidebar/api/fs.tree').handler;
  for (const payload of [
    { sessionId: 'local', cwd: `${anchorsRoot}/ws1` },
    { sessionId: 'local', path: `~/${relAnchors}/ws1` },
    { sessionId: 'local', dir: `//${anchorsRoot.slice(1)}/ws1` },
  ]) {
    const res = makeRes();
    await treeHandler(makeReq({ method: 'POST', url: '/sidebar/api/fs.tree', body: JSON.stringify(payload) }), res);
    assert.equal(res.status, 503);
  }
  const treesRes = makeRes();
  await webServer.exact.get('/sidebar/api/fs.trees').handler(
    makeReq({ method: 'POST', url: '/sidebar/api/fs.trees', body: JSON.stringify({ sessionId: 'local', paths: [`~/${relAnchors}/ws1`] }) }),
    treesRes,
  );
  assert.equal(treesRes.status, 503);
  assert.equal(originalCalls, 0);
});

test('#218-7: post-restore orphaned sessions under anchorsRoot fail closed across Sidebar API, raw routes, and WS', async t => {
  const anchorsRoot = '/state/anchors';
  const orphanAnchor = `${anchorsRoot}/ws-orphan`;
  const liveSession = { header: { cwd: `${orphanAnchor}/sub` } };
  const deps = {
    ctx: {
      sessions: { get: id => (id === 'live-orphan' ? liveSession : undefined) },
      workingDirectory: { get: s => (s === liveSession ? '/workspace' : undefined) },
    },
    router: { locate: () => undefined },
    workspaces: { anchorsRoot, byAnchor: () => undefined },
    sessionPersistence: { stat: async id => (id === 'cold-orphan' ? { header: { cwd: `${orphanAnchor}/deep` } } : undefined) },
  };

  const liveResolved = resolveSidebarSession(deps, 'owner', 'live-orphan');
  assert.equal(liveResolved.anchor, orphanAnchor);
  assert.equal(liveResolved.workspace.state, 'removed');
  assert.equal(liveResolved.workspace.tombstone, true);

  const coldResolved = await resolveSidebarSession(deps, 'owner', 'cold-orphan');
  assert.equal(coldResolved.anchor, orphanAnchor);
  assert.equal(coldResolved.workspace.tombstone, true);

  let originalCalls = 0;
  const webServer = makeWebServer();
  const original = (_req, res) => { originalCalls++; res.writeHead(200); res.end('{}'); };
  const origUpgrade = () => { originalCalls++; };
  webServer.register({ kind: 'prefix', path: '/sidebar/file', handler: original });
  webServer.register({ kind: 'prefix', path: '/sidebar/html', handler: original });
  webServer.registerUpgrade({ path: '/sidebar/ws/fs-watch', handler: origUpgrade });

  t.after(installSidebarBridge({
    webServer, admit: () => true, anchorsRoot,
    session: id => resolveSidebarSession(deps, 'owner', id),
    files: () => ({ operate: async () => { throw new Error('must not operate on tombstoned orphan'); } }),
    git: () => ({}),
    original: () => original,
  }));

  const apiRes = makeRes();
  await webServer.exact.get('/sidebar/api/fs.tree').handler(
    makeReq({ method: 'POST', url: '/sidebar/api/fs.tree', body: JSON.stringify({ sessionId: 'live-orphan' }) }),
    apiRes,
  );
  assert.equal(apiRes.status, 410);
  assert.equal(apiRes.body?.error?.code, 'workspace-removed');

  const relayRes = makeRes();
  await webServer.exact.get('/sidebar/api/changes.ops').handler(
    makeReq({ method: 'POST', url: '/sidebar/api/changes.ops', body: JSON.stringify({ sessionId: 'cold-orphan' }) }),
    relayRes,
  );
  assert.equal(relayRes.status, 410);

  const htmlRes = makeRes();
  await webServer.prefixes.get('/sidebar/html').handler(
    makeReq({ method: 'GET', url: '/sidebar/html/cold-orphan/workspace/index.html' }),
    htmlRes,
  );
  assert.equal(htmlRes.status, 410);

  const wsSock = makeSocket();
  await webServer.upgrades.get('/sidebar/ws/fs-watch').handler(
    makeReq({ url: '/sidebar/ws/fs-watch?sessionId=live-orphan', headers: WS_HEADERS }),
    wsSock,
    Buffer.alloc(0),
  );
  assert.equal(wsSock.destroyed, true);
  assert.match(wsSock.written.join(''), /^HTTP\/1\.1 410 /);
  assert.equal(originalCalls, 0);
});

test('#218-8: Sidebar Git methods resolve relative paths against workspace root (anchor), not nested session.cwd', async t => {
  const anchor = '/anchors/ws-1';
  const nestedCwd = `${anchor}/packages/web`;
  const sessionObj = {
    sessionId: 'nested',
    cwd: nestedCwd,
    anchor,
    workspace: { workspace_id: 'ws-1', kind: 'host', anchor_path: anchor, remote_root: '/srv/repo', state: 'ready' },
  };
  const calls = [];
  const gitSvc = {
    diff: async args => { calls.push(['diff', args.path]); return { text: 'd' }; },
    diffHead: async args => { calls.push(['diffHead', args.path]); return { diff: 'dh' }; },
    stage: async paths => { calls.push(['stage', paths]); },
    unstage: async paths => { calls.push(['unstage', paths]); },
    status: async () => ({ repository: true, entries: [{ path: 'packages/web/a.js', kind: 'modified' }] }),
    discard: async args => { calls.push(['discard', args.paths]); },
  };
  const webServer = makeWebServer();
  t.after(installSidebarBridge({
    webServer, admit: () => true,
    session: id => (id === 'nested' ? sessionObj : undefined),
    files: () => ({}),
    git: () => gitSvc,
    original: () => undefined,
  }));

  const post = async (method, payload) => {
    const res = makeRes();
    await webServer.exact.get(`/sidebar/api/${method}`).handler(
      makeReq({ method: 'POST', url: `/sidebar/api/${method}`, body: JSON.stringify({ sessionId: 'nested', ...payload }) }),
      res,
    );
    assert.equal(res.status, 200, `${method} failed: ${res.text}`);
  };
  await post('git.diff', { path: 'packages/web/a.js' });
  await post('git.diff-head', { path: 'packages/web/a.js' });
  await post('git.stage', { path: 'packages/web/a.js' });
  await post('git.unstage', { path: `${anchor}/README.md` });
  await post('git.discard', { path: '/srv/repo/packages/web/a.js' });

  assert.deepEqual(calls, [
    ['diff', 'packages/web/a.js'],
    ['diffHead', 'packages/web/a.js'],
    ['stage', ['packages/web/a.js']],
    ['unstage', ['README.md']],
    ['discard', ['packages/web/a.js']],
  ]);
});

test('#218-10 & #218-12: async WS error/end cleanup, 413 pre-header size cap, truncated stream destroy, null-proto media types', async t => {
  // #218-12 null-prototype MEDIA_TYPES check
  assert.equal(mediaTypeOf('a.constructor'), 'application/octet-stream');
  assert.equal(mediaTypeOf('a.toString'), 'application/octet-stream');
  assert.equal(mediaTypeOf('a.__proto__'), 'application/octet-stream');
  assert.equal(mediaTypeOf('page.html'), 'text/html; charset=utf-8');

  // #218-10 acceptWebSocket guards destroyed/unwritable socket & half-open 'end' closes watcher callback
  const deadSock = makeSocket();
  deadSock.destroyed = true;
  assert.equal(acceptWebSocket(makeReq({ headers: WS_HEADERS }), deadSock), undefined);

  const halfSock = makeSocket();
  const conn = acceptWebSocket(makeReq({ headers: WS_HEADERS }), halfSock);
  assert.ok(conn);
  let closedCount = 0;
  conn.onClose(() => { closedCount++; });
  halfSock.emit('end');
  assert.equal(halfSock.destroyed, true);
  assert.equal(conn.closed, true);
  assert.equal(closedCount, 1);

  // #218-10 async hostSession() socket error before resolution must not crash or fall through
  const webServer = makeWebServer();
  let originalUpgradeCalls = 0;
  webServer.registerUpgrade({ path: '/sidebar/ws/fs-watch', handler: () => { originalUpgradeCalls++; } });
  webServer.register({ kind: 'prefix', path: '/sidebar/file', handler: () => {} });
  webServer.register({ kind: 'prefix', path: '/sidebar/html', handler: () => {} });

  const pendingSession = Promise.withResolvers();
  const wsAnchor = '/anchors/ws-stream';
  const streamSession = {
    sessionId: 'stream',
    cwd: wsAnchor,
    anchor: wsAnchor,
    workspace: { workspace_id: 'ws-stream', kind: 'host', anchor_path: wsAnchor, remote_root: '/srv/ws', state: 'ready' },
  };
  let statResult = { isFile: true, size: LIMITS.file + 1 };
  let downloadCalls = 0;
  let downloadResult = { data: '', version: 'v1' };

  t.after(installSidebarBridge({
    webServer, admit: () => true, anchorsRoot: '/anchors',
    session: id => (id === 'slow' ? pendingSession.promise : id === 'stream' ? streamSession : undefined),
    files: () => ({
      operate: async () => statResult,
      download: async () => { downloadCalls++; return downloadResult; },
      list: async () => ({ entries: [] }),
    }),
    git: () => ({}),
    original: () => undefined,
  }));

  const errSock = makeSocket();
  webServer.upgrades.get('/sidebar/ws/fs-watch').handler(
    makeReq({ url: '/sidebar/ws/fs-watch?sessionId=slow', headers: WS_HEADERS }),
    errSock,
    Buffer.alloc(0),
  );
  // Emitting 'error' while hostSession promise is pending must be handled by pre-listener.
  errSock.emit('error', new Error('ECONNRESET'));
  assert.equal(errSock.destroyed, true);
  pendingSession.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(originalUpgradeCalls, 0);

  // #218-12 oversized file rejected with 413 before writeHead(200) and without download()
  const bigRes = makeRes();
  await webServer.prefixes.get('/sidebar/file').handler(
    makeReq({ method: 'GET', url: '/sidebar/file?sessionId=stream&path=/srv/ws/huge.bin' }),
    bigRes,
  );
  assert.equal(bigRes.status, 413);
  assert.equal(downloadCalls, 0);

  // #218-12 truncated stream (0 bytes while offset <= end) destroys response without res.end()
  statResult = { isFile: true, size: 10 };
  downloadResult = { data: '', version: 'v1' };
  const truncRes = makeRes();
  await webServer.prefixes.get('/sidebar/html').handler(
    makeReq({ method: 'GET', url: '/sidebar/html/stream/srv/ws/index.html' }),
    truncRes,
  );
  assert.equal(truncRes.status, 200);
  assert.equal(truncRes.destroyed, true);
  assert.equal(truncRes.ended, false);
});
