// End-to-end contract regression tests for PR #3 review #6208326385 Findings 1, 3, and 4:
// - #4815065861: concurrent attach(seq=2) & attach(seq=1) separate caller history from ordered shared subscribers/bridge
// - #4815065870: truncated reconnect merges version-bounded summary fields (native_session_id/model) without clobbering newer events
// - #4815065874: idempotency cache validates request fingerprints across completed, in-flight, and uncertain control/dispatch branches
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

describe('AgentRun concurrent attach ordering, truncated summary merge, and idempotency fingerprints (review #6208326385)', () => {
  it('delivers [assistant_delta(2), exited(3)] to coordinator & bridge when concurrent attaches (seq=2 & seq=1) resolve out of order (#4815065861)', async () => {
    let runId = null;
    let bridgeAttached;
    const bridgeReady = new Promise(resolve => { bridgeAttached = resolve; });
    let attachOn1 = 0;
    const conn1 = makeWiredClient({
      'agent.start': async params => { runId = params.run_id; return { run_id: params.run_id, state: RunState.running, last_seq: 1 }; },
      'agent.attach': async params => {
        attachOn1 += 1;
        if (attachOn1 >= 2) bridgeAttached();
        return {
          run_id: params.run_id, state: RunState.running, last_seq: 1, truncated: false,
          events: [{ run_id: params.run_id, seq: 1, kind: 'started', data: { backend: 'codex', model: 'm' } }],
        };
      },
    });
    let activeDaemon = conn1.client;
    const coordinator = new AgentRunCoordinator({ store: { audit() {} }, resolveEnv: async () => ({ daemon: activeDaemon, workdir: '/tmp/ws' }) });
    const bridge = new DshLlmBridgeAdapter({ coordinator, principal: 'owner', resolveSessionEnv: async () => ({ environment_id: 'env-conc-att' }) });

    const chunks = [];
    const subOrder = [];
    const streamDone = (async () => {
      for await (const c of bridge.stream({ provider: 'studio:codex', model: 'm', sessionId: 'sess-ca', messages: [{ role: 'user', content: 'go' }] })) chunks.push(c);
    })();
    await bridgeReady;
    await new Promise(r => setImmediate(r));
    coordinator.subscribe(runId, ev => subOrder.push([ev.seq, ev.kind]));
    conn1.client.close();

    // Fresh conn2: two concurrent attaches (reqA last_seq=2, reqB last_seq=1).
    // Even if reqA resolves first while live exited(3) arrives, coordinator/bridge MUST receive [delta(2), exited(3)] in order!
    let releaseA, releaseB;
    const gateA = new Promise(resolve => { releaseA = resolve; });
    const gateB = new Promise(resolve => { releaseB = resolve; });
    let attachCount = 0;
    const conn2 = makeWiredClient({
      'agent.attach': async (params, pushEvent) => {
        attachCount += 1;
        const idx = attachCount;
        // Coordinator widens wireFromSeq to run.contiguous_seq (1) for both callers.
        assert.equal(params.last_seq, 1);
        if (idx === 1) {
          await gateA;
          return {
            run_id: runId, state: RunState.completed, last_seq: 3, truncated: false,
            events: [
              { run_id: runId, seq: 2, kind: 'assistant_delta', data: { delta: 'concurrent-attach-ok' } },
              { run_id: runId, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
            ],
          };
        }
        pushEvent({ run_id: runId, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
        await gateB;
        return {
          run_id: runId, state: RunState.completed, last_seq: 3, truncated: false,
          events: [
            { run_id: runId, seq: 2, kind: 'assistant_delta', data: { delta: 'concurrent-attach-ok' } },
            { run_id: runId, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
          ],
        };
      },
    });
    activeDaemon = conn2.client;
    const pA = coordinator.controlAgentRun('owner', { op_id: 'op-ca-a', run_id: runId, command: 'attach', last_seq: 2 });
    const pB = coordinator.controlAgentRun('owner', { op_id: 'op-ca-b', run_id: runId, command: 'attach', last_seq: 1 });
    await new Promise(r => setImmediate(r));
    releaseA();
    const resA = await pA;
    assert.deepEqual(resA.events.map(e => e.seq), [3], 'caller A requesting last_seq=2 gets only seq > 2');
    assert.deepEqual(subOrder, [], 'shared subscribers wait until overlapping attach B settles');

    releaseB();
    const resB = await pB;
    await streamDone;
    assert.deepEqual(resB.events.map(e => e.seq), [2, 3], 'caller B requesting last_seq=1 gets [2, 3]');
    assert.deepEqual(subOrder, [[2, 'assistant_delta'], [3, 'exited']]);
    assert.deepEqual(chunks.filter(c => c.type === 'text-delta').map(c => c.text), ['concurrent-attach-ok']);
    assert.equal(chunks.at(-1)?.reason?.kind, 'stop');
    conn2.client.close();
  });

  it('merges version-bounded native_session_id and model summary fields on truncated reconnect without letting stale summaries overwrite newer events (#4815065870)', async () => {
    const conn1 = makeWiredClient({
      'agent.start': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 1 }),
      'agent.attach': async params => ({
        run_id: params.run_id, state: RunState.running, last_seq: 1, truncated: false,
        events: [{ run_id: params.run_id, seq: 1, kind: 'started', data: { backend: 'claude-code', model: 'claude-3' } }],
      }),
    });
    let activeDaemon = conn1.client;
    const coordinator = new AgentRunCoordinator({ store: { audit() {} }, resolveEnv: async () => ({ daemon: activeDaemon, workdir: '/tmp/ws' }) });
    const dispatched = await coordinator.dispatchAgentRun('owner', {
      op_id: 'op-trunc-ns', environment_id: 'env-trunc-ns', session_id: 'sess-trunc-ns', backend: AgentBackend.claudeCode, model: 'claude-3', prompt: 'hi',
    });
    assert.equal(coordinator.get('owner', dispatched.run_id).native_session_id, undefined);
    conn1.client.close();

    // 1. Offline: native_session('native-42', seq=2) & model_switched('claude-4', 'high', seq=3) were evicted after 2200 lines!
    // Even if agent.attach omits native_session_id, agent.list summary still carries native-42 & claude-4 at last_seq=2202.
    const conn2 = makeWiredClient({
      'agent.list': async () => ({
        runs: [{
          run_id: dispatched.run_id, env_id: 'env-trunc-ns', state: RunState.running, last_seq: 2202,
          native_session_id: 'native-42', model: 'claude-4', reasoning_effort: 'high',
        }],
      }),
      'agent.attach': async params => ({
        run_id: params.run_id, state: RunState.running, last_seq: 2202, truncated: true,
        events: [{ run_id: params.run_id, seq: 2202, kind: 'stdout', data: { text: 'tail-line' } }],
      }),
    });
    activeDaemon = conn2.client;
    await coordinator.reconcileEnvironment('env-trunc-ns', conn2.client);
    const recovered = coordinator.get('owner', dispatched.run_id);
    assert.equal(recovered.native_session_id, 'native-42', 'truncated reconnect MUST recover native_session_id from list summary');
    assert.equal(recovered.model, 'claude-4', 'truncated reconnect MUST recover evicted model_switched from summary');
    assert.equal(recovered.reasoning_effort, 'high');

    // 2. Live native_session('native-99', seq=2203) arrives -> stale summary at last_seq=2202 MUST NOT clobber it!
    conn2.pushEvent({ run_id: dispatched.run_id, seq: 2203, kind: 'native_session', data: { session_id: 'native-99' } });
    assert.equal(coordinator.get('owner', dispatched.run_id).native_session_id, 'native-99');
    conn2.client.close();

    const conn3 = makeWiredClient({
      'agent.list': async () => ({
        runs: [{ run_id: dispatched.run_id, env_id: 'env-trunc-ns', state: RunState.running, last_seq: 2202, native_session_id: 'native-42' }],
      }),
      'agent.attach': async params => ({
        run_id: params.run_id, state: RunState.running, last_seq: 2202, truncated: true, native_session_id: 'native-42', events: [],
      }),
    });
    activeDaemon = conn3.client;
    await coordinator.reconcileEnvironment('env-trunc-ns', conn3.client);
    assert.equal(coordinator.get('owner', dispatched.run_id).native_session_id, 'native-99', 'stale summary (2202 < 2203) must NOT overwrite newer native-99');
    conn3.client.close();

    // 3. Newer attach snapshot (last_seq=2205) carrying native_session_id='native-100' DOES advance cleanly.
    const conn4 = makeWiredClient({
      'agent.list': async () => ({
        runs: [{ run_id: dispatched.run_id, env_id: 'env-trunc-ns', state: RunState.running, last_seq: 2205 }],
      }),
      'agent.attach': async params => ({
        run_id: params.run_id, state: RunState.running, last_seq: 2205, truncated: true, native_session_id: 'native-100', events: [],
      }),
    });
    activeDaemon = conn4.client;
    await coordinator.reconcileEnvironment('env-trunc-ns', conn4.client);
    assert.equal(coordinator.get('owner', dispatched.run_id).native_session_id, 'native-100');
    conn4.client.close();
  });

  it('rejects op_id reuse across mismatched run_id/command/params on completed, in-flight, uncertain, and dispatch branches (#4815065874)', async () => {
    let inputCalls = 0;
    let cancelCalls = 0;
    let startCalls = 0;
    let releaseSlowInput, releaseSlowStart;
    const slowInputGate = new Promise(resolve => { releaseSlowInput = resolve; });
    const slowStartGate = new Promise(resolve => { releaseSlowStart = resolve; });
    let holdNextInput = false;
    let holdNextStart = false;

    const conn = makeWiredClient({
      'agent.start': async params => {
        startCalls += 1;
        if (holdNextStart) { holdNextStart = false; await slowStartGate; }
        return { run_id: params.run_id, state: RunState.running, last_seq: 1 };
      },
      'agent.attach': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] }),
      'agent.input': async () => {
        inputCalls += 1;
        if (holdNextInput) { holdNextInput = false; await slowInputGate; }
        return { accepted: true };
      },
      'agent.cancel': async params => { cancelCalls += 1; return { run_id: params.run_id, state: RunState.interrupted }; },
    });
    let activeDaemon = conn.client;
    const coordinator = new AgentRunCoordinator({ store: { audit() {} }, resolveEnv: async () => ({ daemon: activeDaemon, workdir: '/tmp/ws' }) });

    const runA = await coordinator.dispatchAgentRun('owner', {
      op_id: 'op-disp-a', environment_id: 'env-idem', session_id: 'sess-a', backend: AgentBackend.codex, prompt: 'A', env: { K1: '1', K2: '2' },
    });
    const runB = await coordinator.dispatchAgentRun('owner', {
      op_id: 'op-disp-b', environment_id: 'env-idem', session_id: 'sess-b', backend: AgentBackend.codex, prompt: 'B',
    });

    // 1. Completed control branch: input on A, exact retry succeeds, reusing op_id to interrupt B or change text MUST throw idempotency-key-conflict!
    const inA1 = await coordinator.controlAgentRun('owner', { op_id: 'op-ctrl-1', run_id: runA.run_id, command: 'input', text: 'hello' });
    assert.equal(inA1.accepted, true);
    const inA2 = await coordinator.controlAgentRun('owner', { op_id: 'op-ctrl-1', run_id: runA.run_id, command: 'input', text: 'hello' });
    assert.equal(inA2.accepted, true);
    assert.equal(inputCalls, 1);

    await assert.rejects(
      () => coordinator.controlAgentRun('owner', { op_id: 'op-ctrl-1', run_id: runB.run_id, command: 'interrupt' }),
      err => err instanceof StudioError && err.code === 'idempotency-key-conflict',
    );
    await assert.rejects(
      () => coordinator.controlAgentRun('owner', { op_id: 'op-ctrl-1', run_id: runA.run_id, command: 'input', text: 'different' }),
      err => err instanceof StudioError && err.code === 'idempotency-key-conflict',
    );
    assert.equal(cancelCalls, 0);
    assert.equal(coordinator.get('owner', runB.run_id).state, RunState.running);

    // 2. In-flight control branch: pending input on A, reusing op_id for interrupt on B MUST throw idempotency-key-conflict while exact retry joins!
    holdNextInput = true;
    const pIn1 = coordinator.controlAgentRun('owner', { op_id: 'op-ctrl-inflight', run_id: runA.run_id, command: 'input', text: 'slow' });
    const pInSame = coordinator.controlAgentRun('owner', { op_id: 'op-ctrl-inflight', run_id: runA.run_id, command: 'input', text: 'slow' });
    await assert.rejects(
      () => coordinator.controlAgentRun('owner', { op_id: 'op-ctrl-inflight', run_id: runB.run_id, command: 'interrupt' }),
      err => err instanceof StudioError && err.code === 'idempotency-key-conflict',
    );
    releaseSlowInput();
    const [r1, r2] = await Promise.all([pIn1, pInSame]);
    assert.equal(r1.accepted, true);
    assert.equal(r2.accepted, true);
    assert.equal(inputCalls, 2);
    assert.equal(cancelCalls, 0);

    // 3. Uncertain control branch: post-send disconnect on A -> exact retry throws control-result-unknown, mismatched B interrupt throws idempotency-key-conflict!
    const dropConn = makeWiredClient({
      'agent.input': async () => { queueMicrotask(() => dropConn.client.close()); return new Promise(() => {}); },
    });
    activeDaemon = dropConn.client;
    await assert.rejects(
      () => coordinator.controlAgentRun('owner', { op_id: 'op-ctrl-uncertain', run_id: runA.run_id, command: 'input', text: 'maybe-sent' }),
      err => err instanceof StudioError && err.code === 'control-result-unknown',
    );
    activeDaemon = conn.client;
    await assert.rejects(
      () => coordinator.controlAgentRun('owner', { op_id: 'op-ctrl-uncertain', run_id: runA.run_id, command: 'input', text: 'maybe-sent' }),
      err => err instanceof StudioError && err.code === 'control-result-unknown',
    );
    await assert.rejects(
      () => coordinator.controlAgentRun('owner', { op_id: 'op-ctrl-uncertain', run_id: runB.run_id, command: 'interrupt' }),
      err => err instanceof StudioError && err.code === 'idempotency-key-conflict',
    );
    assert.equal(cancelCalls, 0);

    // 4. Dispatch branch (completed + in-flight + env key order invariance):
    const runARetry = await coordinator.dispatchAgentRun('owner', {
      op_id: 'op-disp-a', environment_id: 'env-idem', session_id: 'sess-a', backend: AgentBackend.codex, prompt: 'A', env: { K2: '2', K1: '1' },
    });
    assert.equal(runARetry.run_id, runA.run_id);
    assert.equal(startCalls, 2);
    await assert.rejects(
      () => coordinator.dispatchAgentRun('owner', { op_id: 'op-disp-a', environment_id: 'env-idem', session_id: 'sess-a', backend: AgentBackend.codex, prompt: 'DIFFERENT' }),
      err => err instanceof StudioError && err.code === 'idempotency-key-conflict',
    );

    holdNextStart = true;
    const pDisp = coordinator.dispatchAgentRun('owner', {
      op_id: 'op-disp-slow', environment_id: 'env-idem', session_id: 'sess-c', backend: AgentBackend.codex, prompt: 'C',
    });
    await assert.rejects(
      () => coordinator.dispatchAgentRun('owner', { op_id: 'op-disp-slow', environment_id: 'env-idem', session_id: 'sess-other', backend: AgentBackend.codex, prompt: 'D' }),
      err => err instanceof StudioError && err.code === 'idempotency-key-conflict',
    );
    releaseSlowStart();
    const runC = await pDisp;
    assert.equal(runC.state, RunState.running);
    assert.equal(startCalls, 3);
    conn.client.close();
  });
});
