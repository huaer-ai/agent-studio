// Contract tests for PR #3 review #6210498872 (8 P2 findings):
// - #4816629116: keep pending turn binding across >=2 consecutive attach failures until consumer receives terminal finish
// - #4816629124: distinguish distinct turns with identical text ("继续" turn1 vs turn2) via stable turn identity
// - #4816629129: preserve original dispatch params on retry after learning native_session_id (no idempotency-key-conflict)
// - #4816629130: idempotently repair persisted completed receipt in SQLite when Attempt 1 succeeds after adoption
// - #4816629132: completed interrupt race whose tail-replay attach drops emits explicit REPLAY_INCOMPLETE (never normal stop)
// - #4816629139: latest user message containing only non-text blocks rejects unsupported-input instead of re-sending prior prompt
// - #4816629141: trim/normalize whitespace-padded model names consistently across validation, defaults & dispatch
// - #4816629144: reject schema-13 backups where an active profile points to a missing version in environment_profile_versions
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AgentBackend, Store, StudioError } from '../store.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DshLlmBridgeAdapter } from '../cli/dsh-llm-bridge.mjs';
import { switchSessionModel, validateBackendModel } from '../cli/orchestrator-tools.mjs';
import { StateError, backupState, restoreState, verifyBackup } from '../cli/state.mjs';

const sha256File = p => createHash('sha256').update(readFileSync(p)).digest('hex');

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v17-'));
  const stateDir = join(dir, 'state');
  const store = new Store(stateDir);
  const principal = store.principal;
  const anchor = join(stateDir, 'anchors', 'ws-1');
  mkdirSync(anchor, { recursive: true, mode: 0o700 });
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,tools_json,created_at,updated_at)
     VALUES('host-1',?,'alpha','ssh','alpha','[]','ready',1,'{}','t','t')`,
  ).run(principal);
  store.db.prepare(
    `INSERT INTO workspaces(workspace_id,principal_id,name,host_id,remote_root,anchor_path,state,created_at,updated_at)
     VALUES('ws-1',?,'ws-1','host-1','/srv/ws-1',?,'ready','t','t')`,
  ).run(principal, anchor);
  return {
    dir, stateDir, store, principal,
    cleanup() { try { store.close(); } catch (err) { void err; } rmSync(dir, { recursive: true, force: true }); },
  };
}

describe('Bridge, validation & schema-13 state v17 contract regressions (PR #3 review #6210498872)', () => {
  it('P2: preserves single startAgent across two consecutive attach failures until terminal delivery (#4816629116)', async () => {
    const env = makeTempStore();
    try {
      let startCalls = 0, bridgeAttachFailuresLeft = 2;
      let initialAttachDone = false;
      const daemon = {
        onEvent() {},
        async startAgent(p) { startCalls += 1; return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id) {
          if (!initialAttachDone) { initialAttachDone = true; throw new StudioError('daemon-disconnected', 'initial attach drop'); }
          if (bridgeAttachFailuresLeft > 0) { bridgeAttachFailuresLeft -= 1; throw new StudioError('daemon-disconnected', `attach drop #${2 - bridgeAttachFailuresLeft}`); }
          return {
            run_id, state: RunState.completed, exit_code: 0, last_seq: 2,
            events: [
              { run_id, seq: 1, kind: 'assistant_delta', data: { delta: 'recovered-on-attempt-3' } },
              { run_id, seq: 2, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
            ],
          };
        },
      };
      const coord = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
      const bridge = new DshLlmBridgeAdapter({ coordinator: coord, principal: env.principal, resolveSessionEnv: async () => ({ environment_id: 'ws-1' }) });

      env.store.db.exec(`
        CREATE TRIGGER block_comp_v17_a BEFORE INSERT ON deployment
        WHEN NEW.key LIKE 'agent_dispatch_op:%' AND NEW.value LIKE '%"status":"completed"%'
        BEGIN SELECT RAISE(ABORT, 'simulated completed write failure'); END;
      `);

      const req = { provider: 'studio:codex', model: 'm-1', sessionId: 'sess-retry3', messages: [{ id: 'turn1', role: 'user', content: 'run once' }] };
      // Attempt 1: completed write fails + attach #1 fails -> startCalls = 1.
      await assert.rejects(async () => { for await (const _c of bridge.stream(req)) { /* drain */ } }, err => err?.code === 'daemon-disconnected');
      assert.equal(startCalls, 1);

      // Attempt 2: DB recovered -> receipt repairs cleanly, BUT attach #2 still fails -> startCalls MUST stay 1!
      env.store.db.exec('DROP TRIGGER block_comp_v17_a');
      await assert.rejects(async () => { for await (const _c of bridge.stream(req)) { /* drain */ } }, err => err?.code === 'daemon-disconnected');
      assert.equal(startCalls, 1);

      // Attempt 3: network recovers -> attach succeeds, consumer gets final stop, startCalls STILL 1 (1 -> 1 -> 1)!
      const chunks = [];
      for await (const c of bridge.stream(req)) chunks.push(c);
      assert.equal(startCalls, 1, 'three attempts of same turn across two attach drops must call startAgent only once');
      assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'recovered-on-attempt-3');
      assert.equal(chunks.at(-1)?.reason.kind, 'stop');
    } finally { env.cleanup(); }
  });

  it('P2: distinct user messages with identical text (turn1 vs turn2 "继续") are never merged into old run (#4816629124)', async () => {
    const env = makeTempStore();
    try {
      let startCalls = 0;
      const runToTag = new Map();
      let failRun1AttachLeft = 2;
      const daemon = {
        onEvent() {},
        async startAgent(p) {
          startCalls += 1;
          runToTag.set(p.run_id, `reply-${startCalls}`);
          return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 };
        },
        async attachAgent(run_id) {
          const tag = runToTag.get(run_id);
          if (tag === 'reply-1' && failRun1AttachLeft > 0) { failRun1AttachLeft -= 1; throw new StudioError('daemon-disconnected', 'turn1 dropped'); }
          return {
            run_id, state: RunState.completed, exit_code: 0, last_seq: 2,
            events: [
              { run_id, seq: 1, kind: 'assistant_delta', data: { delta: tag } },
              { run_id, seq: 2, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
            ],
          };
        },
      };
      const coord = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
      const bridge = new DshLlmBridgeAdapter({ coordinator: coord, principal: env.principal, resolveSessionEnv: async () => ({ environment_id: 'ws-1' }) });

      // Turn 1 (id=turn1, "继续") starts and drops on attach.
      await assert.rejects(
        async () => { for await (const _c of bridge.stream({ provider: 'studio:codex', model: 'm-1', sessionId: 'sess-dup', messages: [{ id: 'turn1', role: 'user', content: '继续' }] })) { /* drain */ } },
        err => err?.code === 'daemon-disconnected',
      );
      assert.equal(startCalls, 1);

      // Turn 2 (id=turn2, same text "继续") MUST start a new run and NOT replay turn1!
      const chunks2 = [];
      for await (const c of bridge.stream({ provider: 'studio:codex', model: 'm-1', sessionId: 'sess-dup', messages: [{ id: 'turn2', role: 'user', content: '继续' }] })) chunks2.push(c);
      assert.equal(startCalls, 2, 'distinct message id=turn2 with same prompt text must dispatch a fresh run');
      assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'reply-2');
      assert.equal(chunks2.at(-1)?.reason.kind, 'stop');
    } finally { env.cleanup(); }
  });

  it('P2: preserves original dispatch params after learning native_session_id mid-turn AND repairs SQLite completed receipt when Attempt 1 succeeds (#4816629129, #4816629130)', async () => {
    const env = makeTempStore();
    try {
      let startCalls = 0;
      const seenNativeOnStart = [];
      let shouldDropTriggerOnAttach = false;
      const daemon = {
        onEvent() {},
        async startAgent(p) {
          startCalls += 1;
          seenNativeOnStart.push(p.native_session_id ?? null);
          return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 };
        },
        async attachAgent(run_id) {
          if (shouldDropTriggerOnAttach) {
            shouldDropTriggerOnAttach = false;
            env.store.db.exec('DROP TRIGGER IF EXISTS block_comp_v17_b');
          }
          return {
            run_id, state: RunState.completed, exit_code: 0, native_session_id: 'native-1', last_seq: 3,
            events: [
              { run_id, seq: 1, kind: 'native_session', data: { session_id: 'native-1' } },
              { run_id, seq: 2, kind: 'assistant_delta', data: { delta: 'full-answer' } },
              { run_id, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
            ],
          };
        },
      };
      const coord = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
      const bridge = new DshLlmBridgeAdapter({ coordinator: coord, principal: env.principal, resolveSessionEnv: async () => ({ environment_id: 'ws-1' }) });

      // Part A (#4816629129): completed write fails -> attach learns native-1 & yields partial text -> consumer closes iterator BEFORE finish -> DB recovers -> retry same message!
      env.store.db.exec(`
        CREATE TRIGGER block_comp_v17_b BEFORE INSERT ON deployment
        WHEN NEW.key LIKE 'agent_dispatch_op:%' AND NEW.value LIKE '%"status":"completed"%'
        BEGIN SELECT RAISE(ABORT, 'simulated completed write failure'); END;
      `);
      const reqA = { provider: 'studio:codex', model: 'm-1', sessionId: 'sess-nat', messages: [{ id: 'm-nat-1', role: 'user', content: 'start work' }] };
      const iter1 = bridge.stream(reqA);
      const c0 = await iter1.next();
      const c1 = await iter1.next();
      assert.equal(c0.value.type, 'block-start');
      assert.equal(c1.value.type, 'text-delta');
      await iter1.return(); // Close before consuming finish chunk!
      assert.equal(bridge.nativeSessions.get('sess-nat:codex'), 'native-1', 'native-1 learned during partial consumption');

      env.store.db.exec('DROP TRIGGER block_comp_v17_b');
      const retryChunks = [];
      for await (const c of bridge.stream(reqA)) retryChunks.push(c);
      assert.equal(startCalls, 1, 'retry after learning native-1 must reuse original dispatch params without conflict or duplicate start');
      assert.deepEqual(seenNativeOnStart, [null]);
      assert.equal(retryChunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'full-answer');
      assert.equal(retryChunks.at(-1)?.reason.kind, 'stop');

      // Part B (#4816629130): completed write fails once, DB recovers during first attach, Attempt 1 succeeds directly -> SQLite MUST be repaired to completed!
      env.store.db.exec(`
        CREATE TRIGGER block_comp_v17_b BEFORE INSERT ON deployment
        WHEN NEW.key LIKE 'agent_dispatch_op:%' AND NEW.value LIKE '%"status":"completed"%'
        BEGIN SELECT RAISE(ABORT, 'simulated completed write failure'); END;
      `);
      shouldDropTriggerOnAttach = true;
      const reqB = { provider: 'studio:codex', model: 'm-1', sessionId: 'sess-rep-db', messages: [{ id: 'm-rep-1', role: 'user', content: 'auto repair' }] };
      const chunksB = [];
      for await (const c of bridge.stream(reqB)) chunksB.push(c);
      assert.equal(startCalls, 2);
      assert.equal(chunksB.at(-1)?.reason.kind, 'stop');
      assert.equal(coord.pendingDispatchTransitions.size, 0, 'coordinator pending repair queue must be drained after successful adoption');

      // Reopen Store from disk and confirm EVERY dispatch op row is status:'completed'!
      env.store.close();
      const reopened = new Store(env.stateDir);
      try {
        const rows = reopened.db.prepare("SELECT key, value FROM deployment WHERE key LIKE 'agent_dispatch_op:%'").all();
        assert.equal(rows.length, 2);
        for (const r of rows) {
          assert.equal(JSON.parse(r.value).status, 'completed', `persisted op ${r.key} must be completed on disk`);
        }
      } finally { reopened.close(); }
    } finally { env.cleanup(); }
  });

  it('P2: completed interrupt race emits explicit REPLAY_INCOMPLETE (never normal stop) when tail-replay attach disconnects (#4816629132)', async () => {
    let attachCalls = 0, unsubCount = 0;
    const adapter = new DshLlmBridgeAdapter({
      principal: 'owner',
      coordinator: {
        async dispatchAgentRun() { return { run_id: 'run-inc-1', state: RunState.running }; },
        async controlAgentRun(_p, params) {
          if (params.command === 'attach') {
            attachCalls += 1;
            if (attachCalls === 1) {
              return {
                run: { run_id: params.run_id, state: RunState.running },
                events: [{ run_id: params.run_id, seq: 1, kind: 'assistant_delta', data: { delta: 'partial...' } }],
                truncated: false,
              };
            }
            throw new StudioError('daemon-disconnected', 'link lost during tail replay');
          }
          return { run: { run_id: params.run_id, state: RunState.completed, exit_code: 0 }, state: RunState.completed, interrupted: false };
        },
        subscribe() { return () => { unsubCount += 1; }; },
        get(_p, run_id) { return { run_id, state: RunState.completed, exit_code: 0 }; },
      },
      resolveSessionEnv: async () => ({ environment_id: 'ws-1' }),
    });

    const ac = new AbortController();
    const iter = adapter.stream({ provider: 'studio:codex', model: 'm-1', sessionId: 's-inc', messages: [{ id: 't-inc', role: 'user', content: 'hi' }], signal: ac.signal });
    await iter.next(); // block-start
    const partial = await iter.next(); // text-delta
    assert.equal(partial.value.text, 'partial...');

    const finP = iter.next();
    await new Promise(r => setImmediate(r));
    ac.abort();
    const fin = await finP;
    assert.equal(fin.value.type, 'finish');
    assert.equal(fin.value.reason.kind, 'error', 'failed tail replay must NOT report normal stop');
    assert.equal(fin.value.reason.failure.code, 'REPLAY_INCOMPLETE');
    assert.equal(fin.value.reason.failure.run_id, 'run-inc-1');
    assert.equal(fin.value.reason.failure.last_seq, 1);
    assert.equal((await iter.next()).done, true);
    assert.equal(attachCalls, 2);
    assert.equal(unsubCount, 1);
  });

  it('P2: image-only latest user message rejects unsupported-input instead of re-dispatching prior user command (#4816629139)', async () => {
    let dispatchCalls = 0;
    const adapter = new DshLlmBridgeAdapter({
      principal: 'owner',
      coordinator: {
        async dispatchAgentRun() { dispatchCalls += 1; return { run_id: 'run-never', state: RunState.running }; },
        subscribe() { return () => {}; },
        get() { return { state: RunState.running }; },
      },
      resolveSessionEnv: async () => ({ environment_id: 'ws-1' }),
    });

    await assert.rejects(
      async () => {
        for await (const _c of adapter.stream({
          provider: 'studio:codex', model: 'm-1', sessionId: 's-img',
          messages: [
            { id: 'u1', role: 'user', content: '更新报告' },
            { id: 'a1', role: 'assistant', content: '已完成' },
            { id: 'u2', role: 'user', content: [{ type: 'image', url: 'data:image/png;base64,AA==' }] },
          ],
        })) { /* drain */ }
      },
      err => err?.code === 'unsupported-input',
    );
    assert.equal(dispatchCalls, 0, 'must never fall back to re-dispatching earlier prompt 更新报告');
  });

  it('P2: trims whitespace-padded model names consistently across switchSessionModel, sessionDefaults & bridge dispatch, and rejects raw padded validateBackendModel (#4816629141)', async () => {
    const profile = { model_config: { providers: { primary: { api: 'openai-responses', models: ['valid'] } } } };
    assert.throws(
      () => validateBackendModel(profile, AgentBackend.codex, ' primary/valid '),
      err => err?.code === 'invalid-model',
    );

    const dispatchedModels = [];
    const daemon = {
      onEvent() {},
      async startAgent(p) { dispatchedModels.push(p.model); return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
      async attachAgent(run_id) {
        return { run_id, state: RunState.completed, exit_code: 0, last_seq: 1, events: [{ run_id, seq: 1, kind: 'exited', data: { exit_code: 0, state: RunState.completed } }] };
      },
    };
    const coord = new AgentRunCoordinator({
      store: { audit() {} },
      resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1', profileContent: profile }),
      checkModel: (pc, b, m) => validateBackendModel(pc, b, m),
    });
    const sessionDefaults = new Map();

    const cfg = await switchSessionModel(
      'owner',
      { session_id: 's-trim', backend: AgentBackend.codex, model: ' primary/valid ', reasoning_effort: ' high ' },
      { coordinator: coord, store: { audit() {} }, profileForSession: () => profile, sessionDefaults },
    );
    assert.equal(cfg.mode, 'configured');
    assert.equal(cfg.model, 'primary/valid');
    assert.equal(cfg.reasoning_effort, 'high');
    assert.equal(sessionDefaults.get('s-trim')?.model, 'primary/valid');

    const bridge = new DshLlmBridgeAdapter({ coordinator: coord, principal: 'owner', sessionDefaults, resolveSessionEnv: async () => ({ environment_id: 'ws-1' }) });
    for await (const _c of bridge.stream({ provider: 'studio:codex', model: 'fallback', sessionId: 's-trim', messages: [{ role: 'user', content: 'go' }] })) { /* drain */ }
    assert.deepEqual(dispatchedModels, ['primary/valid']);
  });

  it('P2: rejects schema-13 backups whose active profile points to a missing version in environment_profile_versions (#4816629144)', () => {
    const env = makeTempStore();
    try {
      // Build a schema-13 database where ready profile p1 points to version=2, but environment_profile_versions only contains version=1!
      const s13State = join(env.dir, 'state-v13-gap');
      const s13Store = new Store(s13State);
      const p13 = s13Store.principal;
      s13Store.db.exec(`
        DROP TABLE host_profiles;
        DROP TABLE environment_profiles;
        CREATE TABLE environment_profiles(
          profile_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, name TEXT NOT NULL,
          version INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'ready',
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE environment_profile_versions(
          profile_id TEXT NOT NULL, version INTEGER NOT NULL, content_json TEXT NOT NULL,
          digest TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(profile_id, version)
        );
        CREATE TABLE host_profiles(
          host_id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, assigned_at TEXT NOT NULL
        );
        INSERT INTO environment_profiles VALUES('p1','${p13}','team',2,'ready','t','t');
        INSERT INTO environment_profile_versions VALUES('p1',1,'{"backends":{}}','d1','t');
        DELETE FROM schema_migrations WHERE version>=14;
        PRAGMA user_version=13;
      `);
      assert.deepEqual(s13Store.db.prepare('PRAGMA foreign_key_check').all(), [], 'schema-13 version pointer is not enforced by SQLite FK');
      s13Store.close();

      // Official backupState must reject it.
      assert.throws(
        () => backupState({ state: s13State, out: join(env.dir, 's13-gap-backup') }),
        err => err instanceof StateError && err.code === 'backup-corrupt' && /missing version 2/.test(err.message),
      );

      // Even an already-created schema-13 backup with valid sha256 must be rejected by verifyBackup & restoreState BEFORE moving healthy active state!
      const forged = join(env.dir, 's13-forged');
      mkdirSync(forged, { recursive: true, mode: 0o700 });
      const forgedDb = join(forged, 'bindings.sqlite');
      writeFileSync(forgedDb, readFileSync(join(s13State, 'bindings.sqlite')));
      writeFileSync(join(forged, 'manifest.json'), JSON.stringify({
        format: 1, created_at: '2026-12-06T00:00:00.000Z', plugin_version: '0.5.0',
        schema_version: 13, database: 'bindings.sqlite', sha256: sha256File(forgedDb), rows: { environment_profiles: 1 },
      }));
      env.store.close();
      assert.throws(() => verifyBackup(forged), err => err instanceof StateError && err.code === 'backup-corrupt');
      assert.throws(() => restoreState({ from: forged, state: env.stateDir }), err => err instanceof StateError && err.code === 'backup-corrupt');
      assert.equal(readdirSync(env.stateDir).some(n => n.startsWith('previous-')), false, 'healthy active state must remain untouched');
    } finally { env.cleanup(); }
  });
});
