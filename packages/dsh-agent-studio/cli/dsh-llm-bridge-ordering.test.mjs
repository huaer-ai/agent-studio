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

  it('reconciles sessionDefaults on late model_switched after unknown timeout while rejecting stale/superseded events (Finding 4)', async () => {
    const listeners = new Set();
    const dispatches = [];
    let switchBehavior = 'timeout';
    const daemon = {
      onEvent(fn) { listeners.add(fn); },
      async startAgent(params) {
        dispatches.push(params);
        return { run_id: params.run_id, backend: params.backend, model: params.model || 'oaic/a', reasoning_effort: params.reasoning_effort || '', last_seq: 1 };
      },
      async attachAgent(run_id) { return { run_id, events: [] }; },
      async switchModel({ run_id, model, reasoning_effort }) {
        if (switchBehavior === 'timeout') throw new Error('model-switch-result-unknown: timed out waiting for backend confirmation');
        if (switchBehavior === 'race-timeout') {
          for (const fn of listeners) fn({ run_id, seq: 4, kind: 'model_switched', data: { model, reasoning_effort } });
          throw new Error('model-switch-result-unknown: timed out right as late ACK arrived');
        }
        return { run_id, backend: 'opencode', model, reasoning_effort: reasoning_effort || '', seq: 6 };
      },
    };
    const coordinator = new AgentRunCoordinator({ store: { audit() {} }, resolveEnv: async () => ({ daemon, workdir: '/tmp/ws' }) });
    const sessionDefaults = new Map();
    const bridge = new DshLlmBridgeAdapter({ coordinator, principal: 'owner-1', sessionDefaults, resolveSessionEnv: () => ({ environment_id: 'ws-1' }) });

    // 4a. Configure A/low -> timeout requesting B/high -> defaults stay A/low -> late model_switched(B/high) arrives -> Turn 2 dispatches B/high!
    await switchSessionModel('owner-1', { session_id: 'sess-f4', backend: AgentBackend.opencode, model: 'oaic/a', reasoning_effort: 'low' }, { coordinator, store: { audit() {} }, sessionDefaults });
    const r1 = await coordinator.dispatchAgentRun('owner-1', { op_id: 'op-f4-1', environment_id: 'ws-1', session_id: 'sess-f4', backend: AgentBackend.opencode, model: 'oaic/a', reasoning_effort: 'low' });
    const swUnk = await switchSessionModel('owner-1', { session_id: 'sess-f4', backend: AgentBackend.opencode, model: 'oaic/b', reasoning_effort: 'high' }, { coordinator, store: { audit() {} }, sessionDefaults });
    assert.equal(swUnk.mode, 'unknown');
    assert.equal(sessionDefaults.get('sess-f4')?.model, 'oaic/a', 'timeout must NOT eagerly overwrite defaults before late confirmation');
    for (const fn of listeners) fn({ run_id: r1.run_id, seq: 4, kind: 'model_switched', data: { model: 'oaic/b', reasoning_effort: 'high' } });
    assert.equal(sessionDefaults.get('sess-f4')?.model, 'oaic/b');
    assert.equal(sessionDefaults.get('sess-f4')?.reasoning_effort, 'high');
    for (const fn of listeners) fn({ run_id: r1.run_id, seq: 5, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });

    const beforeT2 = dispatches.length;
    const t2Done = (async () => {
      for await (const _c of bridge.stream({ provider: 'studio:opencode', sessionId: 'sess-f4', model: 'oaic/a', messages: [{ role: 'user', content: 'turn 2' }] })) { /* drain */ }
    })();
    while (dispatches.length <= beforeT2) await new Promise(r => setTimeout(r, 5));
    assert.equal(dispatches[beforeT2].model, 'oaic/b', 'next turn after late confirmation must dispatch B');
    assert.equal(dispatches[beforeT2].reasoning_effort, 'high', 'next turn after late confirmation must dispatch high');
    for (const fn of listeners) fn({ run_id: dispatches[beforeT2].run_id, seq: 2, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
    await t2Done;

    // 4b. Race window: late model_switched fires right BEFORE timeout rejection returns to caller -> still reconciled!
    switchBehavior = 'race-timeout';
    const rRace = await coordinator.dispatchAgentRun('owner-1', { op_id: 'op-f4-race', environment_id: 'ws-1', session_id: 'sess-race', backend: AgentBackend.opencode, model: 'oaic/a' });
    const swRace = await switchSessionModel('owner-1', { session_id: 'sess-race', backend: AgentBackend.opencode, model: 'oaic/b', reasoning_effort: 'medium' }, { coordinator, store: { audit() {} }, sessionDefaults });
    assert.equal(swRace.mode, 'unknown');
    assert.equal(sessionDefaults.get('sess-race')?.model, 'oaic/b');
    assert.equal(sessionDefaults.get('sess-race')?.reasoning_effort, 'medium');
    for (const fn of listeners) fn({ run_id: rRace.run_id, seq: 9, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });

    // 4c. Explicit subsequent switch (C/low) cancels watcher & bumps epoch -> stale late B/high MUST NOT overwrite C/low!
    switchBehavior = 'timeout';
    const r2 = await coordinator.dispatchAgentRun('owner-1', { op_id: 'op-f4-2', environment_id: 'ws-1', session_id: 'sess-sup', backend: AgentBackend.opencode, model: 'oaic/a' });
    await switchSessionModel('owner-1', { session_id: 'sess-sup', backend: AgentBackend.opencode, model: 'oaic/b', reasoning_effort: 'high' }, { coordinator, store: { audit() {} }, sessionDefaults });
    switchBehavior = 'ok';
    await switchSessionModel('owner-1', { session_id: 'sess-sup', backend: AgentBackend.opencode, model: 'oaic/c', reasoning_effort: 'low' }, { coordinator, store: { audit() {} }, sessionDefaults });
    for (const fn of listeners) fn({ run_id: r2.run_id, seq: 5, kind: 'model_switched', data: { model: 'oaic/b', reasoning_effort: 'high' } });
    assert.equal(sessionDefaults.get('sess-sup')?.model, 'oaic/c', 'stale late event after explicit C switch must NOT overwrite C');
    assert.equal(sessionDefaults.get('sess-sup')?.reasoning_effort, 'low');

    // 4d. Newer run started on same session -> stale late event from older run MUST NOT overwrite defaults!
    switchBehavior = 'timeout';
    const rOld = await coordinator.dispatchAgentRun('owner-1', { op_id: 'op-f4-old', environment_id: 'ws-1', session_id: 'sess-newer', backend: AgentBackend.opencode, model: 'oaic/a' });
    await switchSessionModel('owner-1', { session_id: 'sess-newer', backend: AgentBackend.opencode, model: 'oaic/b', reasoning_effort: 'high' }, { coordinator, store: { audit() {} }, sessionDefaults });
    await coordinator.dispatchAgentRun('owner-1', { op_id: 'op-f4-new', environment_id: 'ws-1', session_id: 'sess-newer', backend: AgentBackend.opencode, model: 'oaic/a' });
    for (const fn of listeners) fn({ run_id: rOld.run_id, seq: 5, kind: 'model_switched', data: { model: 'oaic/b', reasoning_effort: 'high' } });
    assert.equal(sessionDefaults.get('sess-newer'), undefined, 'late event from older run after newer run started must be ignored');
  });

  it('merges & sorts liveBuffer with truncated attach replay so earlier live text is emitted before finish (Finding 5)', async () => {
    const listeners = new Set();
    let releaseAttach;
    const attachGate = new Promise(resolve => { releaseAttach = resolve; });
    let startedRunId = '';
    let attachCalls = 0;
    let bridgeAttachEntered;
    const bridgeAttachReady = new Promise(resolve => { bridgeAttachEntered = resolve; });
    const daemon = {
      onEvent(fn) { listeners.add(fn); },
      async startAgent(params) {
        startedRunId = params.run_id;
        return { run_id: params.run_id, backend: params.backend, model: 'oaic/a', last_seq: 0 };
      },
      async attachAgent(run_id) {
        attachCalls += 1;
        if (attachCalls === 1) return { run_id, events: [] }; // dispatchAgentRun's initial attach
        bridgeAttachEntered();
        await attachGate;
        // Ring buffer evicted seq=1..2; replay contains [3, 2049, 2050(exited)] with truncated=true!
        return {
          run_id,
          truncated: true,
          events: [
            { seq: 3, kind: 'assistant_delta', data: { delta: '-mid-' } },
            { seq: 2049, kind: 'assistant_delta', data: { delta: 'end' } },
            { seq: 2050, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
          ],
        };
      },
    };
    const coordinator = new AgentRunCoordinator({ store: { audit() {} }, resolveEnv: async () => ({ daemon, workdir: '/tmp/ws' }) });
    const bridge = new DshLlmBridgeAdapter({ coordinator, principal: 'owner-1', resolveSessionEnv: () => ({ environment_id: 'ws-1' }) });

    const texts = [];
    const chunks = [];
    const streamDone = (async () => {
      for await (const chunk of bridge.stream({ provider: 'studio:opencode', sessionId: 'sess-trunc', messages: [{ role: 'user', content: 'go' }] })) {
        chunks.push(chunk);
        if (chunk.type === 'text-delta') texts.push(chunk.text);
      }
    })();

    await bridgeAttachReady;
    // Live listener is subscribed & bridge's attach is in flight: catch seq=2 BEFORE ring buffer evicted it, plus seq=2049 & seq=2050!
    for (const fn of listeners) {
      fn({ run_id: startedRunId, seq: 2, kind: 'assistant_delta', data: { delta: 'first' } });
      fn({ run_id: startedRunId, seq: 2049, kind: 'assistant_delta', data: { delta: 'end' } });
      fn({ run_id: startedRunId, seq: 2050, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
    }
    releaseAttach();
    await streamDone;
    assert.deepEqual(texts, ['first', '-mid-', 'end'], 'merged live+truncated replay must emit seq=2,3,2049 in strict order before finish');
    assert.equal(chunks.at(-1)?.type, 'finish');
  });

  it('scopes seq monotonicity per run_id, preserves newer run watcher on overlapping unknown RPCs, and reconciles attach-only replay (review #6201788569 Findings 1 & 2)', async () => {
    const listeners = new Set();
    const dispatches = [];
    let switchHandler = async () => { throw new Error('model-switch-result-unknown: timeout'); };
    let attachEventsByRun = new Map();
    const daemon = {
      onEvent(fn) { listeners.add(fn); },
      async startAgent(params) {
        dispatches.push(params);
        return { run_id: params.run_id, backend: params.backend, model: params.model || 'oaic/a', reasoning_effort: params.reasoning_effort || '', last_seq: 1 };
      },
      async attachAgent(run_id) {
        const events = attachEventsByRun.get(run_id) ?? [];
        return { run_id, events };
      },
      async switchModel(args) { return switchHandler(args); },
    };
    const coordinator = new AgentRunCoordinator({ store: { audit() {} }, resolveEnv: async () => ({ daemon, workdir: '/tmp/ws' }) });
    const sessionDefaults = new Map();
    const bridge = new DshLlmBridgeAdapter({ coordinator, principal: 'owner-1', sessionDefaults, resolveSessionEnv: () => ({ environment_id: 'ws-1' }) });
    const runNextTurn = async (sessionId, fallbackModel = 'oaic/a') => {
      const idx = dispatches.length;
      const done = (async () => {
        for await (const _c of bridge.stream({ provider: 'studio:opencode', sessionId, model: fallbackModel, messages: [{ role: 'user', content: 'next' }] })) { /* drain */ }
      })();
      while (dispatches.length <= idx) await new Promise(r => setTimeout(r, 5));
      const d = dispatches[idx];
      for (const fn of listeners) fn({ run_id: d.run_id, seq: 2, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
      await done;
      return d;
    };

    // 1a. Run 1 switches to B at seq=40 and exits; Run 2 gets unknown for C, then confirms C at seq=3 (< 40!) -> Turn 3 MUST dispatch C!
    const r1 = await coordinator.dispatchAgentRun('owner-1', { op_id: 'op-cr-1', environment_id: 'ws-1', session_id: 'sess-cr', backend: AgentBackend.opencode, model: 'oaic/a' });
    switchHandler = async ({ run_id, model }) => ({ run_id, backend: 'opencode', model, reasoning_effort: 'low', seq: 40 });
    await switchSessionModel('owner-1', { session_id: 'sess-cr', backend: AgentBackend.opencode, model: 'oaic/b', reasoning_effort: 'low' }, { coordinator, store: { audit() {} }, sessionDefaults });
    for (const fn of listeners) fn({ run_id: r1.run_id, seq: 41, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });

    const r2 = await coordinator.dispatchAgentRun('owner-1', { op_id: 'op-cr-2', environment_id: 'ws-1', session_id: 'sess-cr', backend: AgentBackend.opencode, model: 'oaic/b' });
    switchHandler = async () => { throw new Error('model-switch-result-unknown: timeout'); };
    const sw2 = await switchSessionModel('owner-1', { session_id: 'sess-cr', backend: AgentBackend.opencode, model: 'oaic/c', reasoning_effort: 'high' }, { coordinator, store: { audit() {} }, sessionDefaults });
    assert.equal(sw2.mode, 'unknown');
    for (const fn of listeners) {
      fn({ run_id: r2.run_id, seq: 3, kind: 'model_switched', data: { model: 'oaic/c', reasoning_effort: 'high' } });
      fn({ run_id: r2.run_id, seq: 4, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
    }
    const afterCr = await runNextTurn('sess-cr', 'oaic/b');
    assert.equal(afterCr.model, 'oaic/c', 'run 2 seq=3 must NOT be dropped by run 1 seq=40');
    assert.equal(afterCr.reasoning_effort, 'high');

    // 1b. Overlapping unknown RPCs across runs: old run's unknown returns AFTER new run's unknown -> MUST NOT evict new run's watcher!
    let rejectOldSwitch, enteredOldSwitch;
    const oldSwitchEntered = new Promise(r => { enteredOldSwitch = r; });
    const oldSwitchGate = new Promise((_res, rej) => { rejectOldSwitch = rej; });
    const rOld = await coordinator.dispatchAgentRun('owner-1', { op_id: 'op-ov-1', environment_id: 'ws-1', session_id: 'sess-ov', backend: AgentBackend.opencode, model: 'oaic/a' });
    switchHandler = async ({ run_id }) => {
      if (run_id === rOld.run_id) { enteredOldSwitch(); return oldSwitchGate; }
      throw new Error('model-switch-result-unknown: new run timeout');
    };
    const oldSwitchPromise = switchSessionModel('owner-1', { session_id: 'sess-ov', backend: AgentBackend.opencode, model: 'oaic/x' }, { coordinator, store: { audit() {} }, sessionDefaults });
    await oldSwitchEntered;
    const rNew = await coordinator.dispatchAgentRun('owner-1', { op_id: 'op-ov-2', environment_id: 'ws-1', session_id: 'sess-ov', backend: AgentBackend.opencode, model: 'oaic/a' });
    const newSw = await switchSessionModel('owner-1', { session_id: 'sess-ov', backend: AgentBackend.opencode, model: 'oaic/c', reasoning_effort: 'medium' }, { coordinator, store: { audit() {} }, sessionDefaults });
    assert.equal(newSw.mode, 'unknown');
    // Now old run's unknown settles AFTER new run already installed its watcher!
    rejectOldSwitch(new Error('model-switch-result-unknown: old run late timeout'));
    assert.equal((await oldSwitchPromise).mode, 'unknown');
    for (const fn of listeners) {
      fn({ run_id: rNew.run_id, seq: 3, kind: 'model_switched', data: { model: 'oaic/c', reasoning_effort: 'medium' } });
      fn({ run_id: rNew.run_id, seq: 4, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
    }
    const afterOv = await runNextTurn('sess-ov', 'oaic/a');
    assert.equal(afterOv.model, 'oaic/c', 'late unknown from older run must NOT cancel newer run watcher');
    assert.equal(afterOv.reasoning_effort, 'medium');

    // 2. Replay-only confirmation via real coordinator.controlAgentRun('attach') (ZERO live events) -> next turn dispatches C!
    await switchSessionModel('owner-1', { session_id: 'sess-rep', backend: AgentBackend.opencode, model: 'oaic/a', reasoning_effort: 'low' }, { coordinator, store: { audit() {} }, sessionDefaults });
    const rRep = await coordinator.dispatchAgentRun('owner-1', { op_id: 'op-rep-1', environment_id: 'ws-1', session_id: 'sess-rep', backend: AgentBackend.opencode, model: 'oaic/a', reasoning_effort: 'low' });
    switchHandler = async () => { throw new Error('model-switch-result-unknown: disconnected'); };
    const swRep = await switchSessionModel('owner-1', { session_id: 'sess-rep', backend: AgentBackend.opencode, model: 'oaic/c' }, { coordinator, store: { audit() {} }, sessionDefaults });
    assert.equal(swRep.mode, 'unknown');
    // Reconnect replay delivers model_switched(C) + exited via controlAgentRun('attach') WITHOUT pushing live events!
    attachEventsByRun.set(rRep.run_id, [
      { seq: 3, kind: 'model_switched', data: { model: 'oaic/c', reasoning_effort: '' } },
      { seq: 4, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
    ]);
    await coordinator.controlAgentRun('owner-1', { op_id: 'op-rep-att', run_id: rRep.run_id, command: 'attach', last_seq: 0 });
    assert.equal(coordinator.get('owner-1', rRep.run_id).model, 'oaic/c');
    assert.equal(coordinator.get('owner-1', rRep.run_id).state, RunState.completed);
    const afterRep = await runNextTurn('sess-rep', 'oaic/a');
    assert.equal(afterRep.model, 'oaic/c', 'attach-only replay confirmation must reconcile next-turn startAgent to C');
    assert.equal(afterRep.reasoning_effort, undefined, 'cleared effort on replay must not refill old low effort');
  });

  it('reconciles attach replay after live exited and blocks stale switched/next_turn RPCs from overwriting configured C (review #6202001292 Findings 1 & 2)', async () => {
    const listeners = new Set();
    const dispatches = [];
    let switchHandler = async () => { throw new Error('model-switch-result-unknown: timeout'); };
    const attachEventsByRun = new Map();
    const daemon = {
      onEvent(fn) { listeners.add(fn); },
      async startAgent(params) {
        dispatches.push(params);
        return { run_id: params.run_id, backend: params.backend, model: params.model || 'oaic/a', reasoning_effort: params.reasoning_effort || '', last_seq: 1 };
      },
      async attachAgent(run_id) { return { run_id, events: attachEventsByRun.get(run_id) ?? [] }; },
      async switchModel(args) { return switchHandler(args); },
    };
    const coordinator = new AgentRunCoordinator({ store: { audit() {} }, resolveEnv: async () => ({ daemon, workdir: '/tmp/ws' }) });
    const sessionDefaults = new Map();
    const bridge = new DshLlmBridgeAdapter({ coordinator, principal: 'owner-1', sessionDefaults, resolveSessionEnv: () => ({ environment_id: 'ws-1' }) });
    const nextTurn = async (sessionId, fallback = 'oaic/a') => {
      const idx = dispatches.length;
      const done = (async () => { for await (const _c of bridge.stream({ provider: 'studio:opencode', sessionId, model: fallback, messages: [{ role: 'user', content: 'go' }] })) { /* drain */ } })();
      while (dispatches.length <= idx) await new Promise(r => setTimeout(r, 5));
      const d = dispatches[idx];
      for (const fn of listeners) fn({ run_id: d.run_id, seq: 2, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
      await done;
      return d;
    };

    // 1. Live exited(4) arrives FIRST (missed model_switched(3) while offline), then attach replays [3, 4] -> next turn MUST start C!
    await switchSessionModel('owner-1', { session_id: 'sess-ex-rep', backend: AgentBackend.opencode, model: 'oaic/a' }, { coordinator, store: { audit() {} }, sessionDefaults });
    const rEx = await coordinator.dispatchAgentRun('owner-1', { op_id: 'op-ex-1', environment_id: 'ws-1', session_id: 'sess-ex-rep', backend: AgentBackend.opencode, model: 'oaic/a' });
    assert.equal((await switchSessionModel('owner-1', { session_id: 'sess-ex-rep', backend: AgentBackend.opencode, model: 'oaic/c' }, { coordinator, store: { audit() {} }, sessionDefaults })).mode, 'unknown');
    for (const fn of listeners) fn({ run_id: rEx.run_id, seq: 4, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
    attachEventsByRun.set(rEx.run_id, [
      { seq: 3, kind: 'model_switched', data: { model: 'oaic/c', reasoning_effort: '' } },
      { seq: 4, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
    ]);
    const att = await coordinator.controlAgentRun('owner-1', { op_id: 'op-ex-att', run_id: rEx.run_id, command: 'attach', last_seq: 1 });
    assert.equal(att.run.model, 'oaic/c');
    assert.equal((await nextTurn('sess-ex-rep')).model, 'oaic/c', 'attach replay after live exited must still reconcile next turn to C');

    // 2a & 2b. Old run's hanging switch RPC settles as switched OR next_turn AFTER run exits & user configured C -> next turn stays C!
    for (const [sid, lateMode] of [['sess-late-ok', 'ok'], ['sess-late-nt', 'next_turn']]) {
      let releaseOld, enteredOld;
      const oldEntered = new Promise(r => { enteredOld = r; });
      const oldGate = new Promise((res, rej) => { releaseOld = { res, rej }; });
      const rOld = await coordinator.dispatchAgentRun('owner-1', { op_id: `op-${sid}`, environment_id: 'ws-1', session_id: sid, backend: AgentBackend.opencode, model: 'oaic/a' });
      switchHandler = () => { enteredOld(); return oldGate; };
      const oldPromise = switchSessionModel('owner-1', { session_id: sid, backend: AgentBackend.opencode, model: 'oaic/b' }, { coordinator, store: { audit() {} }, sessionDefaults });
      await oldEntered;
      for (const fn of listeners) fn({ run_id: rOld.run_id, seq: 2, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
      const cfg = await switchSessionModel('owner-1', { session_id: sid, backend: AgentBackend.opencode, model: 'oaic/c' }, { coordinator, store: { audit() {} }, sessionDefaults });
      assert.equal(cfg.mode, 'configured');
      assert.equal(sessionDefaults.get(sid)?.model, 'oaic/c');
      if (lateMode === 'ok') releaseOld.res({ run_id: rOld.run_id, backend: 'opencode', model: 'oaic/b', reasoning_effort: '', seq: 3 });
      else releaseOld.rej(new Error('model-switch-next-turn-only: non-interactive'));
      await oldPromise;
      assert.equal(sessionDefaults.get(sid)?.model, 'oaic/c', `late ${lateMode} from old run must NOT overwrite configured C`);
      assert.equal((await nextTurn(sid)).model, 'oaic/c', `next turn after late ${lateMode} must still dispatch C`);
    }
  });
});
