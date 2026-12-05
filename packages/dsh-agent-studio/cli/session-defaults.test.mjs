// Regression tests for review #6202080804 / #6202106703:
// Same-run overlapping switchSessionModel calls (B then C) must preserve C for next-turn startAgent
// across both `switched` and `next_turn` responses, while still preventing out-of-order B from clobbering C.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AgentBackend } from '../store.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { switchSessionModel } from './orchestrator-tools.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';

describe('sessionDefaults same-run overlapping switch ordering (review #6202080804)', () => {
  it('uses C on next-turn startAgent when same active run switches B then C in order (both switched and next_turn) and ignores out-of-order stale B', async () => {
    const listeners = new Set();
    const dispatches = [];
    let switchHandler = async () => { throw new Error('unexpected'); };
    const daemon = {
      onEvent(fn) { listeners.add(fn); },
      async startAgent(params) {
        dispatches.push(params);
        return { run_id: params.run_id, backend: params.backend, model: params.model || 'oaic/a', reasoning_effort: params.reasoning_effort || '', last_seq: 1 };
      },
      async attachAgent(run_id) { return { run_id, events: [] }; },
      async switchModel(args) { return switchHandler(args); },
    };
    const coordinator = new AgentRunCoordinator({ store: { audit() {} }, resolveEnv: async () => ({ daemon, workdir: '/tmp/ws' }) });
    const sessionDefaults = new Map();
    const bridge = new DshLlmBridgeAdapter({ coordinator, principal: 'owner-1', sessionDefaults, resolveSessionEnv: () => ({ environment_id: 'ws-1' }) });

    const runNextTurn = async sessionId => {
      const idx = dispatches.length;
      const done = (async () => {
        for await (const _c of bridge.stream({ provider: 'studio:opencode', sessionId, model: 'oaic/a', messages: [{ role: 'user', content: 'next' }] })) { /* drain */ }
      })();
      while (dispatches.length <= idx) await new Promise(r => setTimeout(r, 5));
      const d = dispatches[idx];
      for (const fn of listeners) fn({ run_id: d.run_id, seq: 2, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
      await done;
      return d;
    };

    // 1 & 2. Same run A -> overlap request B then request C -> settle B then C in order (both switched & next_turn) -> next turn MUST start C!
    for (const [sid, mode] of [['sess-same-sw', 'switched'], ['sess-same-nt', 'next_turn']]) {
      let relB, relC, entB, entC;
      const gateB = new Promise((res, rej) => { relB = { res, rej }; });
      const gateC = new Promise((res, rej) => { relC = { res, rej }; });
      const enteredB = new Promise(r => { entB = r; });
      const enteredC = new Promise(r => { entC = r; });
      const run = await coordinator.dispatchAgentRun('owner-1', {
        op_id: `op-${sid}`, environment_id: 'ws-1', session_id: sid, backend: AgentBackend.opencode, model: 'oaic/a',
      });
      switchHandler = ({ model }) => {
        if (model === 'oaic/b') { entB(); return gateB; }
        entC(); return gateC;
      };
      const pB = switchSessionModel('owner-1', { session_id: sid, backend: AgentBackend.opencode, model: 'oaic/b' }, { coordinator, store: { audit() {} }, sessionDefaults });
      await enteredB;
      const pC = switchSessionModel('owner-1', { session_id: sid, backend: AgentBackend.opencode, model: 'oaic/c' }, { coordinator, store: { audit() {} }, sessionDefaults });
      await enteredC;

      if (mode === 'switched') {
        relB.res({ run_id: run.run_id, backend: 'opencode', model: 'oaic/b', reasoning_effort: '', seq: 2 });
        assert.equal((await pB).mode, 'switched');
        relC.res({ run_id: run.run_id, backend: 'opencode', model: 'oaic/c', reasoning_effort: '', seq: 3 });
        const resC = await pC;
        assert.equal(resC.mode, 'switched');
        assert.equal(resC.model, 'oaic/c');
      } else {
        relB.rej(new Error('model-switch-next-turn-only: non-interactive'));
        assert.equal((await pB).mode, 'next_turn');
        relC.rej(new Error('model-switch-next-turn-only: non-interactive'));
        const resC = await pC;
        assert.equal(resC.mode, 'next_turn');
        assert.equal(resC.model, 'oaic/c');
      }
      for (const fn of listeners) fn({ run_id: run.run_id, seq: 4, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
      const next = await runNextTurn(sid);
      assert.equal(next.model, 'oaic/c', `same-run in-order B->C (${mode}) must dispatch C on next turn`);
    }

    // 3. Same run A -> overlap B then C -> C settles FIRST, then stale B settles LATE -> next turn MUST stay C!
    let relB2, relC2, entB2, entC2;
    const gateB2 = new Promise((res, rej) => { relB2 = { res, rej }; });
    const gateC2 = new Promise((res, rej) => { relC2 = { res, rej }; });
    const enteredB2 = new Promise(r => { entB2 = r; });
    const enteredC2 = new Promise(r => { entC2 = r; });
    const run2 = await coordinator.dispatchAgentRun('owner-1', {
      op_id: 'op-same-ooo', environment_id: 'ws-1', session_id: 'sess-same-ooo', backend: AgentBackend.opencode, model: 'oaic/a',
    });
    switchHandler = ({ model }) => {
      if (model === 'oaic/b') { entB2(); return gateB2; }
      entC2(); return gateC2;
    };
    const pB2 = switchSessionModel('owner-1', { session_id: 'sess-same-ooo', backend: AgentBackend.opencode, model: 'oaic/b' }, { coordinator, store: { audit() {} }, sessionDefaults });
    await enteredB2;
    const pC2 = switchSessionModel('owner-1', { session_id: 'sess-same-ooo', backend: AgentBackend.opencode, model: 'oaic/c' }, { coordinator, store: { audit() {} }, sessionDefaults });
    await enteredC2;
    relC2.res({ run_id: run2.run_id, backend: 'opencode', model: 'oaic/c', reasoning_effort: '', seq: 3 });
    assert.equal((await pC2).model, 'oaic/c');
    relB2.rej(new Error('model-switch-next-turn-only: stale b'));
    await pB2;
    for (const fn of listeners) fn({ run_id: run2.run_id, seq: 4, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
    const next2 = await runNextTurn('sess-same-ooo');
    assert.equal(next2.model, 'oaic/c', 'same-run out-of-order stale B after C must NOT overwrite C');
  });

  it('keeps newer C unknown watcher alive when older B RPC settles late so C confirmation drives next-turn startAgent (review #6202232260)', async () => {
    const listeners = new Set();
    const dispatches = [];
    let switchHandler = async () => { throw new Error('unexpected'); };
    const daemon = {
      onEvent(fn) { listeners.add(fn); },
      async startAgent(params) {
        dispatches.push(params);
        return { run_id: params.run_id, backend: params.backend, model: params.model || 'oaic/a', reasoning_effort: params.reasoning_effort || '', last_seq: 1 };
      },
      async attachAgent(run_id) { return { run_id, events: [] }; },
      async switchModel(args) { return switchHandler(args); },
    };
    const coordinator = new AgentRunCoordinator({ store: { audit() {} }, resolveEnv: async () => ({ daemon, workdir: '/tmp/ws' }) });
    const sessionDefaults = new Map();
    const bridge = new DshLlmBridgeAdapter({ coordinator, principal: 'owner-1', sessionDefaults, resolveSessionEnv: () => ({ environment_id: 'ws-1' }) });
    const runNextTurn = async sessionId => {
      const idx = dispatches.length;
      const done = (async () => {
        for await (const _c of bridge.stream({ provider: 'studio:opencode', sessionId, model: 'oaic/a', messages: [{ role: 'user', content: 'next' }] })) { /* drain */ }
      })();
      while (dispatches.length <= idx) await new Promise(r => setTimeout(r, 5));
      const d = dispatches[idx];
      for (const fn of listeners) fn({ run_id: d.run_id, seq: 2, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
      await done;
      return d;
    };

    // Case A (exact review repro): A -> request B (live model_switched B seq=2, hold RPC) -> request C (unknown)
    // -> deliver B RPC ok -> deliver model_switched(C, seq=3) -> exited(4) -> next turn MUST start C!
    let relB, entB;
    const gateB = new Promise(res => { relB = res; });
    const enteredB = new Promise(r => { entB = r; });
    const rA = await coordinator.dispatchAgentRun('owner-1', { op_id: 'op-bc-1', environment_id: 'ws-1', session_id: 'sess-bc-1', backend: AgentBackend.opencode, model: 'oaic/a' });
    switchHandler = ({ model }) => {
      if (model === 'oaic/b') { entB(); return gateB; }
      return Promise.reject(new Error('model-switch-result-unknown: timeout c'));
    };
    const pB = switchSessionModel('owner-1', { session_id: 'sess-bc-1', backend: AgentBackend.opencode, model: 'oaic/b' }, { coordinator, store: { audit() {} }, sessionDefaults });
    await enteredB;
    for (const fn of listeners) fn({ run_id: rA.run_id, seq: 2, kind: 'model_switched', data: { model: 'oaic/b', reasoning_effort: '' } });
    const resC = await switchSessionModel('owner-1', { session_id: 'sess-bc-1', backend: AgentBackend.opencode, model: 'oaic/c' }, { coordinator, store: { audit() {} }, sessionDefaults });
    assert.equal(resC.mode, 'unknown');
    // Now deliver B's delayed RPC success BEFORE C confirms!
    relB({ run_id: rA.run_id, backend: 'opencode', model: 'oaic/b', reasoning_effort: '', seq: 2 });
    assert.equal((await pB).mode, 'switched');
    assert.equal(sessionDefaults.get('sess-bc-1')?.model, 'oaic/b', 'B may record as latest confirmed while C is still pending');
    // Now C confirms at seq=3 and run exits at seq=4!
    for (const fn of listeners) {
      fn({ run_id: rA.run_id, seq: 3, kind: 'model_switched', data: { model: 'oaic/c', reasoning_effort: '' } });
      fn({ run_id: rA.run_id, seq: 4, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
    }
    assert.equal(coordinator.get('owner-1', rA.run_id).model, 'oaic/c');
    assert.equal((await runNextTurn('sess-bc-1')).model, 'oaic/c', 'late B RPC reply must NOT cancel newer C watcher');

    // Case B (reverse arrival): C confirms seq=3 BEFORE late B RPC reply arrives -> B must NOT overwrite C back to B!
    let relB2, entB2;
    const gateB2 = new Promise(res => { relB2 = res; });
    const enteredB2 = new Promise(r => { entB2 = r; });
    const rB = await coordinator.dispatchAgentRun('owner-1', { op_id: 'op-bc-2', environment_id: 'ws-1', session_id: 'sess-bc-2', backend: AgentBackend.opencode, model: 'oaic/a' });
    switchHandler = ({ model }) => {
      if (model === 'oaic/b') { entB2(); return gateB2; }
      return Promise.reject(new Error('model-switch-result-unknown: timeout c2'));
    };
    const pB2 = switchSessionModel('owner-1', { session_id: 'sess-bc-2', backend: AgentBackend.opencode, model: 'oaic/b' }, { coordinator, store: { audit() {} }, sessionDefaults });
    await enteredB2;
    for (const fn of listeners) fn({ run_id: rB.run_id, seq: 2, kind: 'model_switched', data: { model: 'oaic/b', reasoning_effort: '' } });
    assert.equal((await switchSessionModel('owner-1', { session_id: 'sess-bc-2', backend: AgentBackend.opencode, model: 'oaic/c' }, { coordinator, store: { audit() {} }, sessionDefaults })).mode, 'unknown');
    for (const fn of listeners) fn({ run_id: rB.run_id, seq: 3, kind: 'model_switched', data: { model: 'oaic/c', reasoning_effort: '' } });
    relB2({ run_id: rB.run_id, backend: 'opencode', model: 'oaic/b', reasoning_effort: '', seq: 2 });
    await pB2;
    for (const fn of listeners) fn({ run_id: rB.run_id, seq: 4, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
    assert.equal((await runNextTurn('sess-bc-2')).model, 'oaic/c', 'late B RPC reply arriving after C seq=3 must NOT regress defaults to B');

    // Case C (review #6202310125): run already switched to p/a (seq=2); request p/a + high (next_turn, held);
    // request p/c (unknown); deliver next_turn(p/a + high); NO p/c confirmation arrives -> exit -> next turn MUST start p/a + high!
    for (const confirmC of [false, true]) {
      const sid = confirmC ? 'sess-nt-conf' : 'sess-nt-unconf';
      let rejNt, entNt;
      const gateNt = new Promise((_res, rej) => { rejNt = rej; });
      const enteredNt = new Promise(r => { entNt = r; });
      const rNt = await coordinator.dispatchAgentRun('owner-1', {
        op_id: `op-${sid}`, environment_id: 'ws-1', session_id: sid, backend: AgentBackend.claudeCode, model: 'p/init',
      });
      switchHandler = ({ model, reasoning_effort }) => {
        if (model === 'p/a' && !reasoning_effort) return Promise.resolve({ run_id: rNt.run_id, backend: 'claude-code', model: 'p/a', reasoning_effort: '', seq: 2 });
        if (model === 'p/a' && reasoning_effort === 'high') { entNt(); return gateNt; }
        return Promise.reject(new Error('model-switch-result-unknown: timeout p/c'));
      };
      assert.equal((await switchSessionModel('owner-1', { session_id: sid, backend: AgentBackend.claudeCode, model: 'p/a' }, { coordinator, store: { audit() {} }, sessionDefaults })).mode, 'switched');
      const pHigh = switchSessionModel('owner-1', { session_id: sid, backend: AgentBackend.claudeCode, model: 'p/a', reasoning_effort: 'high' }, { coordinator, store: { audit() {} }, sessionDefaults });
      await enteredNt;
      assert.equal((await switchSessionModel('owner-1', { session_id: sid, backend: AgentBackend.claudeCode, model: 'p/c' }, { coordinator, store: { audit() {} }, sessionDefaults })).mode, 'unknown');
      rejNt(new Error('model-switch-next-turn-only: claude-code control_request set_model cannot change reasoning_effort without model restart'));
      assert.equal((await pHigh).mode, 'next_turn');
      if (confirmC) {
        for (const fn of listeners) fn({ run_id: rNt.run_id, seq: 3, kind: 'model_switched', data: { model: 'p/c', reasoning_effort: '' } });
      }
      for (const fn of listeners) fn({ run_id: rNt.run_id, seq: 4, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
      const idx = dispatches.length;
      const done = (async () => {
        for await (const _c of bridge.stream({ provider: 'studio:claude-code', sessionId: sid, model: 'p/init', messages: [{ role: 'user', content: 'next' }] })) { /* drain */ }
      })();
      while (dispatches.length <= idx) await new Promise(r => setTimeout(r, 5));
      const d = dispatches[idx];
      for (const fn of listeners) fn({ run_id: d.run_id, seq: 2, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
      await done;
      if (confirmC) {
        assert.equal(d.model, 'p/c', 'when newer pending p/c DOES confirm, next turn dispatches p/c');
      } else {
        assert.equal(d.model, 'p/a', 'unconfirmed newer p/c must NOT drop promised next_turn p/a');
        assert.equal(d.reasoning_effort, 'high', 'unconfirmed newer p/c must NOT swallow promised next_turn effort high');
      }
    }
  });
});
