// Contract tests for PR #3 review #6210779354 (8 P2 findings):
// - #4816889631: single-priority stable turn ID (no joint hash drift when userMessage.id added or requestId rotates)
// - #4816889634: monotonic dispatch_seq cursor ownership prevents replaying older run A from regressing B's native_session_id
// - #4816889637: persisted native_session_id continuation cursor survives SQLite reopen for subsequent new turns
// - #4816889641: daemon-confirmed cancel with control-receipt-persist-failed finishes with confirmed state + receipt warning
// - #4816889643: conclusive execution evidence repairs uncertain dispatch op to completed while preserving unconfirmed startup guard
// - #4816889645: strict contiguous-prefix reorder buffer delivers 1 -> 2 -> 3 -> stop (never 1 -> 3 -> 2) on live gap recovery
// - #4816889648: backupState / verifyBackup / restoreState validate ProfileService schema types (rejects egress_rules:{}, backends:[])
// - #4816889649: backupState / verifyBackup / restoreState cross-check profile digest against digestOf(normalizeContent(content))
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CURRENT_SCHEMA_VERSION, Store, StudioError } from '../store.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DshLlmBridgeAdapter } from '../cli/dsh-llm-bridge.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { StateError, backupState, restoreState, verifyBackup } from '../cli/state.mjs';

const sha256File = p => createHash('sha256').update(readFileSync(p)).digest('hex');
const textOf = chunks => chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('');
const completedReply = (run_id, delta, extra = {}) => ({
  run_id, state: RunState.completed, exit_code: 0, last_seq: 2, ...extra,
  events: [
    { run_id, seq: 1, kind: 'assistant_delta', data: { delta } },
    { run_id, seq: 2, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
  ],
});

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v19-'));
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

function makeBridge(store, principal, daemon) {
  const coordinator = new AgentRunCoordinator({ store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
  return { coordinator, bridge: new DshLlmBridgeAdapter({ coordinator, principal, resolveSessionEnv: async () => ({ environment_id: 'ws-1' }) }) };
}

async function drain(iter) {
  const chunks = [];
  for await (const c of iter) chunks.push(c);
  return chunks;
}

describe('Bridge turn-id, native cursor, control receipt, uncertain repair, reorder buffer & profile validation v19 (#6210779354)', () => {
  it('P2: single-priority turn identity prevents duplicate starts when userMessage.id appears later or requestId rotates (#4816889631)', async () => {
    const env = makeTempStore();
    try {
      // A. Same turnId, first attempt without userMessage.id -> retry after persistence WITH userMessage.id -> 1 daemon start!
      let startsA = 0, dropsA = 2;
      const daemonA = {
        onEvent() {},
        async startAgent(p) { startsA += 1; return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id) {
          if (dropsA > 0) { dropsA -= 1; throw new StudioError('daemon-disconnected', 'drop A'); }
          return completedReply(run_id, 'turnid-once');
        },
      };
      const { bridge: bA } = makeBridge(env.store, env.principal, daemonA);
      await assert.rejects(() => drain(bA.stream({
        provider: 'studio:codex', model: 'm-1', sessionId: 'sess-tid', turnId: 'turn-1',
        messages: [{ role: 'user', content: 'run it' }],
      })), err => err?.code === 'daemon-disconnected');
      const chunksA = await drain(bA.stream({
        provider: 'studio:codex', model: 'm-1', sessionId: 'sess-tid', turnId: 'turn-1',
        messages: [{ id: 'msg-persisted-1', role: 'user', content: 'run it' }],
      }));
      assert.equal(startsA, 1, 'same turnId with newly persisted message id must NOT start a second run');
      assert.equal(textOf(chunksA), 'turnid-once');
      assert.equal(chunksA.at(-1)?.reason.kind, 'stop');

      // B. Same userMessage.id while rotating per-attempt requestId -> 1 daemon start!
      let startsB = 0, dropsB = 2;
      const daemonB = {
        onEvent() {},
        async startAgent(p) { startsB += 1; return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id) {
          if (dropsB > 0) { dropsB -= 1; throw new StudioError('daemon-disconnected', 'drop B'); }
          return completedReply(run_id, 'reqid-once');
        },
      };
      const { bridge: bB } = makeBridge(env.store, env.principal, daemonB);
      await assert.rejects(() => drain(bB.stream({
        provider: 'studio:codex', model: 'm-1', sessionId: 'sess-reqid', requestId: 'req-attempt-1',
        messages: [{ id: 'msg-stable-1', role: 'user', content: 'run it' }],
      })), err => err?.code === 'daemon-disconnected');
      const chunksB = await drain(bB.stream({
        provider: 'studio:codex', model: 'm-1', sessionId: 'sess-reqid', requestId: 'req-attempt-2',
        messages: [{ id: 'msg-stable-1', role: 'user', content: 'run it' }],
      }));
      assert.equal(startsB, 1, 'changing per-attempt requestId with same message id must NOT start a second run');
      assert.equal(textOf(chunksB), 'reqid-once');
      assert.equal(chunksB.at(-1)?.reason.kind, 'stop');
    } finally { env.cleanup(); }
  });

  it('P2: replaying older run A never regresses B continuation cursor AND cursor persists across SQLite reopen for new turns (#4816889634, #4816889637)', async () => {
    const env = makeTempStore();
    try {
      const starts = [];
      let dropsA = 2;
      const byRun = new Map();
      const daemon = {
        onEvent() {},
        async startAgent(p) {
          starts.push({ run_id: p.run_id, prompt: p.prompt, native_session_id: p.native_session_id ?? null });
          const native = p.prompt === 'turn-A' ? 'native-A' : p.prompt === 'turn-B' ? 'native-B' : 'native-C';
          byRun.set(p.run_id, { prompt: p.prompt, native });
          return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 };
        },
        async attachAgent(run_id) {
          const info = byRun.get(run_id);
          if (info.prompt === 'turn-A' && dropsA > 0) { dropsA -= 1; throw new StudioError('daemon-disconnected', 'A drop'); }
          return {
            run_id, state: RunState.completed, exit_code: 0, native_session_id: info.native, last_seq: 3,
            events: [
              { run_id, seq: 1, kind: 'native_session', data: { session_id: info.native } },
              { run_id, seq: 2, kind: 'assistant_delta', data: { delta: `ok:${info.prompt}` } },
              { run_id, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
            ],
          };
        },
      };
      const { bridge } = makeBridge(env.store, env.principal, daemon);

      // 1. A starts and drops on attach.
      const reqA = { provider: 'studio:codex', model: 'm-1', sessionId: 'sess-cur', messages: [{ id: 'mA', role: 'user', content: 'turn-A' }] };
      await assert.rejects(() => drain(bridge.stream(reqA)), err => err?.code === 'daemon-disconnected');
      // 2. B completes and commits native-B.
      const chunksB = await drain(bridge.stream({ provider: 'studio:codex', model: 'm-1', sessionId: 'sess-cur', messages: [{ id: 'mB', role: 'user', content: 'turn-B' }] }));
      assert.equal(chunksB.at(-1)?.replayState?.response?.native_session_id, 'native-B');
      // 3. Retry A -> attaches A, reports A's own native-A on A's finish, MUST NOT overwrite session cursor native-B!
      const chunksA = await drain(bridge.stream(reqA));
      assert.equal(chunksA.at(-1)?.replayState?.response?.native_session_id, 'native-A');
      assert.equal(bridge.nativeSessions.get('sess-cur:codex'), 'native-B', 'older run A replay must NOT regress cursor to native-A');
      // 4. Turn C MUST carry native-B!
      await drain(bridge.stream({ provider: 'studio:codex', model: 'm-1', sessionId: 'sess-cur', messages: [{ id: 'mC', role: 'user', content: 'turn-C' }] }));
      assert.equal(starts.length, 3);
      assert.equal(starts[2].native_session_id, 'native-B', 'turn C must inherit native-B, never regressed native-A');

      // 5. Reopen SQLite + brand-new coordinator & bridge -> new Turn D MUST inherit persisted native-C!
      env.store.close();
      const reopened = new Store(env.stateDir);
      try {
        const { bridge: bridge2 } = makeBridge(reopened, env.principal, daemon);
        await drain(bridge2.stream({ provider: 'studio:codex', model: 'm-1', sessionId: 'sess-cur', messages: [{ id: 'mD', role: 'user', content: 'turn-D' }] }));
        assert.equal(starts.length, 4);
        assert.equal(starts[3].native_session_id, 'native-C', 'new turn after process restart must inherit persisted continuation cursor');

        // Retrying original Turn A after restart STILL uses A's original dispatch fingerprint (no idempotency-key-conflict)!
        const chunksA2 = await drain(bridge2.stream(reqA));
        assert.equal(starts.length, 4);
        assert.equal(textOf(chunksA2), 'ok:turn-A');
      } finally { reopened.close(); }
    } finally { env.cleanup(); }
  });

  it('P2: daemon-confirmed cancel with control-receipt-persist-failed finishes aborted + receipt warning instead of ABORT_UNCONFIRMED (#4816889641)', async () => {
    const env = makeTempStore();
    try {
      const daemon = {
        onEvent() {},
        async startAgent(p) { return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id) {
          return { run_id, state: RunState.running, last_seq: 1, events: [{ run_id, seq: 1, kind: 'assistant_delta', data: { delta: 'busy' } }] };
        },
        async cancelAgent(run_id) { return { run_id, state: RunState.interrupted }; },
      };
      const { coordinator, bridge } = makeBridge(env.store, env.principal, daemon);
      env.store.db.exec(`
        CREATE TRIGGER block_ctrl_comp_v19 BEFORE INSERT ON deployment
        WHEN NEW.key LIKE 'agent_control_op:%' AND NEW.value LIKE '%"status":"completed"%'
        BEGIN SELECT RAISE(ABORT, 'simulated control receipt write failure'); END;
      `);

      const ac = new AbortController();
      const iter = bridge.stream({ provider: 'studio:codex', model: 'm-1', sessionId: 'sess-ctrl-rec', messages: [{ id: 'm-cr', role: 'user', content: 'stop me' }], signal: ac.signal });
      await iter.next(); // block-start
      await iter.next(); // text-delta
      const finP = iter.next();
      await new Promise(r => setImmediate(r));
      ac.abort();
      const fin = (await finP).value;
      assert.equal(fin.type, 'finish');
      assert.equal(fin.reason.kind, 'aborted', 'daemon-confirmed interrupt must finish aborted, NOT ABORT_UNCONFIRMED');
      assert.equal(fin.replayState?.response?.daemon_confirmed, true);
      assert.equal(fin.replayState?.response?.receipt_persisted, false);
      assert.equal(fin.replayState?.response?.receipt_persist_error?.code, 'control-receipt-persist-failed');
      assert.equal(coordinator.get(env.principal, fin.replayState.response.run_id).state, RunState.interrupted);
      assert.equal((await iter.next()).done, true);
    } finally { env.cleanup(); }
  });

  it('P2: conclusive execution evidence repairs uncertain dispatch op to completed while preserving unconfirmed startup guard (#4816889643)', async () => {
    const env = makeTempStore();
    try {
      // A. start accepted by daemon, ACK lost -> retry sees running + body + failed -> 3rd retry (even after restart!) replays failed, NOT dispatch-result-unknown!
      let startsA = 0, attachPhase = 0;
      const listenersA = new Set();
      const daemonA = {
        onEvent(fn) { listenersA.add(fn); },
        async startAgent(p) { startsA += 1; throw new StudioError('daemon-disconnected', 'start ACK lost'); },
        async attachAgent(run_id) {
          attachPhase += 1;
          if (attachPhase === 1) {
            queueMicrotask(() => {
              for (const fn of listenersA) {
                fn({ run_id, seq: 1, kind: 'assistant_delta', data: { delta: 'ran-then-failed' } });
                fn({ run_id, seq: 2, kind: 'exited', data: { exit_code: 1, error: 'boom', state: RunState.failed } });
              }
            });
            return { run_id, state: RunState.running, last_seq: 0, events: [] };
          }
          return {
            run_id, state: RunState.failed, exit_code: 1, error: 'boom', last_seq: 2,
            events: [
              { run_id, seq: 1, kind: 'assistant_delta', data: { delta: 'ran-then-failed' } },
              { run_id, seq: 2, kind: 'exited', data: { exit_code: 1, error: 'boom', state: RunState.failed } },
            ],
          };
        },
      };
      const reqA = { provider: 'studio:codex', model: 'm-1', sessionId: 'sess-unc-rep', messages: [{ id: 'm-unc-1', role: 'user', content: 'run fail' }] };
      const { bridge: b1 } = makeBridge(env.store, env.principal, daemonA);
      await assert.rejects(() => drain(b1.stream(reqA)), err => err?.code === 'dispatch-result-unknown');
      assert.equal(startsA, 1);

      const chunks2 = await drain(b1.stream(reqA));
      assert.equal(startsA, 1);
      assert.equal(textOf(chunks2), 'ran-then-failed');
      assert.equal(chunks2.at(-1)?.reason.failure.code, 'PROVIDER_ERROR');

      // 3rd attempt (even after reopening SQLite!) MUST NOT regress back to dispatch-result-unknown!
      env.store.close();
      const reopened = new Store(env.stateDir);
      try {
        const { bridge: b2 } = makeBridge(reopened, env.principal, daemonA);
        const chunks3 = await drain(b2.stream(reqA));
        assert.equal(startsA, 1);
        assert.equal(chunks3.at(-1)?.reason.failure.code, 'PROVIDER_ERROR');

        // B. Contrast: unconfirmed startup rejection (ACK lost, daemon only has failed + exited(failed), zero execution evidence) STILL throws dispatch-result-unknown!
        let startsB = 0;
        const daemonB = {
          onEvent() {},
          async startAgent() { startsB += 1; throw new StudioError('daemon-disconnected', 'start ACK lost on startup fail'); },
          async attachAgent(run_id) {
            return { run_id, state: RunState.failed, exit_code: 1, error: 'startup reject', last_seq: 1, events: [{ run_id, seq: 1, kind: 'exited', data: { exit_code: 1, state: RunState.failed } }] };
          },
        };
        const reqB = { provider: 'studio:codex', model: 'm-1', sessionId: 'sess-unc-guard', messages: [{ id: 'm-unc-2', role: 'user', content: 'reject startup' }] };
        const { bridge: b3 } = makeBridge(reopened, env.principal, daemonB);
        await assert.rejects(() => drain(b3.stream(reqB)), err => err?.code === 'dispatch-result-unknown');
        const { bridge: b4 } = makeBridge(reopened, env.principal, daemonB);
        await assert.rejects(() => drain(b4.stream(reqB)), err => err?.code === 'dispatch-result-unknown');
        assert.equal(startsB, 1);
      } finally { reopened.close(); }
    } finally { env.cleanup(); }
  });

  it('P2: buffers post-gap live seq=3 until tail replay fills seq=2 so consumer sees strict 1 -> 2 -> 3 -> stop order (#4816889645)', async () => {
    const env = makeTempStore();
    try {
      const listeners = new Set();
      let capturedRunId = '';
      const daemon = {
        onEvent(fn) { listeners.add(fn); },
        async startAgent(p) { capturedRunId = p.run_id; return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id, last_seq) {
          if (last_seq === 0) {
            return { run_id, state: RunState.running, last_seq: 1, truncated: false, events: [{ run_id, seq: 1, kind: 'assistant_delta', data: { delta: '1-' } }] };
          }
          return {
            run_id, state: RunState.completed, exit_code: 0, last_seq: 4, truncated: false,
            events: [
              { run_id, seq: 2, kind: 'assistant_delta', data: { delta: '2-' } },
              { run_id, seq: 3, kind: 'assistant_delta', data: { delta: '3' } },
              { run_id, seq: 4, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
            ],
          };
        },
      };
      const { bridge } = makeBridge(env.store, env.principal, daemon);
      const iter = bridge.stream({ provider: 'studio:codex', model: 'm-1', sessionId: 'sess-order', messages: [{ id: 'm-ord', role: 'user', content: 'ordered' }] });
      await iter.next(); // block-start
      const first = await iter.next();
      assert.equal(first.value.text, '1-');

      // Live delivers seq=3 and seq=4 (exited) while seq=2 is missing -> tail replay fills seq=2 -> consumer MUST see 2- BEFORE 3!
      const restP = drain(iter);
      await new Promise(r => setImmediate(r));
      for (const fn of listeners) {
        fn({ run_id: capturedRunId, seq: 3, kind: 'assistant_delta', data: { delta: '3' } });
        fn({ run_id: capturedRunId, seq: 4, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
      }
      const rest = await restP;
      assert.deepEqual(rest.filter(c => c.type === 'text-delta').map(c => c.text), ['2-', '3'], 'post-gap seq=3 must wait for seq=2 so consumer receives 1-, 2-, 3 in strict order');
      assert.equal(rest.at(-1)?.reason.kind, 'stop');
    } finally { env.cleanup(); }
  });

  it('P2: backupState, verifyBackup & restoreState reject invalid profile field types and mismatched profile digests (#4816889648, #4816889649)', async () => {
    const env = makeTempStore();
    try {
      const profiles = new ProfileService({ store: env.store, credentials: () => undefined });
      const created = profiles.create(env.principal, { name: 'prod', content: { backends: {}, skills: ['expected'] } });
      assert.equal((await profiles.check(env.principal, created.profile_id)).ready, true);
      const goodSnap = join(env.dir, 'good-backup');
      backupState({ state: env.stateDir, out: goodSnap });
      assert.equal(verifyBackup(goodSnap).rows.environment_profiles, 1);
      env.store.close();

      // 1. Valid JSON object with invalid field type (egress_rules: {} instead of array) -> rejected before touching healthy state!
      const badTypeState = join(env.dir, 'bad-type-state');
      const badTypeStore = new Store(badTypeState);
      const badJson = JSON.stringify({ backends: {}, egress_rules: {} });
      badTypeStore.db.prepare(
        `INSERT INTO environment_profiles(profile_id,principal_id,name,content_json,digest,state,created_at,updated_at)
         VALUES('p-badtype',?,'badtype',?,?,'ready','t','t')`,
      ).run(badTypeStore.principal, badJson, createHash('sha256').update(badJson).digest('hex'));
      badTypeStore.close();

      assert.throws(() => backupState({ state: badTypeState, out: join(env.dir, 'bad-type-out') }), err => err instanceof StateError && err.code === 'backup-corrupt');
      const forgedType = join(env.dir, 'forged-type');
      mkdirSync(forgedType, { recursive: true, mode: 0o700 });
      const forgedTypeDb = join(forgedType, 'bindings.sqlite');
      writeFileSync(forgedTypeDb, readFileSync(join(badTypeState, 'bindings.sqlite')));
      writeFileSync(join(forgedType, 'manifest.json'), JSON.stringify({
        format: 1, created_at: '2026-12-06T00:00:00.000Z', plugin_version: '0.5.0',
        schema_version: CURRENT_SCHEMA_VERSION, database: 'bindings.sqlite', sha256: sha256File(forgedTypeDb), rows: { environment_profiles: 1 },
      }));
      assert.throws(() => verifyBackup(forgedType), err => err instanceof StateError && err.code === 'backup-corrupt');
      assert.throws(() => restoreState({ from: forgedType, state: env.stateDir }), err => err instanceof StateError && err.code === 'backup-corrupt');

      // 2. Valid profile content mutated (skills:['stale']) while keeping original digest of skills:['expected'] -> rejected!
      const forgedDigest = join(env.dir, 'forged-digest');
      mkdirSync(forgedDigest, { recursive: true, mode: 0o700 });
      const forgedDigestDb = join(forgedDigest, 'bindings.sqlite');
      writeFileSync(forgedDigestDb, readFileSync(join(goodSnap, 'bindings.sqlite')));
      const tamperDb = new DatabaseSync(forgedDigestDb);
      tamperDb.prepare('UPDATE environment_profiles SET content_json=? WHERE profile_id=?')
        .run(JSON.stringify({ backends: {}, skills: ['stale'] }), created.profile_id);
      tamperDb.close();
      const mf = JSON.parse(readFileSync(join(goodSnap, 'manifest.json'), 'utf8'));
      mf.sha256 = sha256File(forgedDigestDb);
      writeFileSync(join(forgedDigest, 'manifest.json'), JSON.stringify(mf));

      assert.throws(() => verifyBackup(forgedDigest), err => err instanceof StateError && err.code === 'backup-corrupt' && /digest/.test(err.message));
      assert.throws(() => restoreState({ from: forgedDigest, state: env.stateDir }), err => err instanceof StateError && err.code === 'backup-corrupt');
      assert.equal(readdirSync(env.stateDir).some(n => n.startsWith('previous-')), false, 'healthy active state must stay untouched');

      // Healthy active state still works with ProfileService.check & update!
      const checkStore = new Store(env.stateDir);
      try {
        const ps = new ProfileService({ store: checkStore, credentials: () => undefined });
        assert.equal((await ps.check(checkStore.principal, created.profile_id)).ready, true);
        assert.deepEqual(ps.get(checkStore.principal, created.profile_id).content.skills, ['expected']);
      } finally { checkStore.close(); }
    } finally { env.cleanup(); }
  });
});
