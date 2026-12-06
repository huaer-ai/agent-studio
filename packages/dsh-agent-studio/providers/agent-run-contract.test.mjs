// End-to-end contract regression tests for PR #3 review #6208039302 Findings 2, 3, and 4:
// - #4814861609: resume from confirmed contiguous_seq (never start/switch response last_seq)
// - #4814861612: unified markSeen accounting across initial/manual/reconnect attach & truncated baseline reset
// - #4814861614: honor authoritative completed/failed state from cancelAgent in coordinator & DshLlmBridgeAdapter
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { DshLlmBridgeAdapter } from '../cli/dsh-llm-bridge.mjs';
import { AgentBackend, StudioError } from '../store.mjs';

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

  it('notifies existing subscribers on manual attach replay while preserving history for requester and deduping late live echo (#4814950145)', async () => {
    let attachCalls = 0;
    const conn = makeWiredClient({
      'agent.start': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 0 }),
      'agent.attach': async params => {
        attachCalls += 1;
        if (attachCalls === 1) return { run_id: params.run_id, state: RunState.running, last_seq: 0, truncated: false, events: [] };
        return {
          run_id: params.run_id, state: RunState.running, last_seq: 1, truncated: false,
          events: [{ run_id: params.run_id, seq: 1, kind: 'assistant_delta', data: { delta: 'from-manual-attach' } }],
        };
      },
    });
    const coordinator = new AgentRunCoordinator({ store: { audit() {} }, resolveEnv: async () => ({ daemon: conn.client, workdir: '/tmp/ws' }) });
    const dispatched = await coordinator.dispatchAgentRun('owner', {
      op_id: 'op-man-att', environment_id: 'env-man', session_id: 'sess-man', backend: AgentBackend.codex, prompt: 'hi',
    });

    const subSeen = [];
    coordinator.subscribe(dispatched.run_id, ev => subSeen.push(ev));

    // UI opens logs via manual attach -> existing subscriber MUST receive unseen seq=1 AND requester gets full history!
    const manual = await coordinator.controlAgentRun('owner', { op_id: 'op-ui-open', run_id: dispatched.run_id, command: 'attach', last_seq: 0 });
    assert.deepEqual(manual.events.map(e => e.seq), [1]);
    assert.deepEqual(subSeen.map(e => e.seq), [1], 'existing subscriber must receive seq=1 replayed by manual attach');

    // Late live echo of seq=1 is deduplicated cleanly; subscriber still has exactly 1 delivery!
    conn.pushEvent({ run_id: dispatched.run_id, seq: 1, kind: 'assistant_delta', data: { delta: 'from-manual-attach' } });
    assert.deepEqual(subSeen.map(e => e.seq), [1]);
    assert.equal(coordinator.runs.get(dispatched.run_id).contiguous_seq, 1);
    assert.equal(coordinator.runs.get(dispatched.run_id).seen_seqs.size, 0);
    conn.client.close();
  });

  it('deduplicates concurrent in-flight input op_id and blocks blind retry on uncertain transport failure (#4814950146)', async () => {
    let sendInputCalls = 0;
    let resolveGate;
    const gate = new Promise(resolve => { resolveGate = resolve; });
    let gateEnabled = false;
    let dropOnInput = false;
    const conn = makeWiredClient({
      'agent.start': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 1 }),
      'agent.attach': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] }),
      'agent.input': async () => {
        sendInputCalls += 1;
        if (dropOnInput) { queueMicrotask(() => conn.client.close()); return undefined; }
        return { accepted: true };
      },
    });
    let resolveCalls = 0;
    const coordinator = new AgentRunCoordinator({
      store: { audit() {} },
      resolveEnv: async () => {
        resolveCalls += 1;
        if (gateEnabled) await gate;
        return { daemon: conn.client, workdir: '/tmp/ws' };
      },
    });
    const dispatched = await coordinator.dispatchAgentRun('owner', {
      op_id: 'op-inp-run', environment_id: 'env-inp', session_id: 'sess-inp', backend: AgentBackend.codex, prompt: 'go',
    });

    // 1. Concurrent identical input op_id before first await shares ONE execution!
    resolveCalls = 0;
    gateEnabled = true;
    const p1 = coordinator.controlAgentRun('owner', { op_id: 'op-same-in', run_id: dispatched.run_id, command: 'input', text: 'yes\n' });
    const p2 = coordinator.controlAgentRun('owner', { op_id: 'op-same-in', run_id: dispatched.run_id, command: 'input', text: 'yes\n' });
    resolveGate();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.accepted, true);
    assert.equal(r2.accepted, true);
    assert.equal(resolveCalls, 1, 'concurrent same op_id must share single resolveEnv');
    assert.equal(sendInputCalls, 1, 'concurrent same op_id must invoke daemon.sendInput ONLY ONCE');

    // 2. Uncertain disconnect during sendInput -> throws control-result-unknown & retrying same op_id NEVER double-writes!
    gateEnabled = false;
    dropOnInput = true;
    await assert.rejects(
      () => coordinator.controlAgentRun('owner', { op_id: 'op-unc-in', run_id: dispatched.run_id, command: 'input', text: 'once-only\n' }),
      err => err instanceof StudioError && err.code === 'control-result-unknown' && err.cause?.code === 'daemon-disconnected',
    );
    assert.equal(sendInputCalls, 2);
    await assert.rejects(
      () => coordinator.controlAgentRun('owner', { op_id: 'op-unc-in', run_id: dispatched.run_id, command: 'input', text: 'once-only\n' }),
      err => err instanceof StudioError && err.code === 'control-result-unknown',
    );
    assert.equal(sendInputCalls, 2, 'retrying uncertain input op_id must NEVER re-call daemon.sendInput');
  });

  it('does NOT let stale attach snapshot (last_seq=2, pending=A) resurrect approval resolved at seq=3 (#4814950149)', async () => {
    const conn1 = makeWiredClient({
      'agent.start': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 1 }),
      'agent.attach': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [{ run_id: params.run_id, seq: 1, kind: 'started', data: { backend: 'codex' } }] }),
    });
    let activeDaemon = conn1.client;
    const coordinator = new AgentRunCoordinator({ store: { audit() {} }, resolveEnv: async () => ({ daemon: activeDaemon, workdir: '/tmp/ws' }) });
    const dispatched = await coordinator.dispatchAgentRun('owner', {
      op_id: 'op-ap-snap', environment_id: 'env-ap', session_id: 'sess-ap', backend: AgentBackend.codex, prompt: 'need approval',
    });
    conn1.client.close();

    // Reconnect snapshot taken at seq=2 has pending_approval_id='ap-A', while buffered live event carries seq=3 approval_resolved('ap-A')!
    const conn2 = makeWiredClient({
      'agent.list': async () => ({ runs: [{ run_id: dispatched.run_id, env_id: 'env-ap', state: RunState.running, last_seq: 2 }] }),
      'agent.attach': async (params, pushEvent) => {
        pushEvent({ run_id: params.run_id, seq: 3, kind: 'approval_resolved', data: { approval_id: 'ap-A', decision: 'allow' } });
        return {
          run_id: params.run_id, state: RunState.running, last_seq: 2, pending_approval_id: 'ap-A', truncated: false,
          events: [{ run_id: params.run_id, seq: 2, kind: 'approval_request', data: { approval_id: 'ap-A' } }],
        };
      },
    });
    activeDaemon = conn2.client;
    await coordinator.reconcileEnvironment('env-ap', conn2.client);

    const view = coordinator.get('owner', dispatched.run_id);
    assert.equal(coordinator.runs.get(dispatched.run_id).contiguous_seq, 3);
    assert.equal(view.pending_approval_id, null, 'stale seq=2 snapshot must NOT resurrect approval resolved at seq=3');
    conn2.client.close();
  });

  it('replays full completed response body via real coordinator+bridge when aborted before dispatch returns (#4814950154)', async () => {
    let releaseStart;
    const startGate = new Promise(resolve => { releaseStart = resolve; });
    const conn = makeWiredClient({
      'agent.start': async params => { await startGate; return { run_id: params.run_id, state: RunState.running, last_seq: 2 }; },
      'agent.cancel': async params => ({ run_id: params.run_id, state: RunState.completed }),
      'agent.attach': async params => ({
        run_id: params.run_id, state: RunState.completed, last_seq: 2, truncated: false,
        events: [
          { run_id: params.run_id, seq: 1, kind: 'assistant_delta', data: { delta: 'completed-before-cancel' } },
          { run_id: params.run_id, seq: 2, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
        ],
      }),
    });
    const coordinator = new AgentRunCoordinator({ store: { audit() {} }, resolveEnv: async () => ({ daemon: conn.client, workdir: '/tmp/ws' }) });
    const bridge = new DshLlmBridgeAdapter({ coordinator, principal: 'owner', resolveSessionEnv: async () => ({ environment_id: 'env-done-cancel' }) });

    const ac = new AbortController();
    const chunks = [];
    const done = (async () => {
      for await (const c of bridge.stream({ provider: 'studio:codex', model: 'm', sessionId: 'sess-done-c', messages: [{ role: 'user', content: 'fast' }], signal: ac.signal })) chunks.push(c);
    })();
    await new Promise(r => setImmediate(r));
    ac.abort();
    releaseStart();
    await done;

    assert.deepEqual(chunks.filter(c => c.type === 'text-delta').map(c => c.text), ['completed-before-cancel']);
    assert.equal(chunks.at(-1)?.type, 'finish');
    assert.equal(chunks.at(-1)?.reason?.kind, 'stop');
    conn.client.close();
  });
});
