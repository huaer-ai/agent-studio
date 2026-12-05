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
});
