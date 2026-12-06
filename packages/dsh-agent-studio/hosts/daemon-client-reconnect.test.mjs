// Regression tests for DaemonClient.attachActiveRuns replay forwarding & live/replay dedupe
// across two distinct DaemonClient instances (PR #3 review #6207873308 Finding 4 / #4814732294).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DaemonClient } from './daemon-client.mjs';
import { RunState } from '../router/agent-run.mjs';

function makeMockDaemonClient(handlers) {
  let deliver = null;
  const client = new DaemonClient({
    onLine(fn) { deliver = fn; },
    sendLine(raw) {
      const req = JSON.parse(raw);
      queueMicrotask(async () => {
        const result = await handlers[req.method](req.params, payload => deliver(JSON.stringify(payload)));
        deliver(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }));
      });
    },
  });
  return { client, pushNotification: (method, params) => deliver(JSON.stringify({ jsonrpc: '2.0', method, params })) };
}

describe('DaemonClient attachActiveRuns reconnect replay forwarding (review #6207873308 Finding 4)', () => {
  it('forwards missed replay events (seq > fromSeq) to onEvent listeners on a fresh reconnected DaemonClient without duplicating live overlap', async () => {
    // 1. First client sees seq=1 before disconnecting.
    const seenOnClient1 = [];
    const first = makeMockDaemonClient({
      'agent.list': async () => ({ runs: [{ run_id: 'run-r1', env_id: 'env-r1', state: RunState.running, last_seq: 1 }] }),
    });
    first.client.onEvent(ev => seenOnClient1.push(ev));
    first.pushNotification('agent.event', { run_id: 'run-r1', seq: 1, kind: 'stdout', data: { text: 'before-drop' } });
    assert.equal(first.client.lastSeqOf('run-r1'), 1);
    assert.equal(seenOnClient1.length, 1);
    first.client.close();

    // 2. Fresh second DaemonClient reconnects with empty lastSeqByRun, passes fromSeqByRun={run-r1: 1},
    // receives live seq=3 during attach RPC AND replay [seq=2, seq=3, seq=4(exited)].
    const seenOnClient2 = [];
    let attachRequestedFromSeq = null;
    const second = makeMockDaemonClient({
      'agent.list': async () => ({ runs: [{ run_id: 'run-r1', env_id: 'env-r1', state: RunState.completed, last_seq: 4 }] }),
      'agent.attach': async (params, push) => {
        attachRequestedFromSeq = params.last_seq;
        // Simulate live push arriving concurrently with attach response for seq=3.
        push({ jsonrpc: '2.0', method: 'agent.event', params: { run_id: 'run-r1', seq: 3, kind: 'stdout', data: { text: 'live-overlap' } } });
        return {
          run_id: params.run_id,
          state: RunState.completed,
          last_seq: 4,
          truncated: false,
          events: [
            { run_id: 'run-r1', seq: 1, kind: 'stdout', data: { text: 'before-drop' } },
            { run_id: 'run-r1', seq: 2, kind: 'stdout', data: { text: 'during-drop' } },
            { run_id: 'run-r1', seq: 3, kind: 'stdout', data: { text: 'live-overlap' } },
            { run_id: 'run-r1', seq: 4, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
          ],
        };
      },
    });
    second.client.onEvent(ev => seenOnClient2.push(ev));

    const replayed = await second.client.attachActiveRuns('env-r1', { fromSeqByRun: new Map([['run-r1', 1]]) });
    assert.equal(attachRequestedFromSeq, 1);
    assert.equal(replayed.length, 1);
    assert.equal(second.client.lastSeqOf('run-r1'), 4);

    // Listener must receive [2, 3, 4] in STRICT ascending seq order (replay BEFORE concurrent live seq=3), never [3, 2, 4]!
    const seqs = seenOnClient2.map(e => e.seq);
    assert.deepEqual(seqs, [2, 3, 4], `expected strict monotonic replay+live order [2,3,4], got ${JSON.stringify(seqs)}`);
    assert.equal(seenOnClient2.filter(e => e.seq === 3).length, 1, 'live-overlap seq=3 must not be duplicated');
    assert.equal(seenOnClient2.find(e => e.kind === 'exited')?.data?.exit_code, 0);
    second.client.close();
  });

  it('buffers live exited(seq=3) arriving before attach response carrying assistant_delta(seq=2) and emits [2, 3] in order (#4814861605)', async () => {
    const delivered = [];
    const client = makeMockDaemonClient({
      'agent.list': async () => ({ runs: [{ run_id: 'run-ord', env_id: 'env-ord', state: RunState.running, last_seq: 2 }] }),
      'agent.attach': async (params, push) => {
        // Live exited(seq=3) arrives on wire BEFORE attach response carries offline assistant_delta(seq=2)!
        push({ jsonrpc: '2.0', method: 'agent.event', params: { run_id: 'run-ord', seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } } });
        return {
          run_id: params.run_id,
          state: RunState.running,
          last_seq: 2,
          truncated: false,
          events: [
            { run_id: 'run-ord', seq: 2, kind: 'assistant_delta', data: { delta: 'final-text' } },
          ],
        };
      },
    });
    client.client.onEvent(ev => delivered.push(ev));
    await client.client.attachActiveRuns('env-ord', { fromSeqByRun: new Map([['run-ord', 1]]) });

    assert.deepEqual(delivered.map(e => [e.seq, e.kind]), [[2, 'assistant_delta'], [3, 'exited']]);
    client.client.close();
  });

  it('does NOT flush unmerged live exited(seq=3) when reconnect attach drops before returning seq=2; next reconnect replays [2, 3] (#4814950141)', async () => {
    const delivered = [];
    const clientDrop = makeMockDaemonClient({
      'agent.list': async () => ({ runs: [{ run_id: 'run-gap', env_id: 'env-gap', state: RunState.running, last_seq: 2 }] }),
      'agent.attach': async (_params, push) => {
        // Live exited(seq=3) arrives while attach is in flight, then connection drops before attach returns seq=2!
        push({ jsonrpc: '2.0', method: 'agent.event', params: { run_id: 'run-gap', seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } } });
        queueMicrotask(() => clientDrop.client.close());
        return new Promise(() => {});
      },
    });
    clientDrop.client.onEvent(ev => delivered.push(ev));

    await assert.rejects(
      () => clientDrop.client.attachActiveRuns('env-gap', { fromSeqByRun: new Map([['run-gap', 1]]) }),
      err => err.code === 'daemon-disconnected',
    );
    assert.deepEqual(delivered, [], 'must NOT deliver unmerged live exited(3) when attach failed before gap seq=2 arrived');
    assert.equal(clientDrop.client.lastSeqOf('run-gap'), 0, 'failed reconnect must not advance lastSeqByRun past missing gap');

    // Subsequent reconnect succeeds from seq=1 and delivers [2 (assistant_delta), 3 (exited)] in strict order!
    const clientRecover = makeMockDaemonClient({
      'agent.list': async () => ({ runs: [{ run_id: 'run-gap', env_id: 'env-gap', state: RunState.completed, last_seq: 3 }] }),
      'agent.attach': async params => {
        assert.equal(params.last_seq, 1);
        return {
          run_id: params.run_id,
          state: RunState.completed,
          last_seq: 3,
          truncated: false,
          events: [
            { run_id: 'run-gap', seq: 2, kind: 'assistant_delta', data: { delta: 'recovered-text' } },
            { run_id: 'run-gap', seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
          ],
        };
      },
    });
    clientRecover.client.onEvent(ev => delivered.push(ev));
    await clientRecover.client.attachActiveRuns('env-gap', { fromSeqByRun: new Map([['run-gap', 1]]) });
    assert.deepEqual(delivered.map(e => [e.seq, e.kind]), [[2, 'assistant_delta'], [3, 'exited']]);
    clientRecover.client.close();
  });

  it('distinguishes pre-send unsent errors on closed client from post-send disconnects (#4814999944)', async () => {
    let framesSent = 0;
    const closedClient = new DaemonClient({
      onLine() {},
      sendLine() { framesSent += 1; },
    });
    closedClient.close();
    await assert.rejects(
      () => closedClient.sendInput({ run_id: 'r1', text: 'hi' }),
      err => err.code === 'daemon-disconnected' && err.unsent === true && err.sent !== true,
    );
    assert.equal(framesSent, 0);

    let openFrames = 0;
    const postDropClient = new DaemonClient({
      onLine() {},
      sendLine() { openFrames += 1; queueMicrotask(() => postDropClient.close()); },
    });
    await assert.rejects(
      () => postDropClient.sendInput({ run_id: 'r1', text: 'hi' }),
      err => err.code === 'daemon-disconnected' && err.sent === true && err.unsent !== true,
    );
    assert.equal(openFrames, 1);
  });
});
