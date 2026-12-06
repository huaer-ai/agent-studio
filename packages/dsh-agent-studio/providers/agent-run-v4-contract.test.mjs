// End-to-end contract regression tests for PR #3 review #6208238058 Findings 1, 2, 3, and 4:
// - #4814999928: manual controlAgentRun('attach') buffers live exited(3) until replay delta(2) arrives
// - #4814999933: duplicate approve (applied=false) never fabricates synthetic approval_seq skipping B(seq=3)
// - #4814999938: newer truncated snapshot with omitted pending_approval_id clears stale local approval A
// - #4814999944: pre-send unsent failure on already-closed DaemonClient remains retryable on healthy client
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { DshLlmBridgeAdapter } from '../cli/dsh-llm-bridge.mjs';
import { AgentBackend, StudioError } from '../store.mjs';

function makeWiredClient(handlers) {
  let deliver = null;
  let sentFrames = 0;
  const client = new DaemonClient({
    onLine(fn) { deliver = fn; },
    sendLine(raw) {
      sentFrames += 1;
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
    sentCount: () => sentFrames,
    pushEvent: ev => deliver(JSON.stringify({ jsonrpc: '2.0', method: 'agent.event', params: ev })),
  };
}

describe('AgentRun manual attach handoff, approval_seq authority, snapshot clear, and unsent retry (review #6208238058)', () => {
  it('manual controlAgentRun(attach) after disconnect buffers live exited(3) and delivers [delta(2), exited(3)] to bridge/subscribers while returning history (#4814999928)', async () => {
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
    const bridge = new DshLlmBridgeAdapter({ coordinator, principal: 'owner', resolveSessionEnv: async () => ({ environment_id: 'env-man-handoff' }) });

    const chunks = [];
    const subOrder = [];
    const streamDone = (async () => {
      for await (const c of bridge.stream({ provider: 'studio:codex', model: 'm', sessionId: 'sess-mh', messages: [{ role: 'user', content: 'go' }] })) chunks.push(c);
    })();
    await bridgeReady;
    await new Promise(r => setImmediate(r));
    coordinator.subscribe(runId, ev => subOrder.push([ev.seq, ev.kind]));
    conn1.client.close();

    // Fresh client2: recovery happens via MANUAL controlAgentRun('attach') (NOT reconcileEnvironment)!
    // Live exited(3) arrives BEFORE attach response returns offline assistant_delta(2)!
    const conn2 = makeWiredClient({
      'agent.attach': async (params, pushEvent) => {
        pushEvent({ run_id: runId, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
        return {
          run_id: runId, state: RunState.running, last_seq: 2, truncated: false,
          events: [
            { run_id: runId, seq: 1, kind: 'started', data: { backend: 'codex', model: 'm' } },
            { run_id: runId, seq: 2, kind: 'assistant_delta', data: { delta: 'manual-attach-text' } },
          ],
        };
      },
    });
    activeDaemon = conn2.client;
    const manualRes = await coordinator.controlAgentRun('owner', { op_id: 'op-man-rec', run_id: runId, command: 'attach', last_seq: 0 });
    await streamDone;

    assert.deepEqual(manualRes.events.map(e => e.seq), [1, 2], 'attach requester still receives full historical events');
    assert.deepEqual(subOrder, [[2, 'assistant_delta'], [3, 'exited']], 'subscribers MUST receive [2, 3] in order, never [3, 2]');
    assert.deepEqual(chunks.filter(c => c.type === 'text-delta').map(c => c.text), ['manual-attach-text']);
    assert.equal(chunks.at(-1)?.reason?.kind, 'stop');
    conn2.client.close();
  });

  it('does NOT advance approval_seq on duplicate approve (applied=false), preserving next real approval_request(B, seq=3) (#4814999933)', async () => {
    let approveCount = 0;
    const conn = makeWiredClient({
      'agent.start': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 0 }),
      'agent.attach': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 0, truncated: false, events: [] }),
      'agent.approve': async params => {
        approveCount += 1;
        return { run_id: params.run_id, approval_id: params.approval_id, decision: params.decision, applied: approveCount === 1 };
      },
    });
    const coordinator = new AgentRunCoordinator({ store: { audit() {} }, resolveEnv: async () => ({ daemon: conn.client, workdir: '/tmp/ws' }) });
    const dispatched = await coordinator.dispatchAgentRun('owner', {
      op_id: 'op-ap-dup', environment_id: 'env-ap-dup', session_id: 'sess-ap-dup', backend: AgentBackend.codex, prompt: 'approve flow',
    });

    // 1. Daemon emits approval_request(A, seq=1).
    conn.pushEvent({ run_id: dispatched.run_id, seq: 1, kind: 'approval_request', data: { approval_id: 'A' } });
    assert.equal(coordinator.get('owner', dispatched.run_id).pending_approval_id, 'A');

    // 2. UI approves A (applied=true), daemon emits approval_resolved(A, seq=2).
    const uiRes = await coordinator.controlAgentRun('owner', { op_id: 'op-ui-a', run_id: dispatched.run_id, command: 'approve', approval_id: 'A', decision: 'allow' });
    assert.equal(uiRes.applied, true);
    conn.pushEvent({ run_id: dispatched.run_id, seq: 2, kind: 'approval_resolved', data: { approval_id: 'A', decision: 'allow' } });
    assert.equal(coordinator.get('owner', dispatched.run_id).pending_approval_id, null);

    // 3. CLI submits duplicate approve for A with different op_id -> daemon returns applied=false, NO event emitted!
    const cliRes = await coordinator.controlAgentRun('owner', { op_id: 'op-cli-a', run_id: dispatched.run_id, command: 'approve', approval_id: 'A', decision: 'allow' });
    assert.equal(cliRes.applied, false);
    assert.equal(coordinator.runs.get(dispatched.run_id).approval_seq, 2, 'no-op approve must NOT fabricate approval_seq > 2');

    // 4. Next real approval_request(B, seq=3) arrives -> MUST be accepted (NOT dropped)!
    conn.pushEvent({ run_id: dispatched.run_id, seq: 3, kind: 'approval_request', data: { approval_id: 'B' } });
    assert.equal(coordinator.get('owner', dispatched.run_id).pending_approval_id, 'B');
    assert.equal(coordinator.runs.get(dispatched.run_id).approval_seq, 3);
    conn.client.close();
  });

  it('clears stale local pending_approval_id when newer truncated snapshot omits pending_approval_id, while ignoring stale snapshots (#4814999938)', async () => {
    const conn1 = makeWiredClient({
      'agent.start': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 1 }),
      'agent.attach': async params => ({
        run_id: params.run_id, state: RunState.running, last_seq: 1, pending_approval_id: 'A', truncated: false,
        events: [{ run_id: params.run_id, seq: 1, kind: 'approval_request', data: { approval_id: 'A' } }],
      }),
    });
    let activeDaemon = conn1.client;
    const coordinator = new AgentRunCoordinator({ store: { audit() {} }, resolveEnv: async () => ({ daemon: activeDaemon, workdir: '/tmp/ws' }) });
    const dispatched = await coordinator.dispatchAgentRun('owner', {
      op_id: 'op-trunc-ap', environment_id: 'env-trunc-ap', session_id: 'sess-trunc-ap', backend: AgentBackend.codex, prompt: 'trunc ap',
    });
    assert.equal(coordinator.get('owner', dispatched.run_id).pending_approval_id, 'A');
    conn1.client.close();

    // Offline: A was resolved at seq=2 and evicted by 3000 subsequent events; Go omitempty omits pending_approval_id!
    const conn2 = makeWiredClient({
      'agent.list': async () => ({ runs: [{ run_id: dispatched.run_id, env_id: 'env-trunc-ap', state: RunState.running, last_seq: 3005 }] }),
      'agent.attach': async params => ({
        run_id: params.run_id, state: RunState.running, last_seq: 3005, truncated: true,
        events: [{ run_id: params.run_id, seq: 3005, kind: 'stdout', data: { text: 'continued-after-approval' } }],
      }),
    });
    activeDaemon = conn2.client;
    await coordinator.reconcileEnvironment('env-trunc-ap', conn2.client);
    assert.equal(coordinator.get('owner', dispatched.run_id).pending_approval_id, null, 'newer truncated snapshot omitting pending_approval_id MUST clear A');
    assert.equal(coordinator.runs.get(dispatched.run_id).approval_seq, 3005);

    // An older stale snapshot (last_seq=1, pending_approval_id='A') must STILL be ignored!
    const conn3 = makeWiredClient({
      'agent.list': async () => ({ runs: [{ run_id: dispatched.run_id, env_id: 'env-trunc-ap', state: RunState.running, last_seq: 1 }] }),
      'agent.attach': async params => ({
        run_id: params.run_id, state: RunState.running, last_seq: 1, pending_approval_id: 'A', truncated: false, events: [],
      }),
    });
    activeDaemon = conn3.client;
    await coordinator.reconcileEnvironment('env-trunc-ap', conn3.client);
    assert.equal(coordinator.get('owner', dispatched.run_id).pending_approval_id, null, 'stale snapshot must NOT resurrect cleared A');
    conn2.client.close();
    conn3.client.close();
  });

  it('allows retrying same op_id on healthy client after already-closed DaemonClient fails pre-send with 0 frames written (#4814999944)', async () => {
    const connOpen = makeWiredClient({
      'agent.start': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 1 }),
      'agent.attach': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] }),
      'agent.input': async () => ({ accepted: true }),
    });
    let activeDaemon = connOpen.client;
    const coordinator = new AgentRunCoordinator({ store: { audit() {} }, resolveEnv: async () => ({ daemon: activeDaemon, workdir: '/tmp/ws' }) });
    const dispatched = await coordinator.dispatchAgentRun('owner', {
      op_id: 'op-unsent-run', environment_id: 'env-unsent', session_id: 'sess-unsent', backend: AgentBackend.codex, prompt: 'go',
    });

    // 1. Switch to an ALREADY closed real DaemonClient -> 0 frames sent, throws daemon-disconnected (unsent=true), NOT control-result-unknown!
    const connClosed = makeWiredClient({ 'agent.input': async () => ({ accepted: true }) });
    connClosed.client.close();
    activeDaemon = connClosed.client;
    await assert.rejects(
      () => coordinator.controlAgentRun('owner', { op_id: 'op-retry-unsent', run_id: dispatched.run_id, command: 'input', text: 'hello\n' }),
      err => err instanceof StudioError && err.code === 'daemon-disconnected' && err.unsent === true,
    );
    assert.equal(connClosed.sentCount(), 0, 'closed client must write 0 frames');

    // 2. Switch to healthy real DaemonClient -> retrying the EXACT SAME op_id succeeds!
    const connHealthy = makeWiredClient({ 'agent.input': async () => ({ accepted: true }) });
    activeDaemon = connHealthy.client;
    const res = await coordinator.controlAgentRun('owner', { op_id: 'op-retry-unsent', run_id: dispatched.run_id, command: 'input', text: 'hello\n' });
    assert.equal(res.accepted, true);
    assert.equal(connHealthy.sentCount(), 1, 'healthy client must send the retried input exactly once');

    // 3. Same guarantee for dispatchAgentRun on an already-closed DaemonClient -> retry on healthy client succeeds!
    activeDaemon = connClosed.client;
    await assert.rejects(
      () => coordinator.dispatchAgentRun('owner', { op_id: 'op-disp-unsent', environment_id: 'env-unsent', session_id: 'sess-u2', backend: AgentBackend.codex, prompt: 'retry me' }),
      err => err instanceof StudioError && err.code === 'daemon-disconnected' && err.unsent === true,
    );
    assert.equal(connClosed.sentCount(), 0);
    activeDaemon = connOpen.client;
    const retried = await coordinator.dispatchAgentRun('owner', { op_id: 'op-disp-unsent', environment_id: 'env-unsent', session_id: 'sess-u2', backend: AgentBackend.codex, prompt: 'retry me' });
    assert.equal(retried.state, RunState.running);

    connOpen.client.close();
    connHealthy.client.close();
  });
});
