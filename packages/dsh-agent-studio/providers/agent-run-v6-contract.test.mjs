// End-to-end contract regression tests for PR #3 review #6208641623 Findings 1, 2, 4, and 5:
// - #4815239960: central restart reconstructs surviving runs only via verified durable owner/env/session/run bindings
// - #4815239966: open-connection attach timeout preserves contiguous cursor and holds live exited(3) until seq=2 is replayed
// - #4815239970: overlapping early-returning attach builds a consistent snapshot run view while preserving shared stream order
// - #4815239974: controlAgentRun('attach') calculates caller truncated independently from widened shared cursor
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { DshLlmBridgeAdapter } from '../cli/dsh-llm-bridge.mjs';
import { AgentBackend, EnvironmentKind, EnvironmentState, HostState, Store, StudioError } from '../store.mjs';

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
  return {
    client,
    pushEvent: ev => deliver(JSON.stringify({ jsonrpc: '2.0', method: 'agent.event', params: ev })),
  };
}

describe('AgentRun restart rehydration, timeout gap holdback, overlapping snapshot view, and caller truncated (review #6208641623)', () => {
  it('reconstructs surviving runs after real SQLite Store restart via verified bindings and rejects unbound/cross-env daemon runs (#4815239960)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-restart-run-'));
    try {
      const nowIso = new Date().toISOString();
      const store1 = new Store(dir);
      const ownerA = store1.principal;
      store1.db.prepare(
        'INSERT INTO hosts(host_id,principal_id,name,transport,alias,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
      ).run('host-1', ownerA, 'h1', 'ssh', 'h1-alias', HostState.ready, nowIso, nowIso);
      store1.db.prepare(
        'INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      ).run('env-a', ownerA, 'ws-a', 'host-1', EnvironmentKind.host, '/srv/a', join(dir, 'a'), EnvironmentState.ready, nowIso, nowIso);
      store1.db.prepare(
        'INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      ).run('env-b', ownerA, 'ws-b', 'host-1', EnvironmentKind.host, '/srv/b', join(dir, 'b'), EnvironmentState.ready, nowIso, nowIso);

      // Process 1: dispatch runA on env-a and runB on env-b, then shut down central store & connection completely.
      const conn1 = makeWiredClient({
        'agent.start': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 1 }),
        'agent.attach': async params => ({
          run_id: params.run_id, state: RunState.running, last_seq: 1, truncated: false,
          events: [{ run_id: params.run_id, seq: 1, kind: 'started', data: { backend: 'codex', model: 'm1' } }],
        }),
      });
      const coord1 = new AgentRunCoordinator({ store: store1, resolveEnv: async () => ({ daemon: conn1.client, workdir: '/srv/a' }) });
      const runA = await coord1.dispatchAgentRun(ownerA, {
        op_id: 'op-rst-a', environment_id: 'env-a', session_id: 'sess-a', backend: AgentBackend.codex, model: 'm1', prompt: 'survive restart',
      });
      const runB = await coord1.dispatchAgentRun(ownerA, {
        op_id: 'op-rst-b', environment_id: 'env-b', session_id: 'sess-b', backend: AgentBackend.codex, model: 'm1', prompt: 'other env',
      });
      conn1.client.close();
      store1.close();

      // Process 2: brand-new SQLite Store + brand-new AgentRunCoordinator!
      // Daemon reports runA (valid on env-a), rogue-unbound-999 (never dispatched), and runB (bound to env-b, NOT env-a!).
      const store2 = new Store(dir);
      const attachedIds = [];
      let approvedIds = [];
      let inputCount = 0;
      const conn2 = makeWiredClient({
        'agent.list': async () => ({
          runs: [
            { run_id: runA.run_id, env_id: 'env-a', state: RunState.running, last_seq: 3, native_session_id: 'ns-rst', pending_approval_id: 'ap-rst', model: 'm1' },
            { run_id: 'rogue-unbound-999', env_id: 'env-a', state: RunState.running, last_seq: 2, model: 'm1' },
            { run_id: runB.run_id, env_id: 'env-a', state: RunState.running, last_seq: 1, model: 'm1' },
          ],
        }),
        'agent.attach': async params => {
          attachedIds.push(params.run_id);
          return {
            run_id: params.run_id, state: RunState.running, last_seq: 3, truncated: false,
            native_session_id: 'ns-rst', pending_approval_id: 'ap-rst',
            events: [
              { run_id: params.run_id, seq: 1, kind: 'started', data: { backend: 'codex', model: 'm1' } },
              { run_id: params.run_id, seq: 2, kind: 'native_session', data: { session_id: 'ns-rst' } },
              { run_id: params.run_id, seq: 3, kind: 'approval_request', data: { approval_id: 'ap-rst' } },
            ],
          };
        },
        'agent.approve': async params => { approvedIds.push(params.approval_id); return { run_id: params.run_id, approval_id: params.approval_id, decision: params.decision, applied: true }; },
        'agent.input': async () => { inputCount += 1; return { accepted: true }; },
      });
      const coord2 = new AgentRunCoordinator({ store: store2, resolveEnv: async () => ({ daemon: conn2.client, workdir: '/srv/a' }) });
      await coord2.reconcileEnvironment('env-a', conn2.client);

      assert.deepEqual(attachedIds, [runA.run_id], 'must attach ONLY verified runA; never unbound rogue or cross-env runB');
      const ownerRuns = coord2.list(ownerA);
      assert.equal(ownerRuns.length, 1);
      assert.equal(ownerRuns[0].run_id, runA.run_id);
      assert.equal(ownerRuns[0].session_id, 'sess-a');
      assert.equal(ownerRuns[0].native_session_id, 'ns-rst');
      assert.equal(ownerRuns[0].pending_approval_id, 'ap-rst');
      assert.equal(ownerRuns[0].last_seq, 3);
      assert.equal(coord2.get(ownerA, runA.run_id).run_id, runA.run_id);

      // Strict ownership & unbound rejection:
      assert.deepEqual(coord2.list('other-user'), []);
      assert.throws(() => coord2.get('other-user', runA.run_id), err => err instanceof StudioError && err.code === 'run-not-found');
      assert.throws(() => coord2.get(ownerA, 'rogue-unbound-999'), err => err instanceof StudioError && err.code === 'run-not-found');
      assert.throws(() => coord2.get(ownerA, runB.run_id), err => err instanceof StudioError && err.code === 'run-not-found');

      // Original owner can seamlessly take over the surviving run after restart!
      const ap = await coord2.controlAgentRun(ownerA, { op_id: 'op-post-ap', run_id: runA.run_id, command: 'approve', approval_id: 'ap-rst', decision: 'allow' });
      assert.equal(ap.applied, true);
      assert.deepEqual(approvedIds, ['ap-rst']);
      const sent = await coord2.controlAgentRun(ownerA, { op_id: 'op-post-in', run_id: runA.run_id, command: 'input', text: 'continue\n' });
      assert.equal(sent.accepted, true);
      assert.equal(inputCount, 1);

      conn2.client.close();
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps DshLlmBridgeAdapter & coordinator alive across open-connection attach timeout + live exited(3) until gap seq=2 replays (#4815239966)', async () => {
    let runId = null;
    let bridgeAttached;
    const bridgeReady = new Promise(resolve => { bridgeAttached = resolve; });
    let attachAttempt = 0;
    const conn = makeWiredClient({
      'agent.start': async params => { runId = params.run_id; return { run_id: params.run_id, state: RunState.running, last_seq: 1 }; },
      'agent.attach': async (params, pushEvent) => {
        attachAttempt += 1;
        if (attachAttempt <= 2) {
          if (attachAttempt === 2) bridgeAttached();
          return {
            run_id: params.run_id, state: RunState.running, last_seq: 1, truncated: false,
            events: [{ run_id: params.run_id, seq: 1, kind: 'started', data: { backend: 'codex', model: 'm' } }],
          };
        }
        if (attachAttempt === 3) {
          // Timeout attempt: buffer delta(2), never respond so DaemonClient times out while connection stays OPEN.
          pushEvent({ run_id: params.run_id, seq: 2, kind: 'assistant_delta', data: { delta: 'text-after-timeout' } });
          return new Promise(() => {});
        }
        return {
          run_id: params.run_id, state: RunState.completed, last_seq: 3, truncated: false,
          events: [
            { run_id: params.run_id, seq: 2, kind: 'assistant_delta', data: { delta: 'text-after-timeout' } },
            { run_id: params.run_id, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
          ],
        };
      },
    });
    const coordinator = new AgentRunCoordinator({ store: { audit() {} }, resolveEnv: async () => ({ daemon: conn.client, workdir: '/tmp/ws' }) });
    const bridge = new DshLlmBridgeAdapter({ coordinator, principal: 'owner', resolveSessionEnv: async () => ({ environment_id: 'env-to' }) });

    const chunks = [];
    const subOrder = [];
    const streamDone = (async () => {
      for await (const c of bridge.stream({ provider: 'studio:codex', model: 'm', sessionId: 'sess-to', messages: [{ role: 'user', content: 'go' }] })) chunks.push(c);
    })();
    await bridgeReady;
    await new Promise(r => setImmediate(r));
    coordinator.subscribe(runId, ev => subOrder.push([ev.seq, ev.kind]));

    await assert.rejects(() => conn.client.attachAndReplay(runId, 1, { timeoutMs: 25 }), err => err.code === 'daemon-timeout');
    conn.pushEvent({ run_id: runId, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
    assert.deepEqual(subOrder, [], 'must NOT emit exited(3) to coordinator/bridge before missing seq=2 is recovered');
    assert.equal(coordinator.get('owner', runId).state, RunState.running);

    await coordinator.controlAgentRun('owner', { op_id: 'op-recover-to', run_id: runId, command: 'attach', last_seq: 1 });
    await streamDone;
    assert.deepEqual(subOrder, [[2, 'assistant_delta'], [3, 'exited']]);
    assert.deepEqual(chunks.filter(c => c.type === 'text-delta').map(c => c.text), ['text-after-timeout']);
    assert.equal(chunks.at(-1)?.reason?.kind, 'stop');
    conn.client.close();
  });

  it('returns an immediately consistent snapshot run view on early overlapping attach AND independent caller truncated flag (#4815239970, #4815239974)', async () => {
    let runId = null;
    const conn1 = makeWiredClient({
      'agent.start': async params => { runId = params.run_id; return { run_id: params.run_id, state: RunState.running, last_seq: 1 }; },
      'agent.attach': async params => ({
        run_id: params.run_id, state: RunState.running, last_seq: 1, truncated: false,
        events: [{ run_id: params.run_id, seq: 1, kind: 'started', data: { backend: 'codex', model: 'm' } }],
      }),
    });
    let activeDaemon = conn1.client;
    const coordinator = new AgentRunCoordinator({ store: { audit() {} }, resolveEnv: async () => ({ daemon: activeDaemon, workdir: '/tmp/ws' }) });
    const dispatched = await coordinator.dispatchAgentRun('owner', {
      op_id: 'op-snap-view', environment_id: 'env-snap', session_id: 'sess-snap', backend: AgentBackend.codex, model: 'm', prompt: 'go',
    });
    runId = dispatched.run_id;
    const subOrder = [];
    coordinator.subscribe(runId, ev => subOrder.push([ev.seq, ev.kind]));
    conn1.client.close();

    // 1. Overlapping attaches (#4815239970): early caller A gets exited(3) AND consistent run.state='completed', exit_code=0,
    // while shared run & subscribers wait cleanly for caller B to finish and deliver [delta(2), exited(3)]!
    let releaseA, releaseB;
    const gateA = new Promise(resolve => { releaseA = resolve; });
    const gateB = new Promise(resolve => { releaseB = resolve; });
    let calls = 0;
    const conn2 = makeWiredClient({
      'agent.attach': async (params, pushEvent) => {
        calls += 1;
        if (calls === 1) {
          await gateA;
          return {
            run_id: runId, state: RunState.completed, exit_code: 0, last_seq: 3, truncated: false,
            events: [
              { run_id: runId, seq: 2, kind: 'assistant_delta', data: { delta: 'hi' } },
              { run_id: runId, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
            ],
          };
        }
        pushEvent({ run_id: runId, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
        await gateB;
        return {
          run_id: runId, state: RunState.completed, exit_code: 0, last_seq: 3, truncated: false,
          events: [
            { run_id: runId, seq: 2, kind: 'assistant_delta', data: { delta: 'hi' } },
            { run_id: runId, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
          ],
        };
      },
    });
    activeDaemon = conn2.client;
    const pA = coordinator.controlAgentRun('owner', { op_id: 'op-ov-a', run_id: runId, command: 'attach', last_seq: 2 });
    const pB = coordinator.controlAgentRun('owner', { op_id: 'op-ov-b', run_id: runId, command: 'attach', last_seq: 1 });
    await new Promise(r => setImmediate(r));
    releaseA();
    const resA = await pA;
    assert.deepEqual(resA.events.map(e => e.seq), [3]);
    assert.equal(resA.run.state, RunState.completed, 'early caller A response run view MUST match its exited(3) event');
    assert.equal(resA.run.exit_code, 0);
    assert.equal(resA.run.last_seq, 3);
    assert.equal(coordinator.get('owner', runId).state, RunState.running, 'shared run waits for onFlushed until B settles');
    assert.deepEqual(subOrder, []);

    releaseB();
    await pB;
    assert.deepEqual(subOrder, [[2, 'assistant_delta'], [3, 'exited']]);
    assert.equal(coordinator.get('owner', runId).state, RunState.completed);
    conn2.client.close();

    // 2. Independent caller truncated flag (#4815239974): shared contiguous_seq=1, caller requests >2049, ring holds [3..2050].
    const ringTail = Array.from({ length: 2048 }, (_, i) => ({ run_id: 'placeholder', seq: i + 3, kind: 'stdout', data: { text: `l-${i + 3}` } }));
    const conn3 = makeWiredClient({
      'agent.start': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 1 }),
      'agent.attach': async params => {
        if (params.last_seq === 0) {
          return { run_id: params.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [{ run_id: params.run_id, seq: 1, kind: 'started', data: {} }] };
        }
        return {
          run_id: params.run_id, state: RunState.running, last_seq: 2050, truncated: params.last_seq < 2,
          events: ringTail.filter(e => e.seq > params.last_seq).map(e => ({ ...e, run_id: params.run_id })),
        };
      },
    });
    activeDaemon = conn3.client;
    const runT = await coordinator.dispatchAgentRun('owner', {
      op_id: 'op-trunc-ind', environment_id: 'env-snap', session_id: 'sess-trunc-ind', backend: AgentBackend.codex, prompt: 'trunc',
    });
    // Caller asks for >2049 while shared cursor is 1: wire widens to 1 (truncated=true on wire),
    // but caller receives complete [2050] with truncated=false!
    const highSlice = await coordinator.controlAgentRun('owner', { op_id: 'op-hi', run_id: runT.run_id, command: 'attach', last_seq: 2049 });
    assert.deepEqual(highSlice.events.map(e => e.seq), [2050]);
    assert.equal(highSlice.truncated, false, 'caller requesting >2049 lost zero seqs and MUST get truncated=false');
    assert.equal(coordinator.runs.get(runT.run_id).contiguous_seq, 2050, 'shared contiguous baseline still advanced across truncation');

    // Caller asking for >1 genuinely missed seq=2 and MUST still see truncated=true!
    const lowSlice = await coordinator.controlAgentRun('owner', { op_id: 'op-lo', run_id: runT.run_id, command: 'attach', last_seq: 1 });
    assert.equal(lowSlice.truncated, true);
    assert.equal(lowSlice.events[0].seq, 3);
    conn3.client.close();
  });
});
