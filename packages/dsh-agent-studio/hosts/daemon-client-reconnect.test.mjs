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

    // Listener must receive seq=3 (live), seq=2 (replayed missed), and seq=4 (replayed exited) — NEVER seq=1 and NEVER duplicate seq=3!
    const seqs = seenOnClient2.map(e => e.seq);
    assert.deepEqual([...seqs].sort((a, b) => a - b), [2, 3, 4], `expected exact-once replay of [2,3,4], got ${JSON.stringify(seqs)}`);
    assert.equal(seenOnClient2.filter(e => e.seq === 3).length, 1, 'live-overlap seq=3 must not be duplicated');
    assert.equal(seenOnClient2.find(e => e.kind === 'exited')?.data?.exit_code, 0);
    second.client.close();
  });
});
