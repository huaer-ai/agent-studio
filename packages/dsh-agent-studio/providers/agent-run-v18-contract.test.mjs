// Contract tests for PR #3 review #6210587746 (7 P2 findings):
// - #4816712189: deterministic pre-dispatch op_id coalesces concurrent stream(), survives SQLite reopen & dispatch-result-unknown
// - #4816712204: per-turn pendingTurns map preserves A across A -> B -> retry A (2 starts total, never 3)
// - #4816712208: stable userMessage.id ignores preceding system message edits while detecting dispatch parameter conflicts
// - #4816712212: ABORT_UNCONFIRMED (attached & mid-dispatch early returns) preserves recovery state instead of clearing as terminal
// - #4816712219: truncated attach / tail replay with unfillable seq gap yields REPLAY_INCOMPLETE + last_seq (never normal stop)
// - #4816712221: mixed text + image/attachment user message rejects unsupported-input before dispatch
// - #4816712224: backupState / verifyBackup / restoreState validate schema-14 & migrated environment_profiles.content_json
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CURRENT_SCHEMA_VERSION, Store, StudioError } from '../store.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DshLlmBridgeAdapter } from '../cli/dsh-llm-bridge.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { StateError, backupState, restoreState, verifyBackup } from '../cli/state.mjs';

const sha256File = p => createHash('sha256').update(readFileSync(p)).digest('hex');
const textOf = chunks => chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('');
const completedReply = (run_id, delta) => ({
  run_id, state: RunState.completed, exit_code: 0, last_seq: 2,
  events: [
    { run_id, seq: 1, kind: 'assistant_delta', data: { delta } },
    { run_id, seq: 2, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
  ],
});

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v18-'));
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

function makeBridge(store, principal, daemon, resolveSessionEnv = async () => ({ environment_id: 'ws-1' })) {
  const coordinator = new AgentRunCoordinator({ store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
  return new DshLlmBridgeAdapter({ coordinator, principal, resolveSessionEnv });
}

async function drain(iter) {
  const chunks = [];
  for await (const c of iter) chunks.push(c);
  return chunks;
}

describe('Bridge durability, replay completeness, multimodal guard & schema-14 backup v18 regressions (#6210587746)', () => {
  it('P2: deterministic pre-dispatch op_id prevents duplicate starts across concurrent stream(), SQLite reopen & dispatch-result-unknown (#4816712189)', async () => {
    const env = makeTempStore();
    try {
      // A. Concurrent stream() with same sessionId & userMessage.id -> 1 startAgent, same run_id, both stop!
      let startCalls = 0, releaseStart;
      const startedRunIds = [], startGate = new Promise(r => { releaseStart = r; });
      const daemonA = {
        onEvent() {},
        async startAgent(p) { startCalls += 1; startedRunIds.push(p.run_id); await startGate; return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id) { return completedReply(run_id, 'once-concurrent'); },
      };
      const bridgeA = makeBridge(env.store, env.principal, daemonA, async () => { await Promise.resolve(); return { environment_id: 'ws-1' }; });
      const concReq = { provider: 'studio:codex', model: 'm-1', sessionId: 'sess-conc', messages: [{ id: 'msg-conc-1', role: 'user', content: 'run once' }] };
      const p1 = drain(bridgeA.stream(concReq)), p2 = drain(bridgeA.stream(concReq));
      await new Promise(r => setTimeout(r, 10));
      releaseStart();
      const [c1, c2] = await Promise.all([p1, p2]);
      assert.equal(startCalls, 1, 'concurrent stream() for same session+msgId must call startAgent once');
      assert.equal(c1.at(-1)?.reason.kind, 'stop');
      assert.equal(c2.at(-1)?.reason.kind, 'stop');
      assert.equal(c1.at(-1)?.replayState?.response?.run_id, startedRunIds[0]);
      assert.equal(c2.at(-1)?.replayState?.response?.run_id, startedRunIds[0]);

      // B. Started + attach drop -> reopen SQLite + new coordinator/bridge -> retry reuses run_id (0 extra startAgent)!
      let bStarts = 0, bAttachDrops = 2;
      const daemonB = {
        onEvent() {},
        async startAgent(p) { bStarts += 1; return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id) {
          if (bAttachDrops > 0) { bAttachDrops -= 1; throw new StudioError('daemon-disconnected', 'attach lost'); }
          return completedReply(run_id, 'restart-ok');
        },
      };
      const reqB = { provider: 'studio:codex', model: 'm-1', sessionId: 'sess-reopen', messages: [{ id: 'msg-reopen-1', role: 'user', content: 'persist me' }] };
      await assert.rejects(() => drain(makeBridge(env.store, env.principal, daemonB).stream(reqB)), err => err?.code === 'daemon-disconnected');
      assert.equal(bStarts, 1);

      env.store.close();
      const reopened = new Store(env.stateDir);
      try {
        const chunksB2 = await drain(makeBridge(reopened, env.principal, daemonB).stream(reqB));
        assert.equal(bStarts, 1, 'reopening SQLite + new coordinator/bridge must attach original run without second startAgent');
        assert.equal(textOf(chunksB2), 'restart-ok');
        assert.equal(chunksB2.at(-1)?.reason.kind, 'stop');

        // C. start delivered to daemon but ACK lost (dispatch-result-unknown) -> retry (even on new coordinator/bridge) attaches original run!
        let cStarts = 0;
        const cStarted = new Set();
        const daemonC = {
          onEvent() {},
          async startAgent(p) { cStarts += 1; cStarted.add(p.run_id); throw new StudioError('daemon-disconnected', 'ACK lost after remote start'); },
          async attachAgent(run_id) {
            if (!cStarted.has(run_id)) throw new StudioError('daemon-rpc-error', 'run-not-found');
            return completedReply(run_id, 'ack-lost-recovered');
          },
        };
        const reqC = { provider: 'studio:codex', model: 'm-1', sessionId: 'sess-ack', messages: [{ id: 'msg-ack-1', role: 'user', content: 'ack lost' }] };
        await assert.rejects(() => drain(makeBridge(reopened, env.principal, daemonC).stream(reqC)), err => err?.code === 'dispatch-result-unknown');
        assert.equal(cStarts, 1);

        const chunksC2 = await drain(makeBridge(reopened, env.principal, daemonC).stream(reqC));
        assert.equal(cStarts, 1, 'retry after dispatch-result-unknown must probe/attach original run without starting a second run');
        assert.equal(textOf(chunksC2), 'ack-lost-recovered');
        assert.equal(chunksC2.at(-1)?.reason.kind, 'stop');
      } finally { reopened.close(); }
    } finally { env.cleanup(); }
  });

  it('P2: A -> B -> retry A on same session/backend preserves A recovery record & native_session_id (2 starts total, never 3) (#4816712204)', async () => {
    const env = makeTempStore();
    try {
      let startCalls = 0, aAttachDrops = 2;
      const runInfo = new Map();
      const daemon = {
        onEvent() {},
        async startAgent(p) {
          startCalls += 1;
          runInfo.set(p.run_id, { prompt: p.prompt, native: p.prompt === 'task B' ? 'native-from-B' : '' });
          return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 };
        },
        async attachAgent(run_id) {
          const info = runInfo.get(run_id);
          if (info.prompt === 'task A' && aAttachDrops > 0) { aAttachDrops -= 1; throw new StudioError('daemon-disconnected', 'A attach drop'); }
          const events = [];
          let seq = 0;
          if (info.native) events.push({ run_id, seq: ++seq, kind: 'native_session', data: { session_id: info.native } });
          events.push({ run_id, seq: ++seq, kind: 'assistant_delta', data: { delta: `done:${info.prompt}` } });
          events.push({ run_id, seq: ++seq, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
          return { run_id, state: RunState.completed, exit_code: 0, native_session_id: info.native || undefined, last_seq: seq, events };
        },
      };
      const bridge = makeBridge(env.store, env.principal, daemon);
      const reqA = { provider: 'studio:codex', model: 'm-1', sessionId: 'sess-ab', messages: [{ id: 'msg-A', role: 'user', content: 'task A' }] };
      const reqB = { provider: 'studio:codex', model: 'm-1', sessionId: 'sess-ab', messages: [{ id: 'msg-B', role: 'user', content: 'task B' }] };

      await assert.rejects(() => drain(bridge.stream(reqA)), err => err?.code === 'daemon-disconnected');
      assert.equal(startCalls, 1);
      const chunksB = await drain(bridge.stream(reqB));
      assert.equal(startCalls, 2);
      assert.equal(textOf(chunksB), 'done:task B');
      assert.equal(bridge.nativeSessions.get('sess-ab:codex'), 'native-from-B');

      const chunksA = await drain(bridge.stream(reqA));
      assert.equal(startCalls, 2, 'A -> B -> retry A must produce exactly 2 startAgent runs, never 3');
      assert.equal(textOf(chunksA), 'done:task A');
      assert.equal(chunksA.at(-1)?.reason.kind, 'stop');
    } finally { env.cleanup(); }
  });

  it('P2: stable userMessage.id survives preceding system message updates and rejects conflicting params with idempotency-key-conflict (#4816712208)', async () => {
    const env = makeTempStore();
    try {
      let startCalls = 0, attachDrops = 2;
      const daemon = {
        onEvent() {},
        async startAgent(p) { startCalls += 1; return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id) {
          if (attachDrops > 0) { attachDrops -= 1; throw new StudioError('daemon-disconnected', 'drop 1'); }
          return completedReply(run_id, 'same-turn-ok');
        },
      };
      const bridge = makeBridge(env.store, env.principal, daemon);

      await assert.rejects(() => drain(bridge.stream({
        provider: 'studio:codex', model: 'm-1', sessionId: 'sess-sys',
        messages: [{ role: 'system', content: 'system prompt v1' }, { id: 'u-stable', role: 'user', content: 'build feature' }],
      })), err => err?.code === 'daemon-disconnected');
      assert.equal(startCalls, 1);

      await assert.rejects(() => drain(bridge.stream({
        provider: 'studio:codex', model: 'm-1', sessionId: 'sess-sys',
        messages: [{ role: 'system', content: 'system prompt v2' }, { id: 'u-stable', role: 'user', content: 'DIFFERENT PROMPT' }],
      })), err => err?.code === 'idempotency-key-conflict');
      assert.equal(startCalls, 1);

      const chunks = await drain(bridge.stream({
        provider: 'studio:codex', model: 'm-1', sessionId: 'sess-sys',
        messages: [
          { role: 'system', content: 'system prompt v2' },
          { role: 'system', content: 'extra context' },
          { id: 'u-stable', role: 'user', content: 'build feature' },
        ],
      }));
      assert.equal(startCalls, 1, 'updating preceding system messages must keep same turn identity & op_id');
      assert.equal(textOf(chunks), 'same-turn-ok');
      assert.equal(chunks.at(-1)?.reason.kind, 'stop');
    } finally { env.cleanup(); }
  });

  it('P2: ABORT_UNCONFIRMED on attached, post-dispatch & dispatch-result-unknown aborts preserves recovery entry (1 start total) (#4816712212)', async () => {
    const env = makeTempStore();
    try {
      // A. Attached ID-less run whose cancel reply drops -> ABORT_UNCONFIRMED -> retry reattaches run 1!
      let startsA = 0, cancelDropped = false;
      const daemonA = {
        onEvent() {},
        async startAgent(p) { startsA += 1; return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id) {
          if (!cancelDropped) return { run_id, state: RunState.running, last_seq: 1, events: [{ run_id, seq: 1, kind: 'assistant_delta', data: { delta: 'working...' } }] };
          return completedReply(run_id, 'working...');
        },
        async cancelAgent() { cancelDropped = true; throw new StudioError('daemon-disconnected', 'cancel reply lost'); },
      };
      const bridgeA = makeBridge(env.store, env.principal, daemonA);
      const ac1 = new AbortController();
      const baseReq = { provider: 'studio:codex', model: 'm-1', sessionId: 'sess-unconf-att', messages: [{ role: 'user', content: 'long job' }] };
      const iter1 = bridgeA.stream({ ...baseReq, signal: ac1.signal });
      await iter1.next(); // block-start
      await iter1.next(); // text-delta
      const fin1P = iter1.next();
      await new Promise(r => setImmediate(r));
      ac1.abort();
      const fin1 = await fin1P;
      assert.equal(fin1.value.reason.failure.code, 'ABORT_UNCONFIRMED');
      assert.equal((await iter1.next()).done, true);
      const retryChunksA = await drain(bridgeA.stream(baseReq));
      assert.equal(startsA, 1, 'retry after ABORT_UNCONFIRMED on attached run must reattach run 1 instead of spawning run 2');
      assert.equal(retryChunksA.at(-1)?.reason.kind, 'stop');

      // B. Mid-dispatch abort (both resolved-start & dispatch-result-unknown) where cancel drops -> retry reuses run 1!
      for (const mode of ['resolved', 'unknown']) {
        let starts = 0, releaseStart;
        const gate = new Promise(r => { releaseStart = r; });
        const daemon = {
          onEvent() {},
          async startAgent(p) {
            starts += 1;
            await gate;
            if (mode === 'unknown') throw new StudioError('daemon-disconnected', 'start ACK lost');
            return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 };
          },
          async attachAgent(run_id) { return completedReply(run_id, `recovered-${mode}`); },
          async cancelAgent() { throw new StudioError('daemon-disconnected', 'mid-dispatch cancel reply lost'); },
        };
        const bridge = makeBridge(env.store, env.principal, daemon);
        const ac = new AbortController();
        const req = { provider: 'studio:codex', model: 'm-1', sessionId: `sess-unconf-${mode}`, messages: [{ role: 'user', content: `slow-${mode}` }] };
        const p = drain(bridge.stream({ ...req, signal: ac.signal }));
        await new Promise(r => setTimeout(r, 10));
        ac.abort();
        releaseStart();
        const midChunks = await p;
        assert.equal(midChunks.at(-1)?.reason.failure.code, 'ABORT_UNCONFIRMED');
        assert.equal(starts, 1);

        const retryChunks = await drain(bridge.stream(req));
        assert.equal(starts, 1, `retry after ${mode} mid-dispatch ABORT_UNCONFIRMED must reuse run 1`);
        assert.equal(textOf(retryChunks), `recovered-${mode}`);
        assert.equal(retryChunks.at(-1)?.reason.kind, 'stop');
      }
    } finally { env.cleanup(); }
  });

  it('P2: truncated tail replay with evicted seqs 2-3 emits REPLAY_INCOMPLETE + last_seq=1 (never stop), while filled live gap emits stop (#4816712219)', async () => {
    const env = makeTempStore();
    try {
      // A. Evicted seqs 2..3 on tail attach -> REPLAY_INCOMPLETE at last_seq=1 (also covers empty truncated tail)!
      for (const [sid, tailEvents, wantTailText] of [
        ['sess-trunc-gap', [
          { seq: 4, kind: 'assistant_delta', data: { delta: 'part-4' } },
          { seq: 5, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
        ], 'part-4'],
        ['sess-trunc-empty', [], ''],
      ]) {
        const daemon = {
          onEvent() {},
          async startAgent(p) { return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
          async attachAgent(run_id, last_seq) {
            if (last_seq === 0) {
              return { run_id, state: RunState.running, last_seq: 1, truncated: false, events: [{ run_id, seq: 1, kind: 'assistant_delta', data: { delta: 'part-1-' } }] };
            }
            return { run_id, state: RunState.completed, exit_code: 0, last_seq: 5, truncated: true, events: tailEvents.map(e => ({ run_id, ...e })) };
          },
          async cancelAgent(run_id) { return { run_id, state: RunState.completed, interrupted: false }; },
        };
        const bridge = makeBridge(env.store, env.principal, daemon);
        const ac = new AbortController();
        const iter = bridge.stream({ provider: 'studio:codex', model: 'm-1', sessionId: sid, messages: [{ id: `t-${sid}`, role: 'user', content: 'hi' }], signal: ac.signal });
        await iter.next(); // block-start
        assert.equal((await iter.next()).value.text, 'part-1-');
        const restP = drain(iter);
        await new Promise(r => setImmediate(r));
        ac.abort();
        const rest = await restP;
        assert.equal(textOf(rest), wantTailText);
        const fin = rest.at(-1);
        assert.equal(fin?.reason.kind, 'error', `${sid}: truncated replay with missing seqs must NEVER report normal stop`);
        assert.equal(fin?.reason.failure.code, 'REPLAY_INCOMPLETE');
        assert.equal(fin?.reason.failure.last_seq, 1);
        assert.equal(fin?.replayState?.response?.incomplete, true);
      }

      // B. When live events already delivered seq 2..3 before truncated tail returns [4, 5], merged stream is contiguous -> stop!
      const liveListeners = new Set();
      let capturedRunId = '';
      const daemonFilled = {
        onEvent(fn) { liveListeners.add(fn); },
        async startAgent(p) { capturedRunId = p.run_id; return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id, last_seq) {
          if (last_seq === 0) return { run_id, state: RunState.running, last_seq: 1, truncated: false, events: [{ run_id, seq: 1, kind: 'assistant_delta', data: { delta: '1-' } }] };
          return {
            run_id, state: RunState.completed, exit_code: 0, last_seq: 5, truncated: true,
            events: [
              { run_id, seq: 4, kind: 'assistant_delta', data: { delta: '4' } },
              { run_id, seq: 5, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
            ],
          };
        },
        async cancelAgent(run_id) { return { run_id, state: RunState.completed, interrupted: false }; },
      };
      const bridgeFilled = makeBridge(env.store, env.principal, daemonFilled);
      const ac2 = new AbortController();
      const iter2 = bridgeFilled.stream({ provider: 'studio:codex', model: 'm-1', sessionId: 'sess-trunc-ok', messages: [{ id: 't-ok', role: 'user', content: 'hi' }], signal: ac2.signal });
      await iter2.next();
      await iter2.next();
      for (const fn of liveListeners) {
        fn({ run_id: capturedRunId, seq: 2, kind: 'assistant_delta', data: { delta: '2-' } });
        fn({ run_id: capturedRunId, seq: 3, kind: 'assistant_delta', data: { delta: '3-' } });
      }
      const rest2P = drain(iter2);
      await new Promise(r => setImmediate(r));
      ac2.abort();
      const rest2 = await rest2P;
      assert.equal(textOf(rest2), '2-3-4');
      assert.equal(rest2.at(-1)?.reason.kind, 'stop', 'when live events fill evicted 2-3, merged stream is complete -> stop');
    } finally { env.cleanup(); }
  });

  it('P2: mixed text + image or attachment user input rejects unsupported-input before starting any run (#4816712221)', async () => {
    let dispatchCalls = 0;
    const adapter = new DshLlmBridgeAdapter({
      principal: 'owner',
      coordinator: {
        async dispatchAgentRun() { dispatchCalls += 1; return { run_id: 'run-mixed', state: RunState.running }; },
        async controlAgentRun() { return { run: { run_id: 'run-mixed', state: RunState.completed, exit_code: 0 }, events: [{ seq: 1, kind: 'exited', data: { exit_code: 0, state: RunState.completed } }] }; },
        subscribe() { return () => {}; },
        get() { return { run_id: 'run-mixed', state: RunState.completed }; },
      },
      resolveSessionEnv: async () => ({ environment_id: 'ws-1' }),
    });

    await assert.rejects(() => drain(adapter.stream({
      provider: 'studio:codex', model: 'm-1', sessionId: 's-mixed-1',
      messages: [{ id: 'm-mix-1', role: 'user', content: [{ type: 'text', text: '描述下面这张图' }, { type: 'image', url: 'data:image/png;base64,AA==' }] }],
    })), err => err?.code === 'unsupported-input');
    await assert.rejects(() => drain(adapter.stream({
      provider: 'studio:codex', model: 'm-1', sessionId: 's-mixed-2',
      messages: [{ id: 'm-mix-2', role: 'user', content: '描述附件', attachments: [{ name: 'pic.png', mimeType: 'image/png' }] }],
    })), err => err?.code === 'unsupported-input');
    assert.equal(dispatchCalls, 0, 'mixed multimodal inputs must never silently drop attachments and start a remote run');

    const okChunks = await drain(adapter.stream({
      provider: 'studio:codex', model: 'm-1', sessionId: 's-text-blocks',
      messages: [{ id: 'm-txt', role: 'user', content: [{ type: 'text', text: 'line 1' }, { type: 'text', text: 'line 2' }] }],
    }));
    assert.equal(dispatchCalls, 1);
    assert.equal(okChunks.at(-1)?.reason.kind, 'stop');
  });

  it('P2: backupState, verifyBackup & restoreState reject schema-14 snapshots with truncated environment_profiles.content_json before moving healthy state (#4816712224)', () => {
    const env = makeTempStore();
    try {
      const healthyProfiles = new ProfileService({ store: env.store, credentials: () => undefined });
      healthyProfiles.create(env.principal, { name: 'team-prod', content: { backends: {} } });
      assert.equal(healthyProfiles.list(env.principal).length, 1);
      env.store.close();

      const badState = join(env.dir, 'bad-s14');
      const badStore = new Store(badState);
      badStore.db.prepare(
        `INSERT INTO environment_profiles(profile_id,principal_id,name,content_json,digest,state,created_at,updated_at)
         VALUES('prof-bad',?,'broken','{"backends":{','deadbeef','ready','t','t')`,
      ).run(badStore.principal);
      badStore.close();

      assert.throws(
        () => backupState({ state: badState, out: join(env.dir, 'bad-s14-backup') }),
        err => err instanceof StateError && err.code === 'backup-corrupt' && /content_json/.test(err.message),
      );

      const forged = join(env.dir, 'forged-s14');
      mkdirSync(forged, { recursive: true, mode: 0o700 });
      const forgedDb = join(forged, 'bindings.sqlite');
      writeFileSync(forgedDb, readFileSync(join(badState, 'bindings.sqlite')));
      writeFileSync(join(forged, 'manifest.json'), JSON.stringify({
        format: 1, created_at: '2026-12-06T00:00:00.000Z', plugin_version: '0.5.0',
        schema_version: CURRENT_SCHEMA_VERSION, database: 'bindings.sqlite', sha256: sha256File(forgedDb), rows: { environment_profiles: 1 },
      }));
      assert.throws(() => verifyBackup(forged), err => err instanceof StateError && err.code === 'backup-corrupt');
      assert.throws(() => restoreState({ from: forged, state: env.stateDir }), err => err instanceof StateError && err.code === 'backup-corrupt');
      assert.equal(readdirSync(env.stateDir).some(n => n.startsWith('previous-')), false, 'healthy active state must stay untouched');

      const checkStore = new Store(env.stateDir);
      try {
        const list = new ProfileService({ store: checkStore, credentials: () => undefined }).list(checkStore.principal);
        assert.equal(list.length, 1);
        assert.equal(list[0].name, 'team-prod');
      } finally { checkStore.close(); }
    } finally { env.cleanup(); }
  });
});
