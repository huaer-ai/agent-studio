import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { SessionRouter, routeWorkspaceFiles, WORKSPACE_FILE_METHODS } from '../router/session-router.mjs';
import { mountOwnerRpc, storedSessionCwd, studioLoginUrl, workspaceFileScopes } from './plugin-helpers.mjs';
import { installClientAssets } from '../client/assets.mjs';

function makeReq({ method = 'POST', url = '/agent-studio-rpc/status', headers = { 'content-type': 'application/json' }, body = '' } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.resume = () => {};
  queueMicrotask(() => {
    if (body !== undefined && body !== null) req.emit('data', Buffer.from(body));
    req.emit('end');
  });
  return req;
}

function makeRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.writableEnded = false;
  res.body = '';
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.writeHead = (code, hdrs = {}) => {
    res.statusCode = code;
    for (const [k, v] of Object.entries(hdrs)) res.headers[k.toLowerCase()] = v;
  };
  res.end = chunk => {
    if (chunk !== undefined) res.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    res.writableEnded = true;
  };
  return res;
}

test('mountOwnerRpc uses ctx.connection.rpc.handle directly when available', () => {
  const calls = [];
  const dispose = () => { calls.push('disposed'); };
  const ctx = {
    connection: { rpc: { handle: (channel, fn) => { calls.push([channel, typeof fn]); return dispose; } } },
    webServer: { register: () => { throw new Error('webServer should not be used'); } },
  };
  const out = mountOwnerRpc(ctx, '/agent-studio-rpc', async () => ({ ok: true }));
  assert.equal(out, dispose);
  assert.deepEqual(calls, [['/agent-studio-rpc', 'function']]);
});

test('mountOwnerRpc rethrows errors unrelated to missing webServer inject', () => {
  const ctx = {
    connection: { rpc: { handle: () => { throw new Error('duplicate channel'); } } },
    webServer: { register: () => { throw new Error('webServer should not be used'); } },
  };
  assert.throws(() => mountOwnerRpc(ctx, '/agent-studio-rpc', async () => ({ ok: true })), /duplicate channel/);
});

test('mountOwnerRpc falls back to webServer gated by connection.admit when connection lacks webServer inject', async () => {
  let registered = null;
  let admission = { peer: { principal: { kind: 'owner' } } };
  const seen = [];
  const ctx = {
    logger: { info: () => {} },
    connection: {
      rpc: { handle: () => { throw new Error('cannot get property "webServer" without inject'); } },
      admit: () => admission,
    },
    webServer: {
      register: route => {
        registered = route;
        return () => { registered = null; };
      },
    },
  };

  const dispose = mountOwnerRpc(ctx, '/agent-studio-rpc', async (method, payload, signal, peer) => {
    seen.push({ method, payload, aborted: signal.aborted, peer });
    return { ok: true, value: { echo: payload } };
  }, { maxBodyBytes: 256 });

  assert.equal(registered.kind, 'prefix');
  assert.equal(registered.path, '/agent-studio-rpc');

  // 1. Rejection 401 and 403 block without invoking handler
  admission = { rejection: 401 };
  let res = makeRes();
  await registered.handler(makeReq({ body: '{}' }), res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body, 'unauthorized');
  assert.equal(seen.length, 0);

  admission = { rejection: 403 };
  res = makeRes();
  await registered.handler(makeReq({ body: '{}' }), res);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body, 'forbidden');

  for (const denied of [{}, { peer: { principal: { kind: 'guest' } } }]) {
    admission = denied;
    res = makeRes();
    await registered.handler(makeReq({ body: '{}' }), res);
    assert.equal(res.statusCode, 403);
  }

  // 2. Admitted requests validate method, endpoint, content-type, size, JSON, and envelope
  admission = { peer: { principal: { kind: 'owner' } } };

  res = makeRes();
  await registered.handler(makeReq({ method: 'GET', url: '/agent-studio-rpc/status' }), res);
  assert.equal(res.statusCode, 404);

  res = makeRes();
  await registered.handler(makeReq({ url: '/agent-studio-rpc/../escape' }), res);
  assert.equal(res.statusCode, 404);

  res = makeRes();
  await registered.handler(makeReq({ headers: { 'content-type': 'text/plain' }, body: '{}' }), res);
  assert.equal(res.statusCode, 415);

  res = makeRes();
  await registered.handler(makeReq({ body: 'x'.repeat(300) }), res);
  assert.equal(res.statusCode, 413);

  res = makeRes();
  await registered.handler(makeReq({ body: '{bad-json' }), res);
  assert.equal(res.statusCode, 400);

  res = makeRes();
  await registered.handler(makeReq({ body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'other', payload: {} }) }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).result.error.code, 'gateway/bad-request');

  // 3. Valid RPC forwards peer, payload, and returns server-response envelope
  res = makeRes();
  await registered.handler(makeReq({
    url: '/agent-studio-rpc/status',
    body: JSON.stringify({ type: 'client-request', rpcId: 'r2', method: 'status', payload: { ping: 1 } }),
  }), res);
  assert.equal(res.statusCode, 200);
  const reply = JSON.parse(res.body);
  assert.deepEqual(reply, { type: 'server-response', rpcId: 'r2', result: { ok: true, value: { echo: { ping: 1 } } } });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].peer.principal.kind, 'owner');

  dispose();
  assert.equal(registered, null);
});

test('installClientAssets rejects both false and dsh Connection { rejection } verdicts', () => {
  const routes = new Map();
  const webServer = {
    register: route => {
      routes.set(route.path, route.handler);
      return () => routes.delete(route.path);
    },
  };
  let verdict = { rejection: 401 };
  const dispose = installClientAssets({ webServer, admit: () => verdict });
  const handler = routes.get('/agent-studio-assets/styles.css');
  assert.ok(handler);

  const invoke = (method = 'GET') => {
    const res = makeRes();
    handler({ method }, res);
    return res;
  };

  assert.equal(invoke().statusCode, 401);
  verdict = { rejection: 403 };
  assert.equal(invoke().statusCode, 403);
  verdict = false;
  assert.equal(invoke().statusCode, 403);
  verdict = { peer: { principal: { kind: 'owner' } } };
  assert.equal(invoke().statusCode, 200);
  verdict = true;
  assert.equal(invoke().statusCode, 200);

  dispose();
  assert.equal(routes.size, 0);
});


test('0.3 token sign-in never publishes a foreign URL, a non-token entry or an untrusted path', () => {
  const origin = 'http://127.0.0.1:35001';
  const entries = [];
  const ctx = { webServer: {}, emit(server, name, base, urls) {
    assert.equal(server, this.webServer);
    assert.equal(name, 'webserver/entry-url');
    assert.equal(base, origin);
    urls.push(...entries);
  } };
  for (const url of ['invalid', 'https://other.invalid/?token=fake', `${origin}/link?token=fake`, `${origin}/?token=`]) {
    entries.push({ label: 'dsh web', open: true, url });
  }
  assert.throws(() => studioLoginUrl(ctx, origin), { code: 'login-unavailable' });
  entries.push({ label: 'dsh web', open: true, url: `${origin}/?token=test` });
  assert.equal(studioLoginUrl(ctx, origin), entries.at(-1).url);
});

const localScope = (sessionId, rootDir) => ({ sessionId, roots: [{ host: { kind: 'local' }, rootDir }] });

test('#96: live WorkspaceFiles scopes use immutable cwd, never /workspace as local or cross-session identity', async t => {
  const router = new SessionRouter();
  const sessions = new Map();
  for (const id of ['a', 'b']) {
    router.bindWorkspace(`/anchors/${id}`, { key: id, root: '/workspace', fs: { id }, subprocess: {}, accelerate: false });
    sessions.set(id, { header: { cwd: `/anchors/${id}` } });
  }
  const service = { ctx: { fs: { id: 'central' } } };
  for (const method of WORKSPACE_FILE_METHODS) service[method] = async function () { return this.ctx.fs.id; };
  service.stat = async function (scope) { return [this.ctx.fs.id, scope.roots?.[0]?.rootDir ?? scope.workspaceRoot]; };
  const scopes = workspaceFileScopes(sessions, router);
  const routing = routeWorkspaceFiles(service, scopes);
  t.after(() => routing.dispose());
  sessions.set('nested', { header: { cwd: '/anchors/a/apps/shop' } });
  const stat = () => service.stat(localScope('nested', '/workspace'), { path: '/workspace/a.txt' });
  assert.deepEqual(await stat(), ['a', '/workspace/apps/shop']);
  assert.equal(scopes.services('nested'), scopes.services('nested'));
  router.suspendWorkspace('/anchors/a', 'channel-disconnected');
  await assert.rejects(stat(), { code: 'channel-disconnected' });
  router.bindWorkspace('/anchors/a', { key: 'a', root: '/workspace', fs: { id: 'restored' }, subprocess: {}, accelerate: false });
  assert.deepEqual(await stat(), ['restored', '/workspace/apps/shop']);
  router.bind('direct', { key: 'explicit', root: '/explicit', fs: { id: 'direct' }, subprocess: {}, accelerate: false });
  sessions.set('direct', { header: { cwd: '/anchors/b' } });
  assert.deepEqual(await service.stat(localScope('direct', '/explicit'), { path: '/explicit/a.txt' }), ['direct', '/explicit']);
  router.suspend('direct');
  await assert.rejects(service.stat(localScope('direct', '/explicit'), { path: '/explicit/a.txt' }), { code: 'environment-unavailable' });
  const read = (sessionId, rootDir = '/workspace') => service.read(localScope(sessionId, rootDir), { path: `${rootDir}/a.txt` });
  assert.equal(await read('a'), 'restored');
  assert.equal(await read('b'), 'b');
  assert.equal(await read('local', '/local'), 'central');
  router.suspendWorkspace('/anchors/a', 'workspace-removed');
  await assert.rejects(read('a'), { code: 'workspace-removed' });
  assert.throws(() => service.changes(localScope('a', '/workspace'), { path: '/workspace' }), { code: 'workspace-removed' });
  assert.equal(await read('b'), 'b');
  sessions.clear();
  await assert.rejects(read('a', '/anchors/a'), { code: 'workspace-removed' });
  assert.equal(await read('b', '/anchors/b'), 'b');
});

test('#165: native file paths use only the selected binding, including nested and cold scopes', async context => {
  const router = new SessionRouter();
  const sessions = new Map();
  const signal = new AbortController().signal;
  const provider = id => ({
    id,
    async resolve(path, options) {
      assert.equal(options.signal, signal);
      return { id: this.id, path };
    },
    async lstat(path, _options, cancellation) {
      assert.equal(cancellation, signal);
      return { id: this.id, path };
    },
  });
  const bind = (name, id) => router.bindWorkspace(`/anchors/${name}`, {
    key: name, root: '/workspace', fs: provider(id), subprocess: {}, accelerate: false,
  });
  const original = bind('a', 'first');
  bind('b', 'second');
  router.bind('direct', { key: 'direct', anchor: '/anchors/direct', root: '/project', fs: provider('direct'), subprocess: {}, accelerate: false });
  sessions.set('direct', { header: { cwd: '/anchors/a' } });
  sessions.set('live', { header: { cwd: '/anchors/a' } });
  sessions.set('nested', { header: { cwd: '/anchors/a/src' } });
  const service = { ctx: { fs: provider('central') } };
  for (const name of WORKSPACE_FILE_METHODS) service[name] = async function (scope, location) {
    const rootDir = scope.roots?.[0]?.rootDir ?? scope.workspaceRoot;
    const entry = await this.ctx.fs.lstat(location.path, undefined, signal);
    const target = await this.ctx.fs.resolve(location.path, { signal });
    assert.deepEqual(target, entry);
    return { ...target, rootDir };
  };
  const scopes = workspaceFileScopes(sessions, router);
  const routing = routeWorkspaceFiles(service, scopes);
  context.after(() => routing.dispose());
  const live = localScope('live', '/workspace');
  const nested = localScope('nested', '/workspace');
  const cold = localScope('cold', '/anchors/b/src');
  assert.deepEqual(await service.list(localScope('direct', '/anchors/direct'), { path: '/anchors/direct' }), { id: 'direct', path: '/project', rootDir: '/project' });
  assert.deepEqual(await service.list(live, { path: '/anchors/a' }), { id: 'first', path: '/workspace', rootDir: '/workspace' });
  assert.deepEqual(await service.stat(nested, { path: '/anchors/a/src/资料.txt' }), { id: 'first', path: '/workspace/src/资料.txt', rootDir: '/workspace/src' });
  assert.deepEqual(await service.read(cold, { path: '/anchors/b/src/file' }), { id: 'second', path: '/workspace/src/file', rootDir: '/workspace/src' });
  for (const path of ['file', '/workspace/src/file', '/anchors/b/src/file', '/anchors/a/src2/file', '/anchors/a/src/../file']) {
    assert.deepEqual(await service.read(nested, { path }), { id: 'first', path, rootDir: '/workspace/src' });
  }
  assert.equal((await service.list(localScope('local', '/local'), { path: '/anchors/a' })).id, 'central');
  assert.equal((await original.fs.resolve('/anchors/a', { signal })).path, '/anchors/a');
  assert.equal(scopes.services('live'), scopes.forCwd('/anchors/a').entry);
  router.suspendWorkspace('/anchors/a', 'channel-disconnected');
  await assert.rejects(service.list(live, { path: '/anchors/a' }), { code: 'channel-disconnected' });
  bind('a', 'new');
  assert.deepEqual(await service.list(nested, { path: '/anchors/a/src' }), { id: 'new', path: '/workspace/src', rootDir: '/workspace/src' });
  router.suspendWorkspace('/anchors/b', 'workspace-removed');
  assert.throws(() => service.changes(cold, { path: '/anchors/b/src' }), { code: 'workspace-removed' });
});

test('stored sessions resolve the header supplied by the 0.3 persistence provider', async () => {
  const stat = id => ({ header: { cwd: `/anchors/${id}` }, cwd: '/legacy', revision: 2 });
  assert.equal(await storedSessionCwd({ stat }, 'stored'), '/anchors/stored');
  assert.equal(await storedSessionCwd({ stat: () => ({ cwd: '/legacy' }) }, 'old'), '/legacy');
  assert.equal(await storedSessionCwd(undefined, 'missing'), undefined);
});
