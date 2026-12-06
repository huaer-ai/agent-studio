// End-to-end contract regression tests for PR #3 review #6208831605 Findings 1, 2, 3, and 4:
// - #4815401368: persisted dispatch & control idempotency across real SQLite Store reopen + real Go Host Daemon (/bin/cat)
// - #4815401372: persist-before-publish rollback when SQLite deployment INSERT fails, allowing clean retry with same op_id
// - #4815401377: restart recovery of unlisted replay-only startup/ACP-failed runs + clean handling of daemon-evicted history
// - #4815401381: persisted monotonic dispatch_seq ordering survives reverse Go map enumeration in activeForSession, list & switchSessionModel
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { switchSessionModel } from '../cli/orchestrator-tools.mjs';
import { AgentBackend, EnvironmentKind, EnvironmentState, HostState, Store, StudioError } from '../store.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const ARCH = process.arch === 'arm64' ? 'arm64' : 'amd64';
const DAEMON_BIN = join(REPO_ROOT, 'daemon', 'dist', `agent-studio-daemon-linux-${ARCH}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function seedWorkspace(store, dir, envId) {
  const iso = new Date().toISOString();
  store.db.prepare(
    'INSERT OR IGNORE INTO hosts(host_id,principal_id,name,transport,alias,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
  ).run('host-v7', store.principal, 'h-v7', 'ssh', 'h-v7-alias', HostState.ready, iso, iso);
  store.db.prepare(
    'INSERT OR IGNORE INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
  ).run(envId, store.principal, `ws-${envId}`, 'host-v7', EnvironmentKind.host, dir, join(dir, `anchor-${envId}`), EnvironmentState.ready, iso, iso);
}

function makeWiredClient(handlers) {
  let deliver = null;
  const client = new DaemonClient({
    onLine(fn) { deliver = fn; },
    sendLine(raw) {
      const req = JSON.parse(raw);
      queueMicrotask(async () => {
        try {
          const result = await handlers[req.method](req.params, ev => deliver(JSON.stringify({ jsonrpc: '2.0', method: 'agent.event', params: ev })));
          if (result !== undefined) deliver(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }));
        } catch (err) {
          deliver(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: err.message } }));
        }
      });
    },
  });
  return { client, pushEvent: ev => deliver(JSON.stringify({ jsonrpc: '2.0', method: 'agent.event', params: ev })) };
}

describe('AgentRun persisted idempotency, DB failure rollback, unlisted replay-only recovery, and dispatch ordering (review #6208831605)', () => {
  it('persists dispatch & control op_id across real SQLite restart with real Go Host Daemon (/bin/cat outputs text ONCE) (#4815401368)', {
    skip: !existsSync(DAEMON_BIN) ? `Go daemon binary not built at ${DAEMON_BIN}` : false,
  }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v7-real-'));
    const daemonState = join(dir, 'daemon');
    const rpcSock = join(daemonState, 'rpc.sock');
    const daemonProc = spawn(DAEMON_BIN, ['--state-dir', daemonState, '--listen-uds', rpcSock], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      for (let i = 0; i < 60 && !existsSync(rpcSock); i++) await sleep(50);
      assert.ok(existsSync(rpcSock), 'real Go daemon UDS socket ready');

      // Process 1: dispatch real /bin/cat, send ONCE_ONLY once, simulate a pending unconfirmed input, then shut down central!
      const store1 = new Store(join(dir, 'state'));
      const owner = store1.principal;
      seedWorkspace(store1, dir, 'ws-cat');
      const client1 = await DaemonClient.connectUDS(rpcSock);
      const coord1 = new AgentRunCoordinator({ store: store1, resolveEnv: async () => ({ daemon: client1, workdir: dir }) });
      const run1 = await coord1.dispatchAgentRun(owner, {
        op_id: 'op-cat-dispatch', environment_id: 'ws-cat', session_id: 'sess-cat',
        backend: AgentBackend.codex, argv: ['/bin/cat'],
      });
      const in1 = await coord1.controlAgentRun(owner, {
        op_id: 'op-cat-in-1', run_id: run1.run_id, command: 'input', text: 'ONCE_ONLY\n',
      });
      assert.equal(in1.accepted, true);
      // Simulate central crash mid-flight after persisting pending input op 'op-cat-in-pending':
      store1.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(
        `agent_control_op:${owner}:op-cat-in-pending`,
        JSON.stringify({
          op_id: 'op-cat-in-pending', principal_id: owner, run_id: run1.run_id, command: 'input',
          fp: JSON.stringify({ run_id: run1.run_id, command: 'input', text: 'MAYBE_SENT\n', eof: false }), status: 'pending',
        }),
      );
      client1.close();
      store1.close();

      // Process 2: reopen real SQLite Store + fresh coordinator + new UDS client to the SAME surviving Go daemon!
      const store2 = new Store(join(dir, 'state'));
      const client2 = await DaemonClient.connectUDS(rpcSock);
      const coord2 = new AgentRunCoordinator({ store: store2, resolveEnv: async () => ({ daemon: client2, workdir: dir }) });
      await coord2.reconcileEnvironment('ws-cat', client2);

      // 1. Retrying exact same dispatch op_id returns original run_id with ZERO second process on daemon!
      const run1Retry = await coord2.dispatchAgentRun(owner, {
        op_id: 'op-cat-dispatch', environment_id: 'ws-cat', session_id: 'sess-cat',
        backend: AgentBackend.codex, argv: ['/bin/cat'],
      });
      assert.equal(run1Retry.run_id, run1.run_id);
      assert.equal((await client2.listAgents('ws-cat')).runs.length, 1, 'daemon must have ONLY 1 cat process');

      // Mismatched dispatch payload on same op_id across restart -> idempotency-key-conflict!
      await assert.rejects(
        () => coord2.dispatchAgentRun(owner, {
          op_id: 'op-cat-dispatch', environment_id: 'ws-cat', session_id: 'sess-cat',
          backend: AgentBackend.codex, argv: ['/bin/sh', '-c', 'echo diff'],
        }),
        err => err instanceof StudioError && err.code === 'idempotency-key-conflict',
      );

      // 2. Retrying already-accepted input op_id reuses persisted result without writing a second time to /bin/cat!
      const in1Retry = await coord2.controlAgentRun(owner, {
        op_id: 'op-cat-in-1', run_id: run1.run_id, command: 'input', text: 'ONCE_ONLY\n',
      });
      assert.equal(in1Retry.accepted, true);

      // Mismatched control op on same op_id across restart -> idempotency-key-conflict!
      await assert.rejects(
        () => coord2.controlAgentRun(owner, { op_id: 'op-cat-in-1', run_id: run1.run_id, command: 'interrupt' }),
        err => err instanceof StudioError && err.code === 'idempotency-key-conflict',
      );

      // 3. Input op left in pending across crash MUST report control-result-unknown, NEVER resend!
      await assert.rejects(
        () => coord2.controlAgentRun(owner, { op_id: 'op-cat-in-pending', run_id: run1.run_id, command: 'input', text: 'MAYBE_SENT\n' }),
        err => err instanceof StudioError && err.code === 'control-result-unknown',
      );

      // Close /bin/cat stdin with EOF and verify stdout contains ONCE_ONLY strictly ONCE (and zero MAYBE_SENT)!
      await coord2.controlAgentRun(owner, { op_id: 'op-cat-eof', run_id: run1.run_id, command: 'input', text: '', eof: true });
      for (let i = 0; i < 40 && coord2.get(owner, run1.run_id).state === RunState.running; i++) await sleep(50);
      assert.equal(coord2.get(owner, run1.run_id).state, RunState.completed);
      const fullAtt = await client2.attachAgent(run1.run_id, 0);
      const stdoutLines = (fullAtt.events ?? []).filter(e => e.kind === 'stdout').map(e => String(e.data?.text ?? ''));
      assert.deepEqual(stdoutLines.filter(l => l.includes('ONCE_ONLY')), ['ONCE_ONLY'], '/bin/cat must emit ONCE_ONLY strictly once');
      assert.deepEqual(stdoutLines.filter(l => l.includes('MAYBE_SENT')), [], 'pending input across restart must never be resent');

      client2.close();
      store2.close();
    } finally {
      daemonProc.kill('SIGTERM');
      await new Promise(resolveExit => daemonProc.once('exit', resolveExit));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists before publishing in-memory state so SQLite INSERT trigger failure rolls back cleanly and allows op_id retry (#4815401372)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v7-trig-'));
    try {
      const store = new Store(join(dir, 'state'));
      const owner = store.principal;
      seedWorkspace(store, dir, 'ws-trig');
      let startCalls = 0;
      let inputCalls = 0;
      const conn = makeWiredClient({
        'agent.start': async params => { startCalls += 1; return { run_id: params.run_id, state: RunState.running, last_seq: 1 }; },
        'agent.attach': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] }),
        'agent.input': async () => { inputCalls += 1; return { accepted: true }; },
      });
      const coord = new AgentRunCoordinator({ store, resolveEnv: async () => ({ daemon: conn.client, workdir: dir }) });

      // 1. Trigger aborts INSERT on deployment during dispatchAgentRun -> zero memory leaks, zero daemon starts!
      store.db.exec("CREATE TRIGGER fail_dep_insert BEFORE INSERT ON deployment BEGIN SELECT RAISE(ABORT, 'injected-db-failure'); END;");
      await assert.rejects(
        () => coord.dispatchAgentRun(owner, { op_id: 'op-trig-disp', environment_id: 'ws-trig', session_id: 'sess-t', backend: AgentBackend.codex, prompt: 'go' }),
        err => String(err?.message ?? '').includes('injected-db-failure'),
      );
      assert.equal(startCalls, 0);
      assert.equal(coord.runs.size, 0);
      assert.equal(coord.owners.size, 0);
      assert.equal(coord.dispatchOps.size, 0);
      assert.deepEqual(coord.list(owner), []);

      // Drop trigger -> retry with exact same op_id succeeds and starts real run on daemon!
      store.db.exec('DROP TRIGGER fail_dep_insert;');
      const dispatched = await coord.dispatchAgentRun(owner, { op_id: 'op-trig-disp', environment_id: 'ws-trig', session_id: 'sess-t', backend: AgentBackend.codex, prompt: 'go' });
      assert.equal(startCalls, 1);
      assert.equal(dispatched.state, RunState.running);

      // 2. Trigger aborts INSERT on deployment during controlAgentRun('input') -> zero input RPCs, clean retry after recovery!
      store.db.exec("CREATE TRIGGER fail_ctrl_insert BEFORE INSERT ON deployment BEGIN SELECT RAISE(ABORT, 'ctrl-db-failure'); END;");
      await assert.rejects(
        () => coord.controlAgentRun(owner, { op_id: 'op-trig-in', run_id: dispatched.run_id, command: 'input', text: 'hi\n' }),
        err => String(err?.message ?? '').includes('ctrl-db-failure'),
      );
      assert.equal(inputCalls, 0);
      assert.equal(coord.controlOps.size, 0);

      store.db.exec('DROP TRIGGER fail_ctrl_insert;');
      const sent = await coord.controlAgentRun(owner, { op_id: 'op-trig-in', run_id: dispatched.run_id, command: 'input', text: 'hi\n' });
      assert.equal(sent.accepted, true);
      assert.equal(inputCalls, 1);

      conn.client.close();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('discovers unlisted replay-only startup/ACP-failed runs after restart and marks daemon-evicted bindings without ghost runs (#4815401377)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v7-replayonly-'));
    try {
      const store1 = new Store(join(dir, 'state'));
      const owner = store1.principal;
      seedWorkspace(store1, dir, 'ws-acp');
      let failedRunId = null;
      const conn1 = makeWiredClient({
        'agent.start': async params => { failedRunId = params.run_id; throw new Error('acp initialize failed'); },
      });
      const coord1 = new AgentRunCoordinator({ store: store1, resolveEnv: async () => ({ daemon: conn1.client, workdir: dir }) });
      await assert.rejects(
        () => coord1.dispatchAgentRun(owner, { op_id: 'op-acp-fail', environment_id: 'ws-acp', session_id: 'sess-acp', backend: AgentBackend.agy, prompt: 'init' }),
        err => String(err?.message ?? '').includes('acp initialize failed'),
      );
      assert.ok(failedRunId);
      conn1.client.close();
      store1.close();

      // Restart 1: daemon omits failedRunId from agent.list (replay-only abortedRuns), but agent.attach returns failed!
      const store2 = new Store(join(dir, 'state'));
      const conn2 = makeWiredClient({
        'agent.list': async () => ({ runs: [] }),
        'agent.attach': async params => {
          assert.equal(params.run_id, failedRunId);
          return {
            run_id: failedRunId, state: RunState.failed, error: 'acp initialize failed', last_seq: 1, truncated: false,
            events: [{ run_id: failedRunId, seq: 1, kind: 'exited', data: { exit_code: -1, error: 'acp initialize failed', state: RunState.failed } }],
          };
        },
      });
      const coord2 = new AgentRunCoordinator({ store: store2, resolveEnv: async () => ({ daemon: conn2.client, workdir: dir }) });
      await coord2.reconcileEnvironment('ws-acp', conn2.client);
      const recovered = coord2.get(owner, failedRunId);
      assert.equal(recovered.state, RunState.failed);
      assert.equal(recovered.error, 'acp initialize failed');
      conn2.client.close();
      store2.close();

      // Restart 2: daemon history evicted failedRunId (agent.attach -> run-not-found) -> zero ghost runs, binding marked evicted!
      const store3 = new Store(join(dir, 'state'));
      let attachProbes = 0;
      const conn3 = makeWiredClient({
        'agent.list': async () => ({ runs: [] }),
        'agent.attach': async () => { attachProbes += 1; throw new Error('run-not-found'); },
      });
      const coord3 = new AgentRunCoordinator({ store: store3, resolveEnv: async () => ({ daemon: conn3.client, workdir: dir }) });
      await coord3.reconcileEnvironment('ws-acp', conn3.client);
      assert.equal(attachProbes, 1);
      assert.deepEqual(coord3.list(owner), [], 'evicted daemon history must not leave phantom running/failed entries');
      assert.throws(() => coord3.get(owner, failedRunId), err => err instanceof StudioError && err.code === 'run-not-found');

      // Reconciling again makes 0 redundant attach probes because binding was marked evicted!
      await coord3.reconcileEnvironment('ws-acp', conn3.client);
      assert.equal(attachProbes, 1, 'evicted binding must not be re-probed on subsequent reconnects');

      conn3.client.close();
      store3.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('orders activeForSession, list, and switchSessionModel/sessionDefaults by persisted dispatch_seq even when daemon lists [B, A] in reverse (#4815401381)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v7-order-'));
    try {
      const store1 = new Store(join(dir, 'state'));
      const owner = store1.principal;
      seedWorkspace(store1, dir, 'ws-ord');
      const conn1 = makeWiredClient({
        'agent.start': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 1 }),
        'agent.attach': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] }),
      });
      const coord1 = new AgentRunCoordinator({ store: store1, resolveEnv: async () => ({ daemon: conn1.client, workdir: dir }) });
      const runA = await coord1.dispatchAgentRun(owner, { op_id: 'op-ord-a', environment_id: 'ws-ord', session_id: 'sess-ord', backend: AgentBackend.codex, model: 'm-a', prompt: 'A' });
      const runB = await coord1.dispatchAgentRun(owner, { op_id: 'op-ord-b', environment_id: 'ws-ord', session_id: 'sess-ord', backend: AgentBackend.codex, model: 'm-b', prompt: 'B' });
      assert.equal(coord1.activeForSession(owner, 'sess-ord')?.id, runB.run_id);
      assert.deepEqual(coord1.list(owner, { session_id: 'sess-ord' }).map(r => r.run_id), [runA.run_id, runB.run_id]);
      conn1.client.close();
      store1.close();

      // Restart: daemon returns [runB, runA] in REVERSE order (simulating Go map randomization)!
      const store2 = new Store(join(dir, 'state'));
      const switchedRuns = [];
      const conn2 = makeWiredClient({
        'agent.list': async () => ({
          runs: [
            { run_id: runB.run_id, env_id: 'ws-ord', state: RunState.running, last_seq: 1, model: 'm-b' },
            { run_id: runA.run_id, env_id: 'ws-ord', state: RunState.running, last_seq: 1, model: 'm-a' },
          ],
        }),
        'agent.attach': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] }),
        'agent.switch_model': async params => {
          switchedRuns.push(params.run_id);
          return { run_id: params.run_id, model: params.model, seq: 2 };
        },
      });
      const coord2 = new AgentRunCoordinator({ store: store2, resolveEnv: async () => ({ daemon: conn2.client, workdir: dir }) });
      await coord2.reconcileEnvironment('ws-ord', conn2.client);

      assert.equal(coord2.activeForSession(owner, 'sess-ord')?.id, runB.run_id, 'activeForSession MUST still pick later-dispatched B');
      assert.deepEqual(coord2.list(owner, { session_id: 'sess-ord' }).map(r => r.run_id), [runA.run_id, runB.run_id], 'list MUST remain oldest-to-newest [A, B]');

      const sessionDefaults = new Map();
      const sw = await switchSessionModel(
        owner,
        { session_id: 'sess-ord', backend: AgentBackend.codex, model: 'm-next' },
        { coordinator: coord2, store: store2, sessionDefaults },
      );
      assert.equal(sw.mode, 'switched');
      assert.deepEqual(switchedRuns, [runB.run_id], 'switchSessionModel MUST target later-dispatched run B, never older run A');
      assert.equal(sessionDefaults.get('sess-ord')?.run_id, runB.run_id);
      assert.equal(sessionDefaults.get('sess-ord')?.model, 'm-next');

      conn2.client.close();
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
