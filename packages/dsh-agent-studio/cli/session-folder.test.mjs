import assert from 'node:assert/strict';
import test from 'node:test';
import { createRpcDispatcher } from './rpc-dispatch.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { ChannelState, EnvironmentKind, EnvironmentState } from '../store.mjs';

test('#151: the project row resolves live and cold sessions by owner and anchor, never by /workspace', async () => {
  const router = new SessionRouter();
  const sessions = new Map(), saved = new Map(), rows = new Map();
  for (const [name, root] of [['shop', '/workspace'], ['ledger', '/workspace'], ['source', '/srv/package']]) {
    const anchor = `/anchors/${name}`;
    router.bindWorkspace(anchor, { root, key: name, fs: {}, subprocess: {}, local: true });
    sessions.set(name, { header: { cwd: anchor }, current: '/workspace' });
    rows.set(anchor, { name, host_id: `${name}-host`, kind: name === 'source' ? EnvironmentKind.host : EnvironmentKind.sandbox,
      state: EnvironmentState.ready, connection: { state: ChannelState.connected }, remote_root: '/not-the-execution-path' });
  }
  sessions.set('local', { header: { cwd: '/workspace' } });
  sessions.set('unknown-anchor', { header: { cwd: '/anchors/missing' } });
  saved.set('old', { header: { cwd: '/anchors/ledger/src' }, cwd: '/workspace' });
  saved.set('older', { cwd: '/anchors/shop/src' });
  const dispatch = createRpcDispatcher({
    ctx: { sessions, workingDirectory: { get: session => session.current } }, router,
    getSessionPersistence: () => ({ stat: async id => saved.get(id) }),
    workspaces: { anchorsRoot: '/anchors', byAnchor: (owner, anchor) => owner === 'owner' ? rows.get(anchor) : undefined },
    hosts: { get: (_, name) => ({ name }) },
  });
  const get = (session_id, extra, owner = 'owner') => dispatch('session.folder.get', { session_id, ...extra }, undefined, owner);
  const shop = { name: 'shop', host: 'shop-host', kind: EnvironmentKind.sandbox };
  assert.deepEqual(await get('shop'), { ...shop, path: '/workspace' });
  assert.deepEqual(await get('ledger'), { name: 'ledger', host: 'ledger-host', kind: EnvironmentKind.sandbox, path: '/workspace' });
  assert.equal((await get('old')).path, '/workspace/src');
  assert.equal((await get('older')).path, '/workspace/src');
  sessions.get('source').current = '/anchors/source/lib';
  assert.equal((await get('source')).path, '/srv/package/lib');
  sessions.get('source').current = '/anchors/shop/lib';
  assert.equal((await get('source')).path, '/srv/package');
  assert.deepEqual(await get('local'), { local: true });
  for (const id of ['unknown-anchor', 'missing']) assert.deepEqual(await get(id), { unavailable: true });
  await assert.rejects(get('shop', { path: '/anchors/ledger' }), { code: 'unknown-field' });
  assert.deepEqual(await get('shop', {}, 'other'), { removed: true });
  const ws = rows.get('/anchors/shop');
  ws.connection.state = ChannelState.suspended;
  router.suspendWorkspace('/anchors/shop');
  assert.deepEqual(await get('shop'), { ...shop, unavailable: true });
  ws.tombstone = true;
  assert.deepEqual(await get('shop'), { removed: true });
});
