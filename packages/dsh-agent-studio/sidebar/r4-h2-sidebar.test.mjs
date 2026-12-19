// Round-4 Batch H2 regression tests for Sidebar bridge, editor-guard, raw-routes & ws (#228 items 5, 9, 11, 12).
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { StudioError } from '../store.mjs';
import { installSidebarBridge } from './bridge.mjs';
import { resolveSidebarSession } from './editor-guard.mjs';
import { installRawRoutes, interceptRoutes, interceptUpgrades } from './raw-routes.mjs';
import { acceptWebSocket } from './ws.mjs';

const ANCHOR = '/central/anchors/ws-1/proj';
const HOST = '/hosts/a/proj';

function makePost(url, body, headers = {}) {
  const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return {
    url,
    method: 'POST',
    headers: { 'content-length': String(buf.length), ...headers },
    async *[Symbol.asyncIterator]() { yield buf; },
  };
}

function makeRes() {
  const out = { status: undefined, headers: undefined, body: undefined };
  return Object.assign(out, {
    writeHead(status, headers) { out.status = status; out.headers = headers; },
    end(text) { out.body = text === undefined ? undefined : JSON.parse(text); },
    once() {},
  });
}

function maskedClientFrame(opcode, payloadBuf) {
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const masked = Buffer.from(payloadBuf);
  for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4];
  return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | masked.length]), mask, masked]);
}

test('#228 item 5: Sidebar git.discard passes trackedOnly:true to close status->discard TOCTOU', async () => {
  const routes = new Map();
  const webServer = {
    exact: routes,
    register(route) { routes.set(route.path, route); return () => routes.delete(route.path); },
    registerUpgrade() { return () => {}; },
  };
  const discardCalls = [];
  const git = {
    async status() {
      // Simulates stale status before a queued unstage turns race.txt untracked.
      return { repository: true, entries: [{ path: 'a.txt', kind: 'modified' }, { path: 'race.txt', kind: 'added' }] };
    },
    async discard(args) {
      discardCalls.push(args);
      if (args.trackedOnly && args.paths.includes('race.txt')) {
        throw new StudioError('git-failed', 'Cannot discard an untracked file from the Sidebar');
      }
      return { repository: true, entries: [] };
    },
  };
  const sessionObj = { sessionId: 's1', cwd: ANCHOR, anchor: ANCHOR, workspace: { name: 'proj', anchor_path: ANCHOR, remote_root: HOST } };
  const dispose = installSidebarBridge({
    webServer,
    admit: () => true,
    session: id => (id === 's1' ? sessionObj : undefined),
    files: () => ({}),
    git: () => git,
    original: () => undefined,
  });
  try {
    const handler = routes.get('/sidebar/api/git.discard').handler;
    const okRes = makeRes();
    await handler(makePost('/sidebar/api/git.discard', { sessionId: 's1', path: `${HOST}/a.txt` }), okRes);
    assert.equal(okRes.status, 200);
    assert.deepEqual(okRes.body, { ok: true, value: { ok: true } });

    const errRes = makeRes();
    await handler(makePost('/sidebar/api/git.discard', { sessionId: 's1', path: `${HOST}/race.txt` }), errRes);
    assert.equal(errRes.status, 400);
    assert.equal(errRes.body.error.code, 'git-error');
    assert.match(errRes.body.error.message, /untracked/i);

    assert.deepEqual(discardCalls, [
      { paths: ['a.txt'], confirm: true, trackedOnly: true },
      { paths: ['race.txt'], confirm: true, trackedOnly: true },
    ]);
  } finally {
    dispose();
  }
});

test('#228 item 9: Sidebar uploads use configured store.principal instead of hardcoded "owner"', async () => {
  const exact = new Map();
  const webServer = {
    exact,
    register(route) { exact.set(route.path, route); return () => exact.delete(route.path); },
    registerUpgrade() { return () => {}; },
  };
  webServer.register({ kind: 'exact', path: '/sidebar/upload', handler: () => {} });

  const calls = [];
  const uploads = {
    async begin(principal, wsId, anchor, req) {
      calls.push(['begin', principal, wsId, anchor, req.name]);
      return { upload_id: 'up-1', chunk_bytes: 512 * 1024 };
    },
    async chunk(principal, id) { calls.push(['chunk', principal, id]); return { written: 4 }; },
    async commit(principal, id) { calls.push(['commit', principal, id]); return { size: 4 }; },
    abort(principal, id) { calls.push(['abort', principal, id]); return { aborted: true }; },
  };
  // Mirrors real viewWorkspace() which omits principal_id on the workspace view.
  const wsView = { workspace_id: 'ws-1', name: 'proj', anchor_path: ANCHOR, remote_root: HOST };
  const sessionObj = { sessionId: 's1', cwd: ANCHOR, anchor: ANCHOR, workspace: wsView };

  const dispose = installSidebarBridge({
    webServer,
    admit: () => true,
    principal: 'uuid-owner-999',
    session: id => (id === 's1' ? sessionObj : undefined),
    files: () => ({ operate: async () => ({}) }),
    git: () => ({}),
    uploads,
    original: () => undefined,
  });
  try {
    const res = makeRes();
    await exact.get('/sidebar/upload').handler(
      makePost(`/sidebar/upload?sessionId=s1&dir=${encodeURIComponent(HOST)}&relativePath=hello.txt`, 'data'),
      res,
    );
    assert.equal(res.status, 200);
    assert.deepEqual(calls, [
      ['begin', 'uuid-owner-999', 'ws-1', ANCHOR, 'hello.txt'],
      ['chunk', 'uuid-owner-999', 'up-1'],
      ['commit', 'uuid-owner-999', 'up-1'],
    ]);
  } finally {
    dispose();
  }

  // Standalone installRawRoutes without principal still defaults to 'owner', and uses same principal on abort.
  const calls2 = [];
  const uploads2 = {
    async begin(principal) { calls2.push(['begin', principal]); return { upload_id: 'up-2', chunk_bytes: 512 * 1024 }; },
    async chunk(principal) { calls2.push(['chunk', principal]); throw new StudioError('upload-failed', 'disk full'); },
    async commit(principal) { calls2.push(['commit', principal]); return { size: 4 }; },
    abort(principal, id) { calls2.push(['abort', principal, id]); return { aborted: true }; },
  };
  const dispose2 = installRawRoutes({
    webServer,
    admit: () => true,
    session: id => (id === 's1' ? sessionObj : undefined),
    files: () => ({ operate: async () => ({}) }),
    uploads: uploads2,
  });
  try {
    const res = makeRes();
    await exact.get('/sidebar/upload').handler(
      makePost(`/sidebar/upload?sessionId=s1&dir=${encodeURIComponent(HOST)}&relativePath=fail.txt`, 'data'),
      res,
    );
    assert.equal(res.status, 400);
    assert.deepEqual(calls2, [
      ['begin', 'owner'],
      ['chunk', 'owner'],
      ['abort', 'owner', 'up-2'],
    ]);
  } finally {
    dispose2();
  }
});

test('#228 item 11: resolveSidebarSession extracts first segment for orphaned anchor named "..env"', () => {
  const deps = {
    ctx: { sessions: new Map([['s1', { header: { cwd: '/anchors/..env/sub/dir' } }]]) },
    router: { locate: () => undefined },
    workspaces: { byAnchor: () => undefined },
    anchorsRoot: '/anchors',
  };
  const resolved = resolveSidebarSession(deps, 'owner', 's1');
  assert.equal(resolved.anchor, '/anchors/..env');
  assert.equal(resolved.workspace.tombstone, true);
  assert.equal(resolved.workspace.state, 'removed');
});

test('#228 item 12a: acceptWebSocket guards all socket.write/socket.end failures without uncaught throws', () => {
  const validReq = {
    headers: { upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' },
  };

  // 1. Already destroyed / non-writable socket returns undefined without writing.
  let writes = 0;
  const deadSock = Object.assign(new EventEmitter(), { destroyed: true, writable: false, write() { writes += 1; }, destroy() {} });
  assert.equal(acceptWebSocket(validReq, deadSock), undefined);
  assert.equal(writes, 0);

  // 2. socket.write throws during 101 handshake -> destroys socket and returns undefined.
  let destroyed = false;
  const failHandshake = Object.assign(new EventEmitter(), {
    destroyed: false,
    writable: true,
    write() { throw new Error('EPIPE'); },
    destroy() { destroyed = true; this.destroyed = true; },
  });
  assert.equal(acceptWebSocket(validReq, failHandshake), undefined);
  assert.equal(destroyed, true);

  // 3. socket.end throws on 400 bad request -> destroys socket cleanly.
  let badDestroyed = false;
  const failBad = Object.assign(new EventEmitter(), {
    destroyed: false,
    writable: true,
    end() { throw new Error('ECONNRESET'); },
    destroy() { badDestroyed = true; this.destroyed = true; },
  });
  assert.equal(acceptWebSocket({ headers: {} }, failBad), undefined);
  assert.equal(badDestroyed, true);

  // 4. socket.write throws during send() -> triggers onClose and closes connection without throwing.
  let failNext = false;
  let sendDestroyed = false;
  let closeEvents = 0;
  const sendSock = Object.assign(new EventEmitter(), {
    destroyed: false,
    writable: true,
    write() { if (failNext) throw new Error('EPIPE'); },
    end() {},
    destroy() { sendDestroyed = true; this.destroyed = true; },
  });
  const conn = acceptWebSocket(validReq, sendSock);
  assert.ok(conn);
  conn.onClose(() => { closeEvents += 1; });
  failNext = true;
  assert.doesNotThrow(() => conn.send('hello'));
  assert.equal(conn.closed, true);
  assert.equal(sendDestroyed, true);
  assert.equal(closeEvents, 1);

  // 5. socket.write throws during ping -> pong reply -> triggers onClose without throwing.
  let failPong = false;
  let pongClose = 0;
  const pongSock = Object.assign(new EventEmitter(), {
    destroyed: false,
    writable: true,
    write() { if (failPong) throw new Error('EPIPE'); },
    end() {},
    destroy() { this.destroyed = true; },
  });
  const conn2 = acceptWebSocket(validReq, pongSock);
  conn2.onClose(() => { pongClose += 1; });
  failPong = true;
  assert.doesNotThrow(() => pongSock.emit('data', maskedClientFrame(0x9, Buffer.from('ping'))));
  assert.equal(conn2.closed, true);
  assert.equal(pongClose, 1);
});

test('#228 item 12b: interceptRoutes and interceptUpgrades clean up prototype shadows on dispose', () => {
  class ProtoWebServer {
    constructor() { this.exact = new Map(); this.prefixes = new Map(); this.upgrades = new Map(); }
    register(r) { return ['proto-reg', r]; }
    registerUpgrade(r) { return ['proto-up', r]; }
  }
  const protoServer = new ProtoWebServer();
  assert.equal(Object.hasOwn(protoServer, 'register'), false);
  assert.equal(Object.hasOwn(protoServer, 'registerUpgrade'), false);

  const r1 = interceptRoutes(protoServer, new Map([['/sidebar/write', orig => orig]]));
  const u1 = interceptUpgrades(protoServer, new Map([['/sidebar/ws/fs-watch', orig => orig]]));
  assert.equal(Object.hasOwn(protoServer, 'register'), true);
  assert.equal(Object.hasOwn(protoServer, 'registerUpgrade'), true);

  r1();
  u1();
  assert.equal(Object.hasOwn(protoServer, 'register'), false);
  assert.equal(Object.hasOwn(protoServer, 'registerUpgrade'), false);
  assert.deepEqual(protoServer.register('x'), ['proto-reg', 'x']);
  assert.deepEqual(protoServer.registerUpgrade('y'), ['proto-up', 'y']);
});
