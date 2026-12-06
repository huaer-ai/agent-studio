// Contract tests for PR #3 review #6210956480 (1 P1 + 7 P2 findings):
// - #4817004601 [P1]: unmodified origin/main ProfileService DB (plugin source without derived host/repo) passes backup/verify/restore while tampering fails
// - #4817004606 [P2]: switching workspace ws-1 -> ws-2 on same session/backend never leaks native-ws-1 (in-process or across restart)
// - #4817004610 [P2]: locally rejected backend switch (e.g. unsupported-input on claude-code) never clears codex's persisted native cursor
// - #4817004615 [P2]: tail replay recovering 2+ consecutive missing seqs [2,3,4,5] consumes entire batch before gap check -> strict 1,2,3,4,stop
// - #4817004617 [P2]: initial running/truncated attach streams surviving suffix [2,3] & live [4] in real time, then finishes REPLAY_INCOMPLETE at seq 0
// - #4817004619 [P2]: empty Go s.starting reservation {state:'running',last_seq:0,events:[]} does NOT confirm uncertain dispatch op as completed
// - #4817004621 [P2]: execution evidence pushed before start ACK drops is retained so catch writes completed and immediate retries see failed run
// - #4817004622 [P2]: cold-start #resolvePriorDispatch re-reads receipt after probe so first retry returns real failed state (never stale uncertain)
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AgentBackend, Store, StudioError } from '../store.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DshLlmBridgeAdapter } from '../cli/dsh-llm-bridge.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { canonical, digestOf } from '../profiles/schema.mjs';
import { StateError, backupState, restoreState, verifyBackup } from '../cli/state.mjs';

const sha256File = p => createHash('sha256').update(readFileSync(p)).digest('hex');
const textOf = chunks => chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('');

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v20-'));
  const stateDir = join(dir, 'state');
  const store = new Store(stateDir);
  const principal = store.principal;
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,tools_json,created_at,updated_at)
     VALUES('host-1',?,'alpha','ssh','alpha','[]','ready',1,'{}','t','t')`,
  ).run(principal);
  for (const wsId of ['ws-1', 'ws-2']) {
    const anchor = join(stateDir, 'anchors', wsId);
    mkdirSync(anchor, { recursive: true, mode: 0o700 });
    store.db.prepare(
      `INSERT INTO workspaces(workspace_id,principal_id,name,host_id,remote_root,anchor_path,state,created_at,updated_at)
       VALUES(?,?,?,'host-1',?,?,'ready','t','t')`,
    ).run(wsId, principal, wsId, `/srv/${wsId}`, anchor);
  }
  return {
    dir, stateDir, store, principal,
    cleanup() { try { store.close(); } catch (err) { void err; } rmSync(dir, { recursive: true, force: true }); },
  };
}

function makeBridge(store, principal, daemon, resolveSessionEnv = async () => ({ environment_id: 'ws-1' })) {
  const coordinator = new AgentRunCoordinator({ store, resolveEnv: async (_p, envId) => ({ daemon, workdir: `/srv/${envId}` }) });
  return { coordinator, bridge: new DshLlmBridgeAdapter({ coordinator, principal, resolveSessionEnv }) };
}

async function drain(iter) {
  const chunks = [];
  for await (const c of iter) chunks.push(c);
  return chunks;
}

describe('Origin/main backup compat, env/backend cursor isolation, batch replay & uncertain receipt v20 (#6210956480)', () => {
  it('P1: unmodified origin/main ProfileService DB (plugin source without derived host/repo) succeeds backup/verify/restore while tampering still fails (#4817004601)', async () => {
    const env = makeTempStore();
    try {
      // Exact canonical JSON & digest written by origin/main ProfileService.create for {plugins:[{name:'demo',source_kind:'github',source:'https://github.com/acme/demo'}]}.
      const originMainStored = canonical({
        backends: {},
        plugins: [{ name: 'demo', source_kind: 'github', source: 'https://github.com/acme/demo' }],
      });
      const originMainJson = JSON.stringify(originMainStored);
      const originMainDigest = digestOf(originMainStored);
      env.store.db.prepare(
        `INSERT INTO environment_profiles(profile_id,principal_id,name,content_json,digest,state,created_at,updated_at)
         VALUES('p-main-1',?,'legacy-main',?,?,'ready','t','t')`,
      ).run(env.principal, originMainJson, originMainDigest);
      env.store.close();

      // Unmodified origin/main DB MUST pass backupState, verifyBackup & restoreState cleanly!
      const snap = join(env.dir, 'origin-main-backup');
      const mf = backupState({ state: env.stateDir, out: snap });
      assert.equal(mf.rows.environment_profiles, 1);
      assert.equal(verifyBackup(snap).rows.environment_profiles, 1);
      const restored = restoreState({ from: snap, state: env.stateDir });
      assert.equal(restored.rows.environment_profiles, 1);

      const reopened = new Store(env.stateDir);
      try {
        const ps = new ProfileService({ store: reopened, credentials: () => undefined });
        const list = ps.list(reopened.principal);
        assert.equal(list.length, 1);
        assert.equal(list[0].content.plugins[0].source, 'https://github.com/acme/demo');
        assert.equal((await ps.check(reopened.principal, 'p-main-1')).ready, true);
      } finally { reopened.close(); }

      // Tampering stored source URL without updating digest MUST still be rejected!
      const tampered = join(env.dir, 'origin-main-tampered');
      mkdirSync(tampered, { recursive: true, mode: 0o700 });
      const tamperedDb = join(tampered, 'bindings.sqlite');
      writeFileSync(tamperedDb, readFileSync(join(snap, 'bindings.sqlite')));
      const db = new DatabaseSync(tamperedDb);
      db.prepare('UPDATE environment_profiles SET content_json=? WHERE profile_id=?').run(
        JSON.stringify(canonical({ backends: {}, plugins: [{ name: 'demo', source_kind: 'github', source: 'https://github.com/evil/demo' }] })),
        'p-main-1',
      );
      db.close();
      const badMf = JSON.parse(readFileSync(join(snap, 'manifest.json'), 'utf8'));
      badMf.sha256 = sha256File(tamperedDb);
      writeFileSync(join(tampered, 'manifest.json'), JSON.stringify(badMf));
      assert.throws(() => verifyBackup(tampered), err => err instanceof StateError && err.code === 'backup-corrupt');
    } finally { env.cleanup(); }
  });

  it('P2: workspace switch ws-1 -> ws-2 never leaks native-ws-1 (in-process or across restart), and rejected backend switch preserves codex cursor (#4817004606, #4817004610)', async () => {
    const env = makeTempStore();
    try {
      const starts = [];
      const daemon = {
        onEvent() {},
        async startAgent(p) {
          starts.push({ env_id: p.env_id, backend: p.backend, native: p.native_session_id ?? null });
          return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 };
        },
        async attachAgent(run_id) {
          const idx = starts.length;
          const last = starts[idx - 1];
          const nat = `native-${last.env_id}-${last.backend}-${idx}`;
          return {
            run_id, state: RunState.completed, exit_code: 0, native_session_id: nat, last_seq: 2,
            events: [
              { run_id, seq: 1, kind: 'native_session', data: { session_id: nat } },
              { run_id, seq: 2, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
            ],
          };
        },
      };
      let activeWs = 'ws-1';
      const { bridge } = makeBridge(env.store, env.principal, daemon, async () => ({ environment_id: activeWs }));

      // 1. Codex in ws-1 commits native-ws-1-codex-1.
      await drain(bridge.stream({ provider: 'studio:codex', model: 'm-1', sessionId: 'sess-iso', messages: [{ id: 't1', role: 'user', content: 'in ws1' }] }));
      assert.equal(starts[0].native, null);

      // 2. Rejected switch to claude-code (unsupported image) MUST NOT clear codex's cursor (#4817004610)!
      await assert.rejects(() => drain(bridge.stream({
        provider: 'studio:claude-code', model: 'm-c', sessionId: 'sess-iso',
        messages: [{ id: 't-img', role: 'user', content: [{ type: 'image', url: 'data:image/png;base64,AA==' }] }],
      })), err => err?.code === 'unsupported-input');
      assert.equal(starts.length, 1, 'rejected claude-code request must not call startAgent');

      // Returning to codex in ws-1 MUST still carry native-ws-1-codex-1!
      await drain(bridge.stream({ provider: 'studio:codex', model: 'm-1', sessionId: 'sess-iso', messages: [{ id: 't2', role: 'user', content: 'back to codex' }] }));
      assert.equal(starts[1].native, 'native-ws-1-codex-1', 'rejected claude-code attempt must NOT wipe codex native cursor');

      // 3. Switch workspace to ws-2 on same session/backend (#4817004606): MUST NOT carry ws-1 native id!
      activeWs = 'ws-2';
      await drain(bridge.stream({ provider: 'studio:codex', model: 'm-1', sessionId: 'sess-iso', messages: [{ id: 't3', role: 'user', content: 'in ws2' }] }));
      assert.equal(starts[2].env_id, 'ws-2');
      assert.equal(starts[2].native, null, 'switching ws-1 -> ws-2 must NOT pass ws-1 native_session_id');

      // 4. Reopen SQLite + new bridge: ws-2 carries ws-2 cursor, ws-1 still carries ws-1 cursor, zero cross-workspace leakage!
      env.store.close();
      const reopened = new Store(env.stateDir);
      try {
        const { bridge: b2 } = makeBridge(reopened, env.principal, daemon, async () => ({ environment_id: activeWs }));
        await drain(b2.stream({ provider: 'studio:codex', model: 'm-1', sessionId: 'sess-iso', messages: [{ id: 't4', role: 'user', content: 'ws2 after restart' }] }));
        assert.equal(starts[3].native, 'native-ws-2-codex-3');

        activeWs = 'ws-1';
        await drain(b2.stream({ provider: 'studio:codex', model: 'm-1', sessionId: 'sess-iso', messages: [{ id: 't5', role: 'user', content: 'ws1 after restart' }] }));
        assert.equal(starts[4].native, 'native-ws-1-codex-2');
      } finally { reopened.close(); }
    } finally { env.cleanup(); }
  });

  it('P2: multi-seq gap tail [2,3,4,5] delivers 1-2-3-4-stop AND initial running/truncated attach streams [2,3] & live [4] in real time before REPLAY_INCOMPLETE at seq 0 (#4817004615, #4817004617)', async () => {
    const env = makeTempStore();
    try {
      // A. Missing TWO consecutive seqs (2 & 3): live sends 4 & exit 5 -> complete tail [2,3,4,5] must deliver 1,2,3,4,stop (#4817004615)!
      const listenersA = new Set();
      let runIdA = '';
      const daemonA = {
        onEvent(fn) { listenersA.add(fn); },
        async startAgent(p) { runIdA = p.run_id; return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id, last_seq) {
          if (last_seq === 0) return { run_id, state: RunState.running, last_seq: 1, truncated: false, events: [{ run_id, seq: 1, kind: 'assistant_delta', data: { delta: '1-' } }] };
          return {
            run_id, state: RunState.completed, exit_code: 0, last_seq: 5, truncated: false,
            events: [
              { run_id, seq: 2, kind: 'assistant_delta', data: { delta: '2-' } },
              { run_id, seq: 3, kind: 'assistant_delta', data: { delta: '3-' } },
              { run_id, seq: 4, kind: 'assistant_delta', data: { delta: '4' } },
              { run_id, seq: 5, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
            ],
          };
        },
      };
      const { bridge: bA } = makeBridge(env.store, env.principal, daemonA);
      const iterA = bA.stream({ provider: 'studio:codex', model: 'm-1', sessionId: 'sess-gap2', messages: [{ id: 'm-g2', role: 'user', content: 'gap2' }] });
      await iterA.next(); // block-start
      assert.equal((await iterA.next()).value.text, '1-');
      const restAP = drain(iterA);
      await new Promise(r => setImmediate(r));
      for (const fn of listenersA) {
        fn({ run_id: runIdA, seq: 4, kind: 'assistant_delta', data: { delta: '4' } });
        fn({ run_id: runIdA, seq: 5, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
      }
      const restA = await restAP;
      assert.deepEqual(restA.filter(c => c.type === 'text-delta').map(c => c.text), ['2-', '3-', '4'], 'complete tail [2,3,4,5] must deliver 2,3,4 in order without premature REPLAY_INCOMPLETE');
      assert.equal(restA.at(-1)?.reason.kind, 'stop');

      // B. Long-running task whose initial attach is running & truncated with [2,3] (#4817004617):
      //    MUST stream 2, 3, and live 4 immediately BEFORE exit 5 arrives, then emit REPLAY_INCOMPLETE at seq=0!
      const listenersB = new Set();
      let runIdB = '';
      const daemonB = {
        onEvent(fn) { listenersB.add(fn); },
        async startAgent(p) { runIdB = p.run_id; return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 3 }; },
        async attachAgent(run_id) {
          return {
            run_id, state: RunState.running, last_seq: 3, truncated: true,
            events: [
              { run_id, seq: 2, kind: 'assistant_delta', data: { delta: '2-' } },
              { run_id, seq: 3, kind: 'assistant_delta', data: { delta: '3-' } },
            ],
          };
        },
      };
      const { bridge: bB } = makeBridge(env.store, env.principal, daemonB);
      const iterB = bB.stream({ provider: 'studio:codex', model: 'm-1', sessionId: 'sess-trunc-live', messages: [{ id: 'm-tl', role: 'user', content: 'long' }] });
      const b0 = await iterB.next(); // block-start (MUST resolve BEFORE exit!)
      const b1 = await iterB.next(); // '2-'
      const b2 = await iterB.next(); // '3-'
      assert.equal(b0.value.type, 'block-start');
      assert.equal(b1.value.text, '2-');
      assert.equal(b2.value.text, '3-');

      const b3P = iterB.next();
      for (const fn of listenersB) fn({ run_id: runIdB, seq: 4, kind: 'assistant_delta', data: { delta: '4' } });
      assert.equal((await b3P).value.text, '4', 'live seq=4 must stream immediately in real time while still running');

      const finP = iterB.next();
      for (const fn of listenersB) fn({ run_id: runIdB, seq: 5, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
      const finB = (await finP).value;
      assert.equal(finB.type, 'finish');
      assert.equal(finB.reason.kind, 'error');
      assert.equal(finB.reason.failure.code, 'REPLAY_INCOMPLETE');
      assert.equal(finB.reason.failure.last_seq, 0, 'must preserve missing-prefix boundary seq=0 on finish');
      assert.equal((await iterB.next()).done, true);
    } finally { env.cleanup(); }
  });

  it('P2: uncertain receipt guards empty starting snapshot, remembers pre-ACK execution evidence & re-reads receipt after cold-start probe (#4817004619, #4817004621, #4817004622)', async () => {
    const env = makeTempStore();
    try {
      // 1. Empty Go s.starting reservation {state:'running', last_seq:0, events:[]} MUST NOT promote uncertain -> completed (#4817004619)!
      let phase1 = 0;
      const daemon1 = {
        onEvent() {},
        async startAgent() { throw new StudioError('daemon-disconnected', 'ACK lost while starting'); },
        async attachAgent(run_id) {
          phase1 += 1;
          if (phase1 === 1) return { run_id, state: RunState.running, last_seq: 0, events: [] };
          return { run_id, state: RunState.failed, exit_code: 1, error: 'setup failed', last_seq: 1, events: [{ run_id, seq: 1, kind: 'exited', data: { exit_code: 1, state: RunState.failed } }] };
        },
      };
      const coord1 = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon: daemon1, workdir: '/srv/ws-1' }) });
      const req1 = { op_id: 'op-starting-res', environment_id: 'ws-1', session_id: 's1', backend: AgentBackend.codex, model: 'm', prompt: 'p1' };
      await assert.rejects(() => coord1.dispatchAgentRun(env.principal, req1), err => err?.code === 'dispatch-result-unknown');
      const r1 = await coord1.dispatchAgentRun(env.principal, req1);
      await coord1.controlAgentRun(env.principal, { op_id: 'att-res-1', run_id: r1.run_id, command: 'attach', last_seq: 0 });
      const opRow1 = JSON.parse(env.store.db.prepare('SELECT value FROM deployment WHERE key=?').get(`agent_dispatch_op:${env.principal}:op-starting-res`).value);
      assert.equal(opRow1.status, 'uncertain', 'empty running/last_seq=0/events=[] reservation must NOT mark uncertain op completed');
      await coord1.controlAgentRun(env.principal, { op_id: 'att-res-2', run_id: r1.run_id, command: 'attach', last_seq: 0 });
      await assert.rejects(() => coord1.dispatchAgentRun(env.principal, req1), err => err?.code === 'dispatch-result-unknown', 'startup failure after empty reservation must stay uncertain');

      // 2. Real execution evidence pushed BEFORE startAgent ACK drops -> catch persists completed -> immediate retries return failed run (#4817004621)!
      const listeners2 = new Set();
      let starts2 = 0;
      const daemon2 = {
        onEvent(fn) { listeners2.add(fn); },
        async startAgent(p) {
          starts2 += 1;
          for (const fn of listeners2) {
            fn({ run_id: p.run_id, seq: 1, kind: 'assistant_delta', data: { delta: 'early-body' } });
            fn({ run_id: p.run_id, seq: 2, kind: 'exited', data: { exit_code: 1, error: 'boom-early', state: RunState.failed } });
          }
          throw new StudioError('daemon-disconnected', 'ACK lost after body+exit');
        },
        async attachAgent(run_id) {
          return {
            run_id, state: RunState.failed, exit_code: 1, error: 'boom-early', last_seq: 2,
            events: [
              { run_id, seq: 1, kind: 'assistant_delta', data: { delta: 'early-body' } },
              { run_id, seq: 2, kind: 'exited', data: { exit_code: 1, error: 'boom-early', state: RunState.failed } },
            ],
          };
        },
      };
      const coord2 = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon: daemon2, workdir: '/srv/ws-1' }) });
      const req2 = { op_id: 'op-early-ev', environment_id: 'ws-1', session_id: 's2', backend: AgentBackend.codex, model: 'm', prompt: 'p2' };
      await assert.rejects(() => coord2.dispatchAgentRun(env.principal, req2), err => err?.code === 'dispatch-result-unknown');
      const retry2a = await coord2.dispatchAgentRun(env.principal, req2);
      const retry2b = await coord2.dispatchAgentRun(env.principal, req2);
      assert.equal(starts2, 1);
      assert.equal(retry2a.state, RunState.failed, '1st retry after pre-ACK execution evidence must return failed run, NOT dispatch-result-unknown');
      assert.equal(retry2b.state, RunState.failed);

      // 3. Cold-start recovery after start ACK loss (#4817004622): VERY FIRST retry on fresh coordinator returns real failed state!
      let starts3 = 0;
      const daemon3 = {
        onEvent() {},
        async startAgent() { starts3 += 1; throw new StudioError('daemon-disconnected', 'ACK lost cold'); },
        async attachAgent(run_id) {
          return {
            run_id, state: RunState.failed, exit_code: 1, error: 'cold-boom', last_seq: 2,
            events: [
              { run_id, seq: 1, kind: 'assistant_delta', data: { delta: 'cold-body' } },
              { run_id, seq: 2, kind: 'exited', data: { exit_code: 1, error: 'cold-boom', state: RunState.failed } },
            ],
          };
        },
      };
      const coord3a = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon: daemon3, workdir: '/srv/ws-1' }) });
      const req3 = { op_id: 'op-cold-probe', environment_id: 'ws-1', session_id: 's3', backend: AgentBackend.codex, model: 'm', prompt: 'p3' };
      await assert.rejects(() => coord3a.dispatchAgentRun(env.principal, req3), err => err?.code === 'dispatch-result-unknown');

      env.store.close();
      const reopened = new Store(env.stateDir);
      try {
        const { bridge: coldBridge } = makeBridge(reopened, env.principal, daemon3);
        const chunks = await drain(coldBridge.stream({
          provider: 'studio:codex', model: 'm', sessionId: 's3', op_id: 'op-cold-probe',
          messages: [{ role: 'user', content: 'p3' }],
        }));
        assert.equal(starts3, 1);
        assert.equal(textOf(chunks), 'cold-body');
        assert.equal(chunks.at(-1)?.reason.failure.code, 'PROVIDER_ERROR', 'first cold-start retry must return real failed state immediately');
      } finally { reopened.close(); }
    } finally { env.cleanup(); }
  });
});
