// Regression tests for PR #3 review #6201500186 Findings 3 (next-turn bridge dispatch effort after stale RPC / unapplied)
// and 4 (DshLlmBridgeAdapter out-of-order live seq delivery never drops text or duplicates).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AgentBackend } from '../store.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { switchSessionModel } from './orchestrator-tools.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';

describe('DshLlmBridgeAdapter next-turn effort fidelity & out-of-order live seq resilience', () => {
  it('never refills stale or unapplied reasoning_effort into next-turn bridge dispatch (Finding 3)', async () => {
    const listeners = new Set();
    const dispatches = [];
    const daemon = {
      onEvent(fn) { listeners.add(fn); },
      async startAgent(params) {
        dispatches.push(params);
        return { run_id: params.run_id, backend: params.backend, model: params.model || 'oaic/a', reasoning_effort: '', last_seq: 1 };
      },
      async attachAgent(run_id) {
        return { run_id, events: [{ seq: 1, kind: 'started', data: { model: 'oaic/a', reasoning_effort: '' } }] };
      },
      async switchModel({ run_id, model }) {
        if (model === 'oaic/b') {
          // Simulates older RPC (seq=2 B/high) resolving AFTER newer event (seq=3 C/default) already arrived!
          return { run_id, backend: 'opencode', model: 'oaic/b', reasoning_effort: 'high', seq: 2 };
        }
        // Simulates daemon explicitly confirming model only while effort=high was unapplied.
        return { run_id, backend: 'opencode', model, reasoning_effort: '', unapplied_reasoning_effort: 'high', seq: 4 };
      },
    };
    const coordinator = new AgentRunCoordinator({
      store: { audit() {} },
      resolveEnv: async () => ({ daemon, workdir: '/tmp/ws' }),
    });
    const sessionDefaults = new Map();
    const bridge = new DshLlmBridgeAdapter({
      coordinator,
      principal: 'owner-1',
      sessionDefaults,
      resolveSessionEnv: () => ({ environment_id: 'ws-1' }),
    });

    // 1. Dispatch initial run, then deliver newer seq=3 C/default BEFORE stale RPC seq=2 B/high resolves.
    const r1 = await coordinator.dispatchAgentRun('owner-1', {
      op_id: 'op-1', environment_id: 'ws-1', session_id: 'sess-e3', backend: AgentBackend.opencode, model: 'oaic/a',
    });
    for (const fn of listeners) {
      fn({ run_id: r1.run_id, seq: 3, kind: 'model_switched', data: { model: 'oaic/c', reasoning_effort: '' } });
    }
    const sw1 = await switchSessionModel(
      'owner-1',
      { session_id: 'sess-e3', backend: AgentBackend.opencode, model: 'oaic/b', reasoning_effort: 'high' },
      { coordinator, store: { audit() {} }, profileForSession: () => undefined, sessionDefaults },
    );
    assert.equal(sw1.model, 'oaic/c');
    assert.equal(sw1.reasoning_effort, undefined);

    // End run 1 and launch next turn via real DshLlmBridgeAdapter without passing reasoningEffort!
    for (const fn of listeners) fn({ run_id: r1.run_id, seq: 5, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
    const turn2Promise = (async () => {
      for await (const _chunk of bridge.stream({ provider: 'studio:opencode', sessionId: 'sess-e3', messages: [{ role: 'user', content: 'turn 2' }] })) {
        // drain
      }
    })();
    while (dispatches.length < 2) await new Promise(r => setTimeout(r, 5));
    const turn2 = dispatches[1];
    assert.equal(turn2.model, 'oaic/c', 'turn 2 must dispatch C');
    assert.equal(turn2.reasoning_effort, undefined, 'turn 2 must NOT refill stale high effort after C/default');
    for (const fn of listeners) fn({ run_id: turn2.run_id, seq: 2, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
    await turn2Promise;

    // 2. Non-reordered case: daemon reports unapplied_reasoning_effort=high & empty effort -> next turn must NOT resend high!
    const r2 = await coordinator.dispatchAgentRun('owner-1', {
      op_id: 'op-unapp', environment_id: 'ws-1', session_id: 'sess-unapp', backend: AgentBackend.opencode, model: 'oaic/a',
    });
    const sw2 = await switchSessionModel(
      'owner-1',
      { session_id: 'sess-unapp', backend: AgentBackend.opencode, model: 'oaic/plain', reasoning_effort: 'high' },
      { coordinator, store: { audit() {} }, profileForSession: () => undefined, sessionDefaults },
    );
    assert.equal(sw2.reasoning_effort, undefined);
    assert.equal(sw2.unapplied_reasoning_effort, 'high');
    for (const fn of listeners) fn({ run_id: r2.run_id, seq: 6, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });

    const beforeUnappTurn = dispatches.length;
    const unappTurnPromise = (async () => {
      for await (const _chunk of bridge.stream({ provider: 'studio:opencode', sessionId: 'sess-unapp', messages: [{ role: 'user', content: 'turn next' }] })) {
        // drain
      }
    })();
    while (dispatches.length <= beforeUnappTurn) await new Promise(r => setTimeout(r, 5));
    const nextTurn = dispatches[beforeUnappTurn];
    assert.equal(nextTurn.model, 'oaic/plain');
    assert.equal(nextTurn.reasoning_effort, undefined, 'next turn must NOT resend unapplied high effort');
    for (const fn of listeners) fn({ run_id: nextTurn.run_id, seq: 2, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
    await unappTurnPromise;
  });

  it('delivers out-of-order live assistant_delta(seq=1) after model_switched(seq=2) exactly once without dropping text (Finding 4)', async () => {
    const listeners = new Set();
    let capturedRunId = '';
    const daemon = {
      onEvent(fn) { listeners.add(fn); },
      async startAgent(params) {
        capturedRunId = params.run_id;
        return { run_id: params.run_id, backend: params.backend, model: 'oaic/a', last_seq: 0 };
      },
      async attachAgent(run_id) {
        return { run_id, events: [] };
      },
    };
    const coordinator = new AgentRunCoordinator({
      store: { audit() {} },
      resolveEnv: async () => ({ daemon, workdir: '/tmp/ws' }),
    });
    const bridge = new DshLlmBridgeAdapter({
      coordinator,
      principal: 'owner-1',
      resolveSessionEnv: () => ({ environment_id: 'ws-1' }),
    });

    const texts = [];
    const chunks = [];
    const streamDone = (async () => {
      for await (const chunk of bridge.stream({ provider: 'studio:opencode', sessionId: 'sess-ooo', messages: [{ role: 'user', content: 'say hi' }] })) {
        chunks.push(chunk);
        if (chunk.type === 'text-delta') texts.push(chunk.text);
      }
    })();

    while (!capturedRunId) await new Promise(r => setTimeout(r, 5));
    // Give bridge a microtask to finish initial empty replay & register subscriber.
    await new Promise(r => setTimeout(r, 15));

    // Deliver seq=2 BEFORE seq=1, then duplicate seq=1, then seq=3 exited!
    for (const fn of listeners) {
      fn({ run_id: capturedRunId, seq: 2, kind: 'model_switched', data: { model: 'oaic/b', reasoning_effort: 'low' } });
      fn({ run_id: capturedRunId, seq: 1, kind: 'assistant_delta', data: { delta: 'hello world' } });
      fn({ run_id: capturedRunId, seq: 1, kind: 'assistant_delta', data: { delta: 'hello world' } });
      fn({ run_id: capturedRunId, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
    }
    await streamDone;
    assert.deepEqual(texts, ['hello world'], 'out-of-order live assistant_delta(1) after seq=2 must be delivered once and never dropped');
    assert.equal(chunks.at(-1)?.type, 'finish');
  });
});
