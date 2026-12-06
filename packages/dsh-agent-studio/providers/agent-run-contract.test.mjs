// End-to-end contract regression tests for PR #3 review #6208039302 Findings 2, 3, and 4:
// - #4814861609: resume from confirmed contiguous_seq (never start/switch response last_seq)
// - #4814861612: unified markSeen accounting across initial/manual/reconnect attach & truncated baseline reset
// - #4814861614: honor authoritative completed/failed state from cancelAgent in coordinator & DshLlmBridgeAdapter
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { DshLlmBridgeAdapter } from '../cli/dsh-llm-bridge.mjs';
import { AgentBackend } from '../store.mjs';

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

describe('AgentRun end-to-end seq cursor, seen_seqs compaction, and authoritative cancel state (review #6208039302)', () => {
  for (const listedOnReconnect of [true, false]) {
    it(`resumes from contiguous_seq=0 when start returns last_seq=3 and initial attach disconnects (listed=${listedOnReconnect}, #4814861609)`, async () => {
      let runId = null;
      const conn1 = makeWiredClient({
        'agent.start': async params => {
          runId = params.run_id;
          return { run_id: params.run_id, state: RunState.running, last_seq: 3 };
        },
        'agent.attach': async () => {
          queueMicrotask(() => conn1.client.close());
          return undefined;
        },
      });
      let activeDaemon = conn1.client;
      const coordinator = new AgentRunCoordinator({
        store: { audit() {} },
        resolveEnv: async () => ({ daemon: activeDaemon, workdir: '/tmp/ws' }),
      });

      const view = await coordinator.dispatchAgentRun('owner', {
        op_id: `op-seq3-${listedOnReconnect}`,
        environment_id: 'env-seq3',
        session_id: 'sess-seq3',
        backend: AgentBackend.codex,
        prompt: 'fast start then drop',
      });
      assert.equal(view.last_seq, 3);
      assert.equal(coordinator.runs.get(runId).contiguous_seq, 0, 'start response last_seq must NOT advance consumed contiguous_seq');

      const received = [];
      coordinator.subscribe(runId, ev => received.push(ev));

      let requestedFromSeq = null;
      const conn2 = makeWiredClient({
        'agent.list': async () => ({
          runs: listedOnReconnect ? [{ run_id: runId, env_id: 'env-seq3', state: RunState.completed, last_seq: 3 }] : [],
        }),
        'agent.attach': async params => {
          requestedFromSeq = params.last_seq;
          const all = [
            { run_id: runId, seq: 1, kind: 'started', data: { backend: 'codex', model: 'm' } },
            { run_id: runId, seq: 2, kind: 'stdout', data: { text: 'important-output' } },
            { run_id: runId, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
          ];
          return { run_id: runId, state: RunState.completed, last_seq: 3, truncated: false, events: all.filter(e => e.seq > params.last_seq) };
        },
      });
      activeDaemon = conn2.client;
      await coordinator.reconcileEnvironment('env-seq3', conn2.client);

      assert.equal(requestedFromSeq, 0, 'reconnect MUST request seq > 0, never skipping 1..3');
      assert.deepEqual(received.map(e => e.seq), [1, 2, 3], 'all 3 events must be delivered on reconnect');
      assert.equal(coordinator.get('owner', runId).state, RunState.completed);
      assert.equal(coordinator.runs.get(runId).contiguous_seq, 3);
      assert.equal(coordinator.runs.get(runId).seen_seqs.size, 0);
      conn2.client.close();
    });
  }

  it('shrinks seen_seqs to 0 across initial attach(seq=1) + 1000 ordered live events and resets baseline before truncated replay (#4814861612)', async () => {
    let runId = null;
    const conn1 = makeWiredClient({
      'agent.start': async params => {
        runId = params.run_id;
        return { run_id: params.run_id, state: RunState.running, last_seq: 1 };
      },
      'agent.attach': async params => ({
        run_id: params.run_id,
        state: RunState.running,
        last_seq: 1,
        truncated: false,
        events: [{ run_id: params.run_id, seq: 1, kind: 'started', data: { backend: 'codex', model: 'm' } }],
      }),
    });
    let activeDaemon = conn1.client;
    const coordinator = new AgentRunCoordinator({
      store: { audit() {} },
      resolveEnv: async () => ({ daemon: activeDaemon, workdir: '/tmp/ws' }),
    });

    await coordinator.dispatchAgentRun('owner', {
      op_id: 'op-1000',
      environment_id: 'env-1000',
      session_id: 'sess-1000',
      backend: AgentBackend.codex,
      prompt: 'many events',
    });
    const run = coordinator.runs.get(runId);
    assert.equal(run.contiguous_seq, 1, 'initial attach must mark started(seq=1) in contiguous_seq');
    assert.equal(run.seen_seqs.size, 0);

    for (let seq = 2; seq <= 1001; seq += 1) {
      conn1.pushEvent({ run_id: runId, seq, kind: 'stdout', data: { text: `line-${seq}` } });
    }
    assert.equal(run.contiguous_seq, 1001);
    assert.equal(run.seen_seqs.size, 0, 'seen_seqs must stay empty after 1000 ordered live events');
    conn1.client.close();

    // Truncated reconnect replay skipping seq 1002..2499 -> baseline resets to 2499 BEFORE consuming 2500..2501!
    const replayedSeqs = [];
    coordinator.subscribe(runId, ev => replayedSeqs.push(ev.seq));
    const conn2 = makeWiredClient({
      'agent.list': async () => ({ runs: [{ run_id: runId, env_id: 'env-1000', state: RunState.running, last_seq: 2501 }] }),
      'agent.attach': async () => ({
        run_id: runId,
        state: RunState.running,
        last_seq: 2501,
        truncated: true,
        events: [
          { run_id: runId, seq: 2500, kind: 'stdout', data: { text: 'after-gap-1' } },
          { run_id: runId, seq: 2501, kind: 'stdout', data: { text: 'after-gap-2' } },
        ],
      }),
    });
    activeDaemon = conn2.client;
    await coordinator.reconcileEnvironment('env-1000', conn2.client);

    assert.deepEqual(replayedSeqs, [2500, 2501]);
    assert.equal(run.contiguous_seq, 2501);
    assert.equal(run.seen_seqs.size, 0, 'truncated replay must reset baseline before consuming so seen_seqs stays empty');
    conn2.pushEvent({ run_id: runId, seq: 2502, kind: 'stdout', data: { text: 'live-after-trunc' } });
    assert.equal(run.contiguous_seq, 2502);
    assert.equal(run.seen_seqs.size, 0);
    conn2.client.close();
  });

  it('adopts authoritative completed/failed state from cancelAgent in coordinator and DshLlmBridgeAdapter (#4814861614)', async () => {
    for (const tc of [
      { rpcState: RunState.completed, exitCode: 0, wantKind: 'stop' },
      { rpcState: RunState.failed, exitCode: 1, wantKind: 'error', wantCode: 'PROVIDER_ERROR' },
    ]) {
      let runId = null;
      const conn = makeWiredClient({
        'agent.start': async params => {
          runId = params.run_id;
          return { run_id: params.run_id, state: RunState.running, last_seq: 1 };
        },
        'agent.attach': async params => ({
          run_id: params.run_id,
          state: RunState.running,
          last_seq: 1,
          truncated: false,
          events: [{ run_id: params.run_id, seq: 1, kind: 'started', data: { backend: 'codex', model: 'm' } }],
        }),
        'agent.cancel': async params => ({ run_id: params.run_id, state: tc.rpcState }),
      });

      const coordinator = new AgentRunCoordinator({
        store: { audit() {} },
        resolveEnv: async () => ({ daemon: conn.client, workdir: '/tmp/ws' }),
      });

      // 1. Direct coordinator controlAgentRun('interrupt') when daemon already reached completed/failed before exited arrived!
      const dispatched = await coordinator.dispatchAgentRun('owner', {
        op_id: `op-cancel-auth-${tc.rpcState}`,
        environment_id: 'env-auth',
        session_id: `sess-auth-${tc.rpcState}`,
        backend: AgentBackend.codex,
        prompt: 'already finished',
      });
      const ctrl = await coordinator.controlAgentRun('owner', {
        op_id: `op-int-auth-${tc.rpcState}`,
        run_id: dispatched.run_id,
        command: 'interrupt',
      });
      assert.equal(ctrl.interrupted, false, `cancel returning ${tc.rpcState} must report interrupted=false`);
      assert.equal(ctrl.state, tc.rpcState);
      assert.equal(ctrl.run.state, tc.rpcState);
      assert.equal(coordinator.get('owner', dispatched.run_id).state, tc.rpcState, 'local run must NOT be locked to interrupted');

      // Late exited event arrives afterward and fills exit_code without throwing.
      conn.pushEvent({ run_id: dispatched.run_id, seq: 2, kind: 'exited', data: { exit_code: tc.exitCode, state: tc.rpcState } });
      assert.equal(coordinator.get('owner', dispatched.run_id).exit_code, tc.exitCode);
      assert.equal(coordinator.get('owner', dispatched.run_id).state, tc.rpcState);

      // 2. End-to-end through real DshLlmBridgeAdapter: aborting during live stream right as run finishes!
      let releaseAttach;
      const attachEntered = new Promise(resolve => { releaseAttach = resolve; });
      const bridgeConn = makeWiredClient({
        'agent.start': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 1 }),
        'agent.attach': async params => {
          releaseAttach();
          return { run_id: params.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] };
        },
        'agent.cancel': async params => {
          queueMicrotask(() => bridgeConn.pushEvent({ run_id: params.run_id, seq: 2, kind: 'exited', data: { exit_code: tc.exitCode, state: tc.rpcState } }));
          return { run_id: params.run_id, state: tc.rpcState };
        },
      });
      const bridgeCoord = new AgentRunCoordinator({
        store: { audit() {} },
        resolveEnv: async () => ({ daemon: bridgeConn.client, workdir: '/tmp/ws' }),
      });
      const bridge = new DshLlmBridgeAdapter({
        coordinator: bridgeCoord,
        principal: 'owner',
        resolveSessionEnv: async () => ({ environment_id: 'env-auth-bridge' }),
      });

      const ac = new AbortController();
      const chunks = [];
      const done = (async () => {
        for await (const c of bridge.stream({
          provider: 'studio:codex',
          model: 'm',
          sessionId: `sess-bridge-${tc.rpcState}`,
          messages: [{ role: 'user', content: 'race finish vs abort' }],
          signal: ac.signal,
        })) {
          chunks.push(c);
        }
      })();
      await attachEntered;
      await new Promise(r => setImmediate(r));
      ac.abort();
      await done;

      assert.equal(chunks.at(-1)?.type, 'finish');
      assert.equal(chunks.at(-1)?.reason?.kind, tc.wantKind, `bridge must report ${tc.wantKind}, NOT aborted`);
      if (tc.wantCode) assert.equal(chunks.at(-1)?.reason?.failure?.code, tc.wantCode);
      assert.ok(runId);
      conn.client.close();
      bridgeConn.client.close();
    }
  });
});
