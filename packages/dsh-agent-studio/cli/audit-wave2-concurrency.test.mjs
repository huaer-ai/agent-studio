// Audit Wave 2 Control Plane Regression Suite:
// - P0-5: DaemonClient #finishReattach drains holdback on failed attachAndReplay
// - C-P2-4: acceptWebSocket socket.on('error') & finish destroy
// - P0-7: agent.list filtered reconcile bug, onlineHostIds scoping & real exited superseding daemon-restarted
// - C-P1-5 / C-P1-6: WorkspaceProvider sync suspend before async reconcile & deduplicated pending Map timers
// - C-P2-6: attachDirectTurnAutoCheck cleans up closed host client listeners on reconnect
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, Store, now } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { acceptWebSocket } from '../hosts/daemon-hub.mjs';
import { RunJournal } from './run-journal.mjs';
import { dispatchAgentRpc } from './agent-wait.mjs';
import { WorkspaceProvider } from '../providers/workspace-provider.mjs';
import { attachDirectTurnAutoCheck } from './workspace-autocheck.mjs';

test('Wave 2 P0-5: DaemonClient drains holdback seq 1..N when attachAndReplay fails', async () => {
  let lineCb = null;
  const sent = [];
  const client = DaemonClient.fromTransport({
    sendLine(line) { sent.push(JSON.parse(line)); },
    onLine(fn) { lineCb = fn; },
    onClose() {},
    close() {},
  });

  const received = [];
  client.onEvent(ev => received.push(ev));

  const attachPromise = client.attachAndReplay('run-p05', 0);
  // While attach is in flight (sub.active === 1), live events seq 1, 2, 3 arrive and enter holdback.
  lineCb(JSON.stringify({ jsonrpc: '2.0', method: 'agent.event', params: { run_id: 'run-p05', seq: 1, kind: 'delta', data: { text: 'a' } } }));
  lineCb(JSON.stringify({ jsonrpc: '2.0', method: 'agent.event', params: { run_id: 'run-p05', seq: 2, kind: 'delta', data: { text: 'b' } } }));
  lineCb(JSON.stringify({ jsonrpc: '2.0', method: 'agent.event', params: { run_id: 'run-p05', seq: 3, kind: 'exited', data: { exit_code: 0 } } }));
  assert.equal(received.length, 0, 'held while attach is active');

  // Fail the RPC attach call
  const reqId = sent[0].id;
  lineCb(JSON.stringify({ jsonrpc: '2.0', id: reqId, error: { code: -32000, message: 'transient-timeout' } }));
  await assert.rejects(() => attachPromise, /transient-timeout/);

  assert.deepEqual(received.map(e => e.seq), [1, 2, 3], 'holdback events must drain instead of deadlocking');
  // Subsequent seq 4 must emit immediately too
  lineCb(JSON.stringify({ jsonrpc: '2.0', method: 'agent.event', params: { run_id: 'run-p05', seq: 4, kind: 'delta', data: { text: 'c' } } }));
  assert.deepEqual(received.map(e => e.seq), [1, 2, 3, 4]);
  client.close();
});

test('Wave 2 C-P2-4: acceptWebSocket survives repeated socket errors and destroys socket on finish', () => {
  class FakeSocket extends EventEmitter {
    destroyed = false;
    writableEnded = false;
    writes = [];
    write(buf) { this.writes.push(buf); return true; }
    end() { this.writableEnded = true; }
    destroy() { this.destroyed = true; }
  }
  const sock = new FakeSocket();
  const closedReasons = [];
  const transport = acceptWebSocket({ headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } }, sock, Buffer.alloc(0));
  transport.onClose(r => closedReasons.push(r));

  sock.emit('error', new Error('ECONNRESET'));
  // Second error must NOT throw uncaught EventEmitter error
  assert.doesNotThrow(() => sock.emit('error', new Error('EPIPE')));
  assert.equal(sock.destroyed, true, 'socket must be destroyed in finish()');
  assert.deepEqual(closedReasons, ['ECONNRESET']);
});

test('Wave 2 P0-7: filtered agent.list never reconciles other-env runs, offline hosts stay running, and real exited supersedes daemon-restarted', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-w2-p07-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'studio.db'));
  t.after(() => store.close());
  const journal = new RunJournal({ store });
  const oldTs = new Date(Date.now() - 5 * 60_000).toISOString();

  // Seed two running runs on different workspaces/hosts + one offline-host run
  journal.upsertRun(store.principal, { run_id: 'run-env1', environment_id: 'ws-1', session_id: 's1', backend: 'codex', state: RunState.running, created_at: oldTs }, { host_id: 'h-online' });
  journal.upsertRun(store.principal, { run_id: 'run-env2', environment_id: 'ws-2', session_id: 's2', backend: 'codex', state: RunState.running, created_at: oldTs }, { host_id: 'h-online' });
  journal.upsertRun(store.principal, { run_id: 'run-offline', environment_id: 'ws-3', session_id: 's3', backend: 'codex', state: RunState.running, created_at: oldTs }, { host_id: 'h-offline' });
  store.db.prepare('UPDATE run_history SET updated_at=?').run(oldTs);

  const liveRuns = [
    { run_id: 'run-env1', environment_id: 'ws-1', session_id: 's1', state: RunState.running },
    { run_id: 'run-env2', environment_id: 'ws-2', session_id: 's2', state: RunState.running },
  ];
  const coordinator = {
    list: (_p, filter = {}) => liveRuns.filter(r => (!filter.environment_id || r.environment_id === filter.environment_id) && (!filter.session_id || r.session_id === filter.session_id)),
  };
  const daemons = { clients: new Map([['h-online', { closed: false }]]) };

  // Call agent.list filtered to ws-1: run-env2 (active in coordinator) & run-offline (host offline) must NOT be interrupted!
  const res = await dispatchAgentRpc('agent.list', { environment_id: 'ws-1' }, undefined, store.principal, {
    coordinator,
    runLineage: { journal, decorateRuns: r => r },
    daemons,
  });
  assert.equal(res.runs.length, 1);
  assert.equal(journal.getRun(store.principal, 'run-env2').state, RunState.running, 'active run in other workspace must stay running');
  assert.equal(journal.getRun(store.principal, 'run-offline').state, RunState.running, 'run on offline host must not be marked daemon-restarted yet');

  // If a run WAS synthetically marked daemon-restarted, a real exited event must supersede it cleanly
  assert.equal(journal.reconcileStaleRunning(store.principal, new Set(['run-env1', 'run-env2']), { minAgeMs: 0 }), 1);
  assert.equal(journal.getRun(store.principal, 'run-offline').error, 'daemon-restarted');
  journal.appendEvent('run-offline', { seq: 5, kind: 'exited', data: { state: RunState.completed, exit_code: 0 } });
  const superseded = journal.getRun(store.principal, 'run-offline');
  assert.equal(superseded.state, RunState.completed);
  assert.equal(superseded.exit_code, 0);
  assert.equal(superseded.error, null);
});

test('Wave 2 C-P1-5 & C-P1-6: WorkspaceProvider suspends synchronously before async reconcile IO and deduplicates reconnect timers', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-w2-ws-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'studio.db'));
  t.after(() => store.close());
  const at = now();
  store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,alias,transport,identity,generation,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .run('h1', store.principal, 'host1', 'h1', 'ssh', 'id1', 1, HostState.ready, at, at);
  store.db.prepare(`INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,generation,state,tombstone,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,0,?,?)`)
    .run('ws-1', store.principal, 'proj', 'h1', EnvironmentKind.host, '/srv/proj', join(dir, 'anchors/ws-1/proj'), 1, EnvironmentState.ready, at, at);
  // Add a pending sandbox row so reconcile performs async listSandboxes IO
  store.db.prepare(`INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,generation,state,tombstone,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,0,?,?)`)
    .run('ws-sb', store.principal, 'sb', 'h1', EnvironmentKind.sandbox, '/srv/sb', join(dir, 'anchors/ws-sb/sb'), 1, EnvironmentState.creating, at, at);

  const suspendedCalls = [];
  let releaseListSandboxes;
  let suspendedBeforeAsyncIo = false;
  const scheduledTimers = [];
  let clearedTimers = 0;

  const provider = new WorkspaceProvider({
    store,
    hosts: { onEvent: () => () => {}, environments: new Map(), openEnvironment: async () => { throw new Error('offline'); } },
    router: { suspendWorkspace: (anchor, code) => suspendedCalls.push({ anchor, code }), bindWorkspace: () => {} },
    registry: { create: async () => ({ id: 'd1' }), delete: async () => {} },
    anchorsRoot: join(dir, 'anchors'),
    daemons: {
      getClient: () => ({
        listSandboxes: () => {
          suspendedBeforeAsyncIo = suspendedCalls.some(c => c.anchor.endsWith('/ws-1/proj') && c.code === 'environment-connecting');
          return new Promise(resolve => { releaseListSandboxes = () => resolve({ sandboxes: [] }); });
        },
        listWorktrees: async () => ({ worktrees: [] }),
      }),
    },
    timers: {
      set: (fn, ms) => { const tok = { fn, ms, unref() {} }; scheduledTimers.push(tok); return tok; },
      clear: () => { clearedTimers += 1; },
    },
  });
  t.after(() => provider.dispose());

  const recPromise = provider.reconcile();
  // Yield one microtask for `await prev`
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(suspendedBeforeAsyncIo, true, 'ws-1 must be suspended BEFORE async listSandboxes runs');
  releaseListSandboxes();
  await recPromise;

  // C-P1-6: repeated schedule() for same workspace deduplicates into 1 timer in Map
  provider.setConnection('ws-1', ChannelState.suspended, 'channel-disconnected');
  provider.schedule('ws-1');
  provider.schedule('ws-1');
  provider.schedule('ws-1');
  assert.equal(provider.pending.size, 1, 'pending Map must hold at most 1 timer per workspace');
  assert.ok(clearedTimers >= 2, 'previous timers for same workspace must be cleared on re-schedule');
});

test('Wave 2 C-P2-6: attachDirectTurnAutoCheck cleans up old client listeners on host reconnect & close', () => {
  const clientListeners = new Map();
  let onClientCb = null;
  const makeClient = id => {
    const closeCbs = [];
    const evCbs = new Set();
    clientListeners.set(id, evCbs);
    return {
      onEvent(fn) { evCbs.add(fn); return () => evCbs.delete(fn); },
      onClose(fn) { closeCbs.push(fn); },
      triggerClose() { for (const fn of closeCbs) fn('closed'); },
    };
  };
  const c1 = makeClient('c1');
  const c2 = makeClient('c2');
  const dispose = attachDirectTurnAutoCheck({
    principal: 'owner',
    workspaces: { get: () => { throw new Error('none'); } },
    daemons: {
      clients: new Map([['h1', c1]]),
      onClient(fn) { onClientCb = fn; return () => { onClientCb = null; }; },
    },
  });
  assert.equal(clientListeners.get('c1').size, 1);
  // Host reconnects with new client c2 -> c1 listener must be unsubscribed!
  onClientCb('h1', c2);
  assert.equal(clientListeners.get('c1').size, 0, 'old host client listener must be unsubscribed on reconnect');
  assert.equal(clientListeners.get('c2').size, 1);
  // Closing c2 cleans up c2 listener automatically
  c2.triggerClose();
  assert.equal(clientListeners.get('c2').size, 0, 'listener must be unsubscribed on client close');
  dispose();
});
