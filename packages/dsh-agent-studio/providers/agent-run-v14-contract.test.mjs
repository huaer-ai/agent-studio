// Contract tests for PR #3 review #6209750951 (6 findings: 5 P2 + 1 P3):
// - #4816090453 (P2): switchSessionModel pairs Profile with target run/environment and re-queries on target switch
// - #4816090456 (P2): switchSessionModel passes internal expected_run_id so RPC-time target check runs even when omitted
// - #4816090457 (P2): terminal runs never re-project historical approval_request onto pending_approval_id while still delivering events
// - #4816090461 (P2): restart after failed dispatch-receipt write conservatively throws dispatch-result-unknown even if daemon retains failed history
// - #4816090464 (P2): verifyBackup & restoreState support schema-11 backups (pre-workspaces table) via migrated temp copy without mutating original
// - #4816090465 (P3): Store constructor closes SQLite handle on init failure so repeated verifyBackup leaks zero FDs
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AgentBackend, CURRENT_SCHEMA_VERSION, Store, StudioError } from '../store.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { switchSessionModel } from '../cli/orchestrator-tools.mjs';
import { StateError, backupState, restoreState, verifyBackup } from '../cli/state.mjs';

const sha256File = p => createHash('sha256').update(readFileSync(p)).digest('hex');

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v14-'));
  const stateDir = join(dir, 'state');
  const store = new Store(stateDir);
  const principal = store.principal;
  for (const [hostId, wsId] of [['host-1', 'ws-1'], ['host-2', 'ws-2']]) {
    const anchor = join(stateDir, 'anchors', wsId);
    mkdirSync(anchor, { recursive: true, mode: 0o700 });
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,tools_json,created_at,updated_at)
       VALUES(?,?,?,'ssh',?,'[]','ready',1,'{}','t','t')`,
    ).run(hostId, principal, hostId, hostId);
    store.db.prepare(
      `INSERT INTO workspaces(workspace_id,principal_id,name,host_id,remote_root,anchor_path,state,created_at,updated_at)
       VALUES(?,?,?,?,?,?,'ready','t','t')`,
    ).run(wsId, principal, wsId, hostId, `/srv/${wsId}`, anchor);
  }
  return {
    dir, stateDir, store, principal,
    cleanup() { try { store.close(); } catch (err) { void err; } rmSync(dir, { recursive: true, force: true }); },
  };
}

function makeWireDaemon(handler) {
  let feed;
  const client = new DaemonClient({
    onLine: fn => { feed = fn; },
    sendLine: raw => {
      const req = JSON.parse(raw);
      Promise.resolve().then(() => handler(req, ev => feed(JSON.stringify({ jsonrpc: '2.0', method: 'agent.event', params: ev })))).then(
        result => { if (result !== undefined) feed(JSON.stringify({ jsonrpc: '2.0', id: req.id, result })); },
        err => feed(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: err?.message ?? String(err) } })),
      );
    },
  });
  return { client };
}

function countLeakedProbeFds() {
  const links = [];
  for (const fd of readdirSync('/proc/self/fd')) {
    try {
      const target = readlinkSync(`/proc/self/fd/${fd}`);
      if (target.includes('agent-studio-verify-')) links.push(target);
    } catch (err) { void err; }
  }
  return links;
}

describe('AgentRun & state v14 contract regressions (PR #3 review #6209750951)', () => {
  it('P2: re-queries target run Profile when active run switches across environments during profileForSession (#4816090453)', async () => {
    const env = makeTempStore();
    try {
      const switched = [];
      const audited = [];
      const auditStore = { audit: (...args) => audited.push(args) };
      const daemon = {
        onEvent() {},
        async startAgent(p) { return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id) { return { run_id, state: RunState.running, last_seq: 1, events: [] }; },
        async switchModel(args) { switched.push(args); return { run_id: args.run_id, model: args.model, seq: 2 }; },
      };
      const coord = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
      const sessionDefaults = new Map();

      // ws-1 allows codex with openai-responses; ws-2 declares p/m-target under anthropic-messages (incompatible with codex).
      const profileByEnv = {
        'ws-1': { model_config: { providers: { p: { api: 'openai-responses', models: ['m-init', 'm-target'] } } } },
        'ws-2': { model_config: { providers: { p: { api: 'anthropic-messages', models: ['m-target'] } } } },
      };
      await coord.dispatchAgentRun(env.principal, {
        op_id: 'op-env-a', environment_id: 'ws-1', session_id: 'sess-xenv', backend: AgentBackend.codex, model: 'p/m-init',
      });

      let releaseA, enteredA;
      const enteredAP = new Promise(r => { enteredA = r; });
      const gateA = new Promise(r => { releaseA = r; });
      const queriedEnvs = [];
      let firstCall = true;
      const profileForSession = async (_p, _sid, targetRun) => {
        const chosen = targetRun ?? coord.activeForSession(env.principal, 'sess-xenv');
        queriedEnvs.push(chosen?.environment_id ?? null);
        if (firstCall) { firstCall = false; enteredA(); await gateA; }
        return chosen ? profileByEnv[chosen.environment_id] : undefined;
      };

      const swP = switchSessionModel(
        env.principal,
        { session_id: 'sess-xenv', backend: AgentBackend.codex, model: 'p/m-target' },
        { coordinator: coord, store: auditStore, sessionDefaults, profileForSession },
      );
      await enteredAP;
      await coord.dispatchAgentRun(env.principal, {
        op_id: 'op-env-b', environment_id: 'ws-2', session_id: 'sess-xenv', backend: AgentBackend.codex, model: 'other/m-init',
      });
      releaseA();

      await assert.rejects(
        () => swP,
        err => err?.code === 'incompatible-backend-protocol',
        'must validate against run B profile after target changes mid-lookup',
      );
      assert.deepEqual(queriedEnvs, ['ws-1', 'ws-2']);
      assert.equal(switched.length, 0, 'must not switch B using A profile');
      assert.equal(sessionDefaults.get('sess-xenv'), undefined);

      // Continuous target churn across 3 queries refuses with run-target-mismatch instead of looping forever.
      let churnIdx = 0;
      await assert.rejects(
        () => switchSessionModel(
          env.principal,
          { session_id: 'sess-churn', backend: AgentBackend.codex, model: 'p/m-target' },
          {
            coordinator: coord,
            store: auditStore,
            sessionDefaults,
            profileForSession: async () => {
              churnIdx += 1;
              await coord.dispatchAgentRun(env.principal, {
                op_id: `op-churn-${churnIdx}`, environment_id: 'ws-1', session_id: 'sess-churn', backend: AgentBackend.codex, model: 'p/m-init',
              });
              return profileByEnv['ws-1'];
            },
          },
        ),
        err => err?.code === 'run-target-mismatch',
      );
      assert.equal(churnIdx, 3);
      assert.equal(audited.at(-1)?.[3], 'target_mismatch');
    } finally { env.cleanup(); }
  });

  it('P2: switchSessionModel WITHOUT expected_run_id still aborts before RPC when newer run starts during await #resolveDaemon (#4816090456)', async () => {
    const env = makeTempStore();
    try {
      const switched = [];
      const audited = [];
      const auditStore = { audit: (...args) => audited.push(args) };
      const daemon = {
        onEvent() {},
        async startAgent(p) { return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id) { return { run_id, state: RunState.running, last_seq: 1, events: [] }; },
        async switchModel(args) { switched.push(args); return { run_id: args.run_id, model: args.model, seq: 2 }; },
      };
      let resolveGate = null;
      const coord = new AgentRunCoordinator({
        store: env.store,
        resolveEnv: async () => {
          if (resolveGate) { const g = resolveGate; resolveGate = null; await g(); }
          return { daemon, workdir: '/srv/ws-1' };
        },
      });
      const sessionDefaults = new Map();

      const runA = await coord.dispatchAgentRun(env.principal, {
        op_id: 'op-noexp-a', environment_id: 'ws-1', session_id: 'sess-noexp', backend: AgentBackend.codex, model: 'm-1',
      });
      let releaseResolve, resolveEntered;
      const resolveEnteredP = new Promise(r => { resolveEntered = r; });
      const resolveWait = new Promise(r => { releaseResolve = r; });
      resolveGate = async () => { resolveEntered(); await resolveWait; };

      // Deliberately omit expected_run_id (default CLI / orchestrator tool behavior).
      const swP = switchSessionModel(
        env.principal,
        { session_id: 'sess-noexp', backend: AgentBackend.codex, model: 'm-2' },
        { coordinator: coord, store: auditStore, sessionDefaults },
      );
      await resolveEnteredP;
      const runB = await coord.dispatchAgentRun(env.principal, {
        op_id: 'op-noexp-b', environment_id: 'ws-1', session_id: 'sess-noexp', backend: AgentBackend.codex, model: 'm-1',
      });
      releaseResolve();

      await assert.rejects(
        () => swP,
        err => err?.code === 'run-target-mismatch' && err.expected_run_id === runA.run_id && err.active_run_id === runB.run_id,
      );
      assert.equal(switched.length, 0, 'must NOT silently switch stale run A when B became active during resolveDaemon');
      assert.equal(sessionDefaults.get('sess-noexp'), undefined, 'sessionDefaults must not be mutated on mismatch');
      assert.equal(audited.at(-1)?.[3], 'target_mismatch');
    } finally { env.cleanup(); }
  });

  it('P2: terminal run discovered via agent.list never projects historical approval_request onto pending_approval_id while still delivering replayed events (#4816090457)', async () => {
    const env = makeTempStore();
    try {
      const initialDaemon = {
        onEvent() {},
        async startAgent(p) { return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id) { return { run_id, state: RunState.running, last_seq: 1, events: [{ run_id, seq: 1, kind: 'started', data: { model: 'm-1' } }] }; },
      };
      const coord = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon: initialDaemon, workdir: '/srv/ws-1' }) });
      const run1 = await coord.dispatchAgentRun(env.principal, {
        op_id: 'op-ap-1', environment_id: 'ws-1', session_id: 'sess-ap', backend: AgentBackend.codex, model: 'm-1',
      });
      const delivered = [];
      coord.subscribe(run1.run_id, ev => delivered.push(ev));

      // Reconnect 1: agent.list reports completed, attach disconnects before event replay.
      const w1 = makeWireDaemon(req => {
        if (req.method === 'agent.list') return { runs: [{ run_id: run1.run_id, env_id: 'ws-1', state: RunState.completed, exit_code: 0, last_seq: 3 }] };
        if (req.method === 'agent.attach') { w1.client.close(); return undefined; }
        return {};
      });
      await assert.rejects(() => coord.reconcileEnvironment('ws-1', w1.client));
      assert.equal(coord.get(env.principal, run1.run_id).state, RunState.completed);
      assert.equal(coord.get(env.principal, run1.run_id).pending_approval_id, null);

      // Reconnect 2: replay delivers historical approval_request -> exited; subscribers get both, pending_approval_id stays null!
      const w2 = makeWireDaemon(req => {
        if (req.method === 'agent.list') return { runs: [{ run_id: run1.run_id, env_id: 'ws-1', state: RunState.completed, exit_code: 0, last_seq: 3 }] };
        if (req.method === 'agent.attach') {
          return {
            run_id: run1.run_id, state: RunState.completed, exit_code: 0, last_seq: 3, pending_approval_id: 'ap-stale',
            events: [
              { run_id: run1.run_id, seq: 2, kind: 'approval_request', data: { approval_id: 'ap-stale', tool: 'bash' } },
              { run_id: run1.run_id, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
            ],
          };
        }
        return {};
      });
      await coord.reconcileEnvironment('ws-1', w2.client);
      assert.deepEqual(delivered.map(e => [e.seq, e.kind]), [[2, 'approval_request'], [3, 'exited']]);
      assert.equal(coord.get(env.principal, run1.run_id).state, RunState.completed);
      assert.equal(coord.get(env.principal, run1.run_id).pending_approval_id, null, 'get() must never expose stale approval on terminal run');

      // Explicit attach replay with historical approval_request also keeps pending_approval_id null in snapshot view!
      const coordRef = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon: w2.client, workdir: '/srv/ws-1' }) });
      await coordRef.reconcileEnvironment('ws-1', w2.client);
      const att = await coordRef.controlAgentRun(env.principal, { op_id: 'op-ap-att', run_id: run1.run_id, command: 'attach', last_seq: 0 });
      assert.equal(att.run.state, RunState.completed);
      assert.equal(att.run.pending_approval_id, null, 'attach snapshot must never expose stale approval on terminal run');
      assert.equal(coordRef.get(env.principal, run1.run_id).pending_approval_id, null);
      w2.client.close();
    } finally { env.cleanup(); }
  });

  it('P2: restart after failed dispatch-receipt write conservatively throws dispatch-result-unknown even when daemon retains attachable failed history (#4816090461)', async () => {
    const env = makeTempStore();
    try {
      let startCalls = 0;
      const failedHistory = new Map();
      const daemon = {
        onEvent() {},
        async startAgent(p) {
          startCalls += 1;
          if (p.prompt === 'reject-with-history') {
            failedHistory.set(p.run_id, {
              run_id: p.run_id, state: RunState.failed, exit_code: 1, error: 'startup failed', last_seq: 1,
              events: [{ run_id: p.run_id, seq: 1, kind: 'exited', data: { exit_code: 1, error: 'startup failed', state: RunState.failed } }],
            });
            throw new StudioError('daemon-rpc-error', 'startup failed');
          }
          return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 };
        },
        async attachAgent(run_id) {
          if (failedHistory.has(run_id)) return failedHistory.get(run_id);
          return { run_id, state: RunState.failed, exit_code: 1, last_seq: 2, events: [{ run_id, seq: 2, kind: 'exited', data: { exit_code: 1, state: RunState.failed } }] };
        },
        async attachActiveRuns() { return []; },
      };

      const coord1 = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
      const opKey = `agent_dispatch_op:${env.principal}:op-restart-fail`;
      env.store.db.exec(`
        CREATE TRIGGER block_failed_once BEFORE INSERT ON deployment
        WHEN NEW.key = '${opKey}' AND NEW.value LIKE '%"status":"failed"%'
        BEGIN SELECT RAISE(ABORT, 'simulated disk error'); END;
      `);

      const req = { op_id: 'op-restart-fail', environment_id: 'ws-1', session_id: 'sess-rf', backend: AgentBackend.codex, model: 'm-1', prompt: 'reject-with-history' };
      let firstErr;
      await assert.rejects(
        () => coord1.dispatchAgentRun(env.principal, req),
        err => { firstErr = err; return err?.code === 'dispatch-state-persist-failed' && err.state_persisted === false && Boolean(err.run_id); },
      );
      assert.equal(startCalls, 1);

      // DB recovers, and coordinator RESTARTS BEFORE any retry on coord1!
      env.store.db.exec('DROP TRIGGER block_failed_once');
      const coord2 = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
      await assert.rejects(
        () => coord2.dispatchAgentRun(env.principal, req),
        err => err?.code === 'dispatch-result-unknown' && err.run_id === firstErr.run_id,
        'must conservatively throw dispatch-result-unknown instead of fulfilling state:failed when status is still pending',
      );
      assert.equal(startCalls, 1, 'must NEVER send duplicate startAgent on restart');

      // Even after reconcileEnvironment rehydrates the failed history into coord3.runs, retry still throws dispatch-result-unknown!
      const coord3 = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
      await coord3.reconcileEnvironment('ws-1', daemon);
      assert.equal(coord3.get(env.principal, firstErr.run_id).state, RunState.failed);
      await assert.rejects(
        () => coord3.dispatchAgentRun(env.principal, req),
        err => err?.code === 'dispatch-result-unknown' && err.run_id === firstErr.run_id,
      );
      assert.equal(startCalls, 1);

      // Contrast: a dispatch that genuinely persisted status:'completed' and later exited failed still replays fulfilled!
      const okReq = { op_id: 'op-ok-then-fail', environment_id: 'ws-1', session_id: 'sess-rf2', backend: AgentBackend.codex, model: 'm-1', prompt: 'ok-start' };
      const started = await coord1.dispatchAgentRun(env.principal, okReq);
      const coord4 = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
      const replayed = await coord4.dispatchAgentRun(env.principal, okReq);
      assert.equal(replayed.run_id, started.run_id);
      assert.equal(replayed.state, RunState.failed);
      assert.equal(startCalls, 2);
    } finally { env.cleanup(); }
  });

  it('P2 & P3: verifyBackup handles schema-11 backups via migrated temp copy without mutating original AND closes SQLite FDs on corrupt backups (#4816090464, #4816090465)', () => {
    const env = makeTempStore();
    try {
      // Part 1 (#4816090464): create a real schema-11 database (hosts table only, NO workspaces table!).
      const s11State = join(env.dir, 'state-v11');
      mkdirSync(s11State, { recursive: true, mode: 0o700 });
      const s11DbPath = join(s11State, 'bindings.sqlite');
      const db11 = new DatabaseSync(s11DbPath);
      db11.exec(`
        CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
        CREATE TABLE deployment(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE audit_events(event_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, action TEXT NOT NULL, resource_id TEXT, outcome TEXT NOT NULL, details_json TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE hosts(
          host_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, name TEXT NOT NULL,
          transport TEXT NOT NULL CHECK(transport IN ('ssh')), alias TEXT NOT NULL,
          tags_json TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL CHECK(state IN ('registering','ready','failed','removed')),
          generation INTEGER NOT NULL DEFAULT 1, identity TEXT, hostname TEXT, platform TEXT,
          helper_version TEXT, helper_path TEXT, helper_sha256 TEXT, node_path TEXT, node_version TEXT,
          tools_json TEXT NOT NULL DEFAULT '{}', error_code TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO deployment VALUES('principal_id', 'owner-v11');
        INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,tools_json,created_at,updated_at)
          VALUES('h-v11','owner-v11','legacy-host','ssh','legacy-host','[]','ready',1,'{}','t','t');
        INSERT INTO schema_migrations VALUES(11, 't');
        PRAGMA user_version = 11;
      `);
      db11.close();

      const s11Backup = join(env.dir, 'backup-v11');
      const manifest11 = backupState({ state: s11State, out: s11Backup });
      assert.equal(manifest11.schema_version, 11);
      const s11SnapPath = join(s11Backup, 'bindings.sqlite');
      const s11ShaBefore = sha256File(s11SnapPath);
      chmodSync(s11SnapPath, 0o400);
      const verified11 = verifyBackup(s11Backup);
      assert.equal(verified11.manifest.schema_version, 11);
      assert.equal(verified11.rows.hosts, 1);
      assert.deepEqual(verified11.workspaces, []);
      assert.equal(sha256File(s11SnapPath), s11ShaBefore, 'schema-11 backup must remain untouched & read-only');
      chmodSync(s11SnapPath, 0o600);

      const restoredTarget = join(env.dir, 'restored-v11');
      restoreState({ from: s11Backup, state: restoredTarget });
      const upgraded = new Store(restoredTarget);
      try {
        assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, CURRENT_SCHEMA_VERSION);
        assert.equal(upgraded.db.prepare('SELECT name FROM hosts').get().name, 'legacy-host');
      } finally { upgraded.close(); }

      // Part 2 (#4816090465): 12 consecutive verifyBackup calls on a corrupt-op backup leak ZERO /proc/self/fd descriptors!
      const corruptBackup = join(env.dir, 'backup-corrupt-fd');
      backupState({ state: env.stateDir, out: corruptBackup });
      const corruptDbPath = join(corruptBackup, 'bindings.sqlite');
      const raw = new DatabaseSync(corruptDbPath);
      raw.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(
        `agent_dispatch_op:${env.principal}:op-fd-bad`,
        JSON.stringify({ op_id: 'op-fd-bad', principal_id: env.principal, fp: { bad: 1 }, run_id: 'run-x', environment_id: 'ws-1', status: 'completed' }),
      );
      raw.close();
      const mPath = join(corruptBackup, 'manifest.json');
      const m = JSON.parse(readFileSync(mPath, 'utf8'));
      m.sha256 = sha256File(corruptDbPath);
      writeFileSync(mPath, `${JSON.stringify(m, null, 2)}\n`);

      for (let i = 0; i < 12; i += 1) {
        assert.throws(
          () => verifyBackup(corruptBackup),
          err => err instanceof StateError && err.code === 'backup-corrupt' && err.cause?.code === 'corrupt-op-record',
        );
      }
      assert.deepEqual(countLeakedProbeFds(), [], 'Store init failure must close SQLite handle immediately with zero leaked probe FDs');
    } finally { env.cleanup(); }
  });
});
