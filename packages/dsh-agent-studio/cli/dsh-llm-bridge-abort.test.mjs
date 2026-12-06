// Regression tests for DshLlmBridgeAdapter abort handling before, during, and after dispatchAgentRun
// (PR #3 review #6205229452 Finding 1 / #4812719516).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';
import { RunState } from '../router/agent-run.mjs';
import { StudioError } from '../store.mjs';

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

  it('cancels newly registered active run immediately via onRunRegistered on mid-dispatch abort and handles run-canceled-during-startup cleanly', async () => {
    const startGate = makeDeferred();
    const controlCalls = [];
    const adapter = new DshLlmBridgeAdapter({
      principal: 'owner',
      coordinator: {
        async dispatchAgentRun(_principal, params) {
          params.onRunRegistered?.('run-early-1');
          return startGate.promise;
        },
        async controlAgentRun(_principal, params) {
          controlCalls.push(params);
          startGate.reject(Object.assign(new Error('run-canceled-during-startup'), { code: 'run-canceled-during-startup' }));
          return { run: { run_id: params.run_id, state: RunState.interrupted }, interrupted: true };
        },
        subscribe() { return () => {}; },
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

  it('aborting turn A during concurrent turns A & B on same sessionId cancels ONLY run A (review #6207873308 Finding 1)', async () => {
    const gateA = makeDeferred();
    const gateB = makeDeferred();
    const listeners = new Map();
    const controlCalls = [];
    let latestActive = null;
    const adapter = new DshLlmBridgeAdapter({
      principal: 'owner',
      coordinator: {
        async dispatchAgentRun(_principal, params) {
          const isA = params.prompt === 'turn-A';
          const id = isA ? 'run-same-sess-A' : 'run-same-sess-B';
          latestActive = { id };
          params.onRunRegistered?.(id);
          return isA ? gateA.promise : gateB.promise;
        },
        async controlAgentRun(_principal, params) {
          controlCalls.push(params);
          if (params.command === 'interrupt') {
            if (params.run_id === 'run-same-sess-A') {
              gateA.reject(new StudioError('run-canceled-during-startup', 'canceled A'));
            }
            return { run: { run_id: params.run_id, state: RunState.interrupted }, interrupted: true };
          }
          if (params.command === 'attach') {
            return {
              run: { run_id: params.run_id, state: RunState.completed, exit_code: 0 },
              events: [
                { seq: 1, kind: 'assistant_delta', data: { delta: 'ok-from-B' } },
                { seq: 2, kind: 'exited', data: { state: RunState.completed, exit_code: 0 } },
              ],
              truncated: false,
            };
          }
          return {};
        },
        subscribe(runId, fn) { listeners.set(runId, fn); return () => listeners.delete(runId); },
        // Deliberately points to B to prove bridge never uses activeForSession to guess cancel target!
        activeForSession() { return latestActive; },
        get(_p, runId) { return { run_id: runId, state: RunState.completed }; },
      },
      resolveSessionEnv: async () => ({ environment_id: 'env-1' }),
    });

    const acA = new AbortController();
    const acB = new AbortController();
    const streamA = (async () => {
      const out = [];
      for await (const c of adapter.stream({ provider: 'studio:codex', model: 'gpt-5-codex', sessionId: 's-shared', messages: [{ role: 'user', content: 'turn-A' }], signal: acA.signal })) out.push(c);
      return out;
    })();
    const streamB = (async () => {
      const out = [];
      for await (const c of adapter.stream({ provider: 'studio:codex', model: 'gpt-5-codex', sessionId: 's-shared', messages: [{ role: 'user', content: 'turn-B' }], signal: acB.signal })) out.push(c);
      return out;
    })();

    await new Promise(r => setImmediate(r));
    assert.equal(latestActive?.id, 'run-same-sess-B');

    // Abort A while both A and B are pending dispatch on the exact same sessionId!
    acA.abort();
    const chunksA = await streamA;
    assert.equal(chunksA.at(-1)?.reason?.kind, 'aborted');

    gateB.resolve({ run_id: 'run-same-sess-B', state: RunState.running });
    const chunksB = await streamB;
    assert.equal(chunksB.at(-1)?.reason?.kind, 'stop');
    assert.ok(chunksB.some(c => c.type === 'text-delta' && c.text === 'ok-from-B'));

    const interrupts = controlCalls.filter(c => c.command === 'interrupt');
    assert.equal(interrupts.length, 1);
    assert.equal(interrupts[0].run_id, 'run-same-sess-A', 'must cancel A deterministically, NEVER B');
  });

  it('retries unconfirmed mid-dispatch interrupt with same op_id and surfaces ABORT_UNCONFIRMED on persistent failure (review #6207873308 Finding 2)', async () => {
    // 1. Transient first failure -> post-dispatch retry with same stable op_id succeeds -> aborted!
    const dispatchGate = makeDeferred();
    const retryCalls = [];
    const adapterRetry = new DshLlmBridgeAdapter({
      principal: 'owner',
      coordinator: {
        async dispatchAgentRun(_p, params) {
          params.onRunRegistered?.('run-retry-1');
          return dispatchGate.promise;
        },
        async controlAgentRun(_p, params) {
          retryCalls.push(params);
          if (retryCalls.length === 1) throw new StudioError('daemon-disconnected', 'transient drop');
          return { run: { run_id: params.run_id, state: RunState.interrupted }, interrupted: true };
        },
        subscribe() { return () => {}; },
        get() { return { state: RunState.interrupted }; },
      },
      resolveSessionEnv: async () => ({ environment_id: 'env-1' }),
    });

    const ac1 = new AbortController();
    const iter1 = adapterRetry.stream({ provider: 'studio:codex', model: 'gpt-5-codex', sessionId: 's-retry', messages: [{ role: 'user', content: 'hi' }], signal: ac1.signal });
    const next1 = iter1.next();
    await new Promise(r => setImmediate(r));
    ac1.abort();
    await new Promise(r => setImmediate(r));
    assert.equal(retryCalls.length, 1, 'initial mid-dispatch interrupt attempted');
    dispatchGate.resolve({ run_id: 'run-retry-1', state: RunState.running });
    const fin1 = await next1;
    assert.equal(fin1.value.type, 'finish');
    assert.equal(fin1.value.reason.kind, 'aborted');
    assert.equal(retryCalls.length, 2, 'must retry interrupt once dispatch succeeds after transient drop');
    assert.equal(retryCalls[0].op_id, 'abort:run-retry-1');
    assert.equal(retryCalls[1].op_id, retryCalls[0].op_id, 'retry must reuse stable deterministic op_id');

    // 2. Persistent failure -> MUST yield explicit ABORT_UNCONFIRMED error instead of false aborted!
    const failGate = makeDeferred();
    const failCalls = [];
    const adapterFail = new DshLlmBridgeAdapter({
      principal: 'owner',
      coordinator: {
        async dispatchAgentRun(_p, params) {
          params.onRunRegistered?.('run-fail-abort');
          return failGate.promise;
        },
        async controlAgentRun(_p, params) {
          failCalls.push(params);
          throw new StudioError('daemon-disconnected', 'still offline');
        },
        subscribe() { return () => {}; },
        get() { return { state: RunState.running }; },
      },
      resolveSessionEnv: async () => ({ environment_id: 'env-1' }),
    });

    const ac2 = new AbortController();
    const iter2 = adapterFail.stream({ provider: 'studio:codex', model: 'gpt-5-codex', sessionId: 's-fail-abort', messages: [{ role: 'user', content: 'hi' }], signal: ac2.signal });
    const next2 = iter2.next();
    await new Promise(r => setImmediate(r));
    ac2.abort();
    await new Promise(r => setImmediate(r));
    failGate.resolve({ run_id: 'run-fail-abort', state: RunState.running });
    const fin2 = await next2;
    assert.equal(fin2.value.type, 'finish');
    assert.equal(fin2.value.reason.kind, 'error');
    assert.equal(fin2.value.reason.failure.code, 'ABORT_UNCONFIRMED');
    assert.equal(failCalls.length, 2);

    // 3. Live-streaming interrupt RPC failure -> MUST immediately yield ABORT_UNCONFIRMED (never hang or lie aborted)!
    const adapterLiveFail = new DshLlmBridgeAdapter({
      principal: 'owner',
      coordinator: {
        async dispatchAgentRun() { return { run_id: 'run-live-fail', state: RunState.running }; },
        async controlAgentRun(_p, params) {
          if (params.command === 'attach') return { run: { run_id: params.run_id, state: RunState.running }, events: [], truncated: false };
          throw new StudioError('daemon-disconnected', 'lost link on interrupt');
        },
        subscribe() { return () => {}; },
        get() { return { state: RunState.running }; },
      },
      resolveSessionEnv: async () => ({ environment_id: 'env-1' }),
    });
    const ac3 = new AbortController();
    const chunks3 = [];
    const run3 = (async () => {
      for await (const c of adapterLiveFail.stream({ provider: 'studio:codex', model: 'gpt-5-codex', sessionId: 's-live-fail', messages: [{ role: 'user', content: 'stream' }], signal: ac3.signal })) chunks3.push(c);
    })();
    await new Promise(r => setImmediate(r));
    ac3.abort();
    await run3;
    assert.equal(chunks3.at(-1)?.type, 'finish');
    assert.equal(chunks3.at(-1)?.reason.kind, 'error');
    assert.equal(chunks3.at(-1)?.reason.failure.code, 'ABORT_UNCONFIRMED');
  });

  it('honors authoritative completed/failed state from idempotent interrupt RPC and replays full text on completed (#4814861614, #4814950154)', async () => {
    for (const tc of [
      { state: RunState.completed, wantKind: 'stop', wantText: 'completed-answer-body' },
      { state: RunState.failed, wantKind: 'error', wantCode: 'PROVIDER_ERROR' },
    ]) {
      const gate = makeDeferred();
      const commands = [];
      const adapter = new DshLlmBridgeAdapter({
        principal: 'owner',
        coordinator: {
          async dispatchAgentRun(_p, params) { params.onRunRegistered?.(`run-auth-${tc.state}`); return gate.promise; },
          async controlAgentRun(_p, params) {
            commands.push(params.command);
            if (params.command === 'attach') {
              return {
                run: { run_id: params.run_id, state: RunState.completed, exit_code: 0 },
                events: [
                  { seq: 1, kind: 'assistant_delta', data: { delta: 'completed-answer-body' } },
                  { seq: 2, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
                ],
                truncated: false,
              };
            }
            return { run: { run_id: params.run_id, state: tc.state, error: tc.state === RunState.failed ? 'boom' : null }, state: tc.state, interrupted: false };
          },
          subscribe() { return () => {}; },
          get(_p, run_id) { return { run_id, state: tc.state }; },
        },
        resolveSessionEnv: async () => ({ environment_id: 'env-1' }),
      });

      const ac = new AbortController();
      const chunks = [];
      const done = (async () => {
        for await (const c of adapter.stream({ provider: 'studio:codex', model: 'm', sessionId: `s-auth-${tc.state}`, messages: [{ role: 'user', content: 'hi' }], signal: ac.signal })) {
          chunks.push(c);
        }
      })();
      await new Promise(r => setImmediate(r));
      ac.abort();
      gate.resolve({ run_id: `run-auth-${tc.state}`, state: RunState.running });
      await done;

      assert.equal(chunks.at(-1)?.type, 'finish');
      assert.equal(chunks.at(-1)?.reason.kind, tc.wantKind);
      if (tc.wantText) {
        assert.ok(commands.includes('attach'), 'completed run must replay body via attach instead of yielding empty finish');
        assert.deepEqual(chunks.filter(c => c.type === 'text-delta').map(c => c.text), [tc.wantText]);
      }
      if (tc.wantCode) assert.equal(chunks.at(-1)?.reason.failure.code, tc.wantCode);
    }
  });
});
