// #31: count actual NDJSON requests, not JS helper calls or wall-clock thresholds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { posix } from 'node:path';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { openDaemonEnvironment } from '../hosts/daemon-environment.mjs';
import { buildRouterEntry } from '../providers/workspace-helpers.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { HANDLERS } from '../sidebar/bridge.mjs';
import { WorkspaceTransfers } from './file-transfer.mjs';

const root = '/host/project', anchor = '/logical/anchor';
const path = 'sub/doc.txt', content = 'hello\n';
const info = { type: 'file', size: Buffer.byteLength(content), mtimeMs: 125, version: 'file-v1' };
const data_b64 = Buffer.from(content).toString('base64');
const unknownMethod = { error: { code: -32601, message: 'method not found' } };

function answer({ method, params }) {
  switch (method) {
    case 'fs.workspaceList': return { result: { entries: params.path === ''
      ? [{ name: 'sub', type: 'directory' }] : [{ name: 'doc.txt', ...info }], truncated: false } };
    case 'fs.workspaceRead': return { result: { info, data_b64 } };
    case 'fs.workspaceWrite': return { result: { ...info, size: Buffer.from(params.data_b64, 'base64').length, version: 'file-v2', mtimeMs: 250 } };
    case 'fs.search': return { result: { matches: [path], dirs: [], truncated: false } };
    default: throw new Error(`unexpected RPC: ${method}`);
  }
}

// Exercise real router binding (wrapped fs + raw provider), transfer selection and client serialization.
// Only the remote peer is scripted. The Go filesystem tests cover what the peer actually returns.
function bind(t, respond = answer, kind = 'host') {
  let deliver;
  const frames = [];
  const daemon = DaemonClient.fromTransport({
    onLine(fn) { deliver = fn; },
    sendLine(line) {
      const frame = JSON.parse(line);
      frames.push(frame);
      deliver(JSON.stringify({ jsonrpc: '2.0', id: frame.id, ...respond(frame) }));
    },
  });
  const workspace = { remote_root: root, kind, name: 'example' };
  const environment = openDaemonEnvironment({ daemon, root, key: 'example', generation: 1,
    container_id: kind === 'sandbox' ? 'example-container' : undefined });
  const router = new SessionRouter();
  router.bindWorkspace(anchor, buildRouterEntry({ environment, row: workspace, activeDaemon: daemon }));
  const transfers = new WorkspaceTransfers(router);
  t.after(async () => { router.unbindWorkspace(anchor); await environment.close(); daemon.close(); });
  return {
    invoke: (method, payload) => HANDLERS[method]({ files: transfers.for(anchor), session: { anchor, cwd: anchor, workspace }, payload }),
    operate: (op, opts) => transfers.for(anchor).operate(op, opts),
    sent: () => frames.splice(0),
  };
}

for (const kind of ['host', 'sandbox']) {
  test(`#31: ${kind} root, child, small read, filename search and write each use one frame`, async t => {
    const { invoke, operate, sent } = bind(t, answer, kind);
    const strictRoot = kind === 'sandbox';
    for (const [requested, relative, name, isDir] of [['.', '', 'sub', true], ['sub', 'sub', 'doc.txt', false]]) {
      const { entries } = await invoke('fs.tree', { path: requested });
      assert.deepEqual(entries.map(e => [e.path, e.isDir]), [[posix.join(root, relative, name), isDir]]);
      assert.deepEqual(sent().map(({ method, params }) => [method, params]), [
        ['fs.workspaceList', { root, path: relative, limit: 2000, strictRoot }],
      ]);
    }
    const read = await invoke('fs.read', { path });
    assert.deepEqual(read, { kind: 'text', content, size: info.size, version: info.version, mtimeMs: info.mtimeMs });
    assert.deepEqual(sent().map(({ method, params }) => [method, params]), [
      ['fs.workspaceRead', { root, path, maxEditable: 5 * 2 ** 20, head: 4096, strictRoot }],
    ]);
    assert.deepEqual((await invoke('fs.search', { query: 'doc.txt' })).matches, [`${root}/${path}`]);
    assert.deepEqual(sent().map(frame => frame.method), ['fs.search']);
    const wr = await operate({ op: 'write', path, maxBytes: 8 << 20, expectedMtimeMs: info.mtimeMs, expectedVersion: info.version }, { input: 'updated\n' });
    assert.equal(wr.version, 'file-v2');
    assert.deepEqual(sent().map(frame => frame.method), ['fs.workspaceWrite']);
  });
}

test('#31: only method-not-found selects legacy reads/writes, once per method and client', async t => {
  const { invoke, operate, sent } = bind(t, frame => {
    switch (frame.method) {
      case 'fs.workspaceRead':
      case 'fs.workspaceWrite':
        return unknownMethod;
      case 'fs.resolve': return { result: { targetKey: posix.resolve(frame.params.cwd, frame.params.path) } };
      case 'fs.stat': return { result: { info } };
      case 'fs.readBytes': return { result: { data_b64 } };
      case 'fs.readRange': return { result: { data_b64 } };
      case 'fs.writeBytes': return { result: { ...info, version: 'legacy-v2', mtimeMs: 260 } };
      default: return answer(frame);
    }
  });
  const legacy = ['fs.resolve', 'fs.resolve', 'fs.stat', 'fs.readBytes'];
  for (const expected of [['fs.workspaceRead', ...legacy], legacy]) {
    assert.equal((await invoke('fs.read', { path })).content, content);
    assert.deepEqual(sent().map(f => f.method), expected);
  }
  const legacyWrite = ['fs.resolve', 'fs.resolve', 'fs.stat', 'fs.readRange', 'fs.writeBytes'];
  for (const expected of [['fs.workspaceWrite', ...legacyWrite], legacyWrite]) {
    assert.equal((await operate({ op: 'write', path, expectedVersion: info.version }, { input: 'hello\n' })).version, 'legacy-v2');
    assert.deepEqual(sent().map(f => f.method), expected);
  }
  await invoke('fs.tree', { path: '.' });
  assert.deepEqual(sent().map(f => f.method), ['fs.workspaceList']);
  const next = bind(t);
  await next.invoke('fs.read', { path });
  assert.deepEqual(next.sent().map(f => f.method), ['fs.workspaceRead']);
});

test('#31: an invalid compound reply fails the operation without disabling the method', async t => {
  const { invoke, sent } = bind(t, () => ({ result: {} }));
  for (const [method, expected] of [['fs.tree', 'fs.workspaceList'], ['fs.read', 'fs.workspaceRead']]) {
    for (let i = 0; i < 2; i++) {
      await assert.rejects(invoke(method, { path }), { code: 'fs-error' });
      assert.deepEqual(sent().map(f => f.method), [expected]);
    }
  }
});

test('#31: an ordinary filesystem error is returned, not retried on a different path', async t => {
  const { invoke, sent } = bind(t, () => ({ error: { code: -32000, message: 'not permitted', data: { fs_code: 'FS_PERMISSION_DENIED' } } }));
  for (const [method, expected] of [['fs.tree', 'fs.workspaceList'], ['fs.read', 'fs.workspaceRead']]) {
    await assert.rejects(invoke(method, { path }), { code: 'permission-denied' });
    assert.deepEqual(sent().map(f => f.method), [expected]);
  }
});
