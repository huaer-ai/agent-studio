// Regression tests for DshLlmBridgeAdapter abort handling before, during, and after dispatchAgentRun
// (PR #3 review #6205229452 Finding 1 / #4812719516).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';
import { RunState } from '../router/agent-run.mjs';

function makeDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('DshLlmBridgeAdapter abort before/during/after dispatch (review #6205229452)', () => {
  it('short-circuits without calling dispatchAgentRun when signal is already aborted', async () => {
    let dispatchCalls = 0;
    let controlCalls = 0;
    const adapter = new DshLlmBridgeAdapter({
      principal: 'owner',
      coordinator: {
        async dispatchAgentRun() { dispatchCalls += 1; return { run_id: 'r-never' }; },
        async controlAgentRun() { controlCalls += 1; return {}; },
        subscribe() { return () => {}; },
        activeForSession() { return undefined; },
        get() { return {}; },
      },
      resolveSessionEnv: async () => ({ environment_id: 'env-1' }),
    });

    const ac = new AbortController();
    ac.abort();
    const chunks = [];
    for await (const chunk of adapter.stream({
      provider: 'studio:codex',
      model: 'gpt-5-codex',
      sessionId: 's-pre-abort',
      messages: [{ role: 'user', content: 'hi' }],
      signal: ac.signal,
    })) {
      chunks.push(chunk);
    }

    assert.equal(dispatchCalls, 0);
    assert.equal(controlCalls, 0);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].type, 'finish');
    assert.equal(chunks[0].reason.kind, 'aborted');
  });

  it('interrupts remote run exactly once when signal aborts while dispatchAgentRun is still pending', async () => {
    const dispatchGate = makeDeferred();
    const controlCalls = [];
    const adapter = new DshLlmBridgeAdapter({
      principal: 'owner',
      coordinator: {
        async dispatchAgentRun() { return dispatchGate.promise; },
        async controlAgentRun(_principal, params) {
          controlCalls.push(params);
          return { run: { run_id: params.run_id, state: RunState.interrupted }, interrupted: true, events: [] };
        },
        subscribe() { return () => {}; },
        activeForSession() { return undefined; },
        get() { return { state: RunState.interrupted }; },
      },
      resolveSessionEnv: async () => ({ environment_id: 'env-1' }),
    });

    const ac = new AbortController();
    const iter = adapter.stream({
      provider: 'studio:codex',
      model: 'gpt-5-codex',
      sessionId: 's-mid-abort',
      messages: [{ role: 'user', content: 'run long task' }],
      signal: ac.signal,
    });
    const firstChunkPromise = iter.next();
    await new Promise(r => setImmediate(r));

    // User aborts WHILE dispatchAgentRun is still awaiting daemon start!
    ac.abort();
    dispatchGate.resolve({ run_id: 'run-mid-1', state: RunState.running });

    const first = await firstChunkPromise;
    assert.equal(first.done, false);
    assert.equal(first.value.type, 'finish');
    assert.equal(first.value.reason.kind, 'aborted');
    const second = await iter.next();
    assert.equal(second.done, true);

    const interrupts = controlCalls.filter(c => c.command === 'interrupt');
    const attaches = controlCalls.filter(c => c.command === 'attach');
    assert.equal(interrupts.length, 1, `expected exactly 1 interrupt, got ${JSON.stringify(controlCalls)}`);
    assert.equal(interrupts[0].run_id, 'run-mid-1');
    assert.equal(attaches.length, 0, 'aborted turn must not leak an attach without interrupting');
  });

  it('interrupts remote run exactly once when signal aborts during active streaming', async () => {
    let listener = null;
    const controlCalls = [];
    const adapter = new DshLlmBridgeAdapter({
      principal: 'owner',
      coordinator: {
        async dispatchAgentRun() { return { run_id: 'run-live-1', state: RunState.running }; },
        async controlAgentRun(_principal, params) {
          controlCalls.push(params);
          if (params.command === 'attach') {
            return { run: { run_id: params.run_id, state: RunState.running }, events: [], truncated: false };
          }
          if (params.command === 'interrupt') {
            queueMicrotask(() => listener?.({ seq: 2, kind: 'exited', data: { state: RunState.interrupted, exit_code: -1 } }));
            return { run: { run_id: params.run_id, state: RunState.interrupted }, interrupted: true };
          }
          return {};
        },
        subscribe(_runId, fn) { listener = fn; return () => { listener = null; }; },
        activeForSession() { return undefined; },
        get() { return { state: RunState.interrupted }; },
      },
      resolveSessionEnv: async () => ({ environment_id: 'env-1' }),
    });

    const ac = new AbortController();
    const chunks = [];
    const consume = (async () => {
      for await (const chunk of adapter.stream({
        provider: 'studio:codex',
        model: 'gpt-5-codex',
        sessionId: 's-live-abort',
        messages: [{ role: 'user', content: 'stream' }],
        signal: ac.signal,
      })) {
        chunks.push(chunk);
      }
    })();
    await new Promise(r => setImmediate(r));
    ac.abort();
    await consume;

    const interrupts = controlCalls.filter(c => c.command === 'interrupt');
    assert.equal(interrupts.length, 1);
    assert.equal(interrupts[0].run_id, 'run-live-1');
    assert.equal(chunks.at(-1)?.type, 'finish');
    assert.equal(chunks.at(-1)?.reason.kind, 'aborted');
  });

  it('cancels newly registered active run immediately on mid-dispatch abort and handles run-canceled-during-startup cleanly', async () => {
    const startGate = makeDeferred();
    let activeRun = undefined;
    const controlCalls = [];
    const adapter = new DshLlmBridgeAdapter({
      principal: 'owner',
      coordinator: {
        async dispatchAgentRun() {
          activeRun = { id: 'run-early-1' };
          return startGate.promise;
        },
        async controlAgentRun(_principal, params) {
          controlCalls.push(params);
          startGate.reject(Object.assign(new Error('run-canceled-during-startup'), { code: 'run-canceled-during-startup' }));
          return { run: { run_id: params.run_id, state: RunState.interrupted }, interrupted: true };
        },
        subscribe() { return () => {}; },
        activeForSession() { return activeRun; },
        get() { return { state: RunState.interrupted }; },
      },
      resolveSessionEnv: async () => ({ environment_id: 'env-1' }),
    });

    const ac = new AbortController();
    const iter = adapter.stream({
      provider: 'studio:codex',
      model: 'gpt-5-codex',
      sessionId: 's-early-abort',
      messages: [{ role: 'user', content: 'slow docker' }],
      signal: ac.signal,
    });
    const nextP = iter.next();
    await new Promise(r => setImmediate(r));
    ac.abort();

    const first = await nextP;
    assert.equal(first.done, false);
    assert.equal(first.value.type, 'finish');
    assert.equal(first.value.reason.kind, 'aborted');
    assert.equal(controlCalls.filter(c => c.command === 'interrupt').length, 1);
    assert.equal(controlCalls[0].run_id, 'run-early-1');
  });
});
