// Regression tests for AgentRunCoordinator concurrent op_id deduplication and startup cancellation
// terminal state/audit fidelity (PR #3 review #6205034735 Findings 2 & 8).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { AgentBackend, StudioError } from '../store.mjs';

function makeDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('AgentRunCoordinator concurrent op_id dedupe & startup cancel fidelity (review #6205034735)', () => {
  it('deduplicates concurrent dispatchAgentRun with same op_id before first await (success & failure)', async () => {
    // 1. Concurrent success: resolveEnv & startAgent each called ONCE; both callers receive same run_id.
    const resolveGate = makeDeferred();
    let resolveCount = 0;
    const startedIds = [];
    const daemon = {
      onEvent() {},
      async startAgent(params) {
        startedIds.push(params.run_id);
        return { run_id: params.run_id, state: RunState.running, last_seq: 1 };
      },
      async attachAgent() {
        return { events: [], last_seq: 1, truncated: false };
      },
    };
    const audits = [];
    const coordinator = new AgentRunCoordinator({
      store: { audit(...args) { audits.push(args); } },
      async resolveEnv() {
        resolveCount += 1;
        await resolveGate.promise;
        return { daemon, workdir: '/tmp/ws' };
      },
    });

    const params = {
      op_id: 'op-dup-ok-1',
      environment_id: 'env-1',
      session_id: 'sess-1',
      backend: AgentBackend.codex,
      prompt: 'hello',
    };
    const p1 = coordinator.dispatchAgentRun('owner', params);
    const p2 = coordinator.dispatchAgentRun('owner', params);
    resolveGate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.equal(resolveCount, 1);
    assert.equal(startedIds.length, 1);
    assert.equal(r1.run_id, r2.run_id);
    assert.equal(r1.run_id, startedIds[0]);
    assert.equal(audits.length, 1);

    // 2. Concurrent failure: both callers share the exact same rejection without spawning twice.
    const failGate = makeDeferred();
    let failStarts = 0;
    const failDaemon = {
      onEvent() {},
      async startAgent() {
        failStarts += 1;
        throw new Error('daemon-boom');
      },
      async attachAgent() { return { events: [], last_seq: 0, truncated: false }; },
    };
    const failCoord = new AgentRunCoordinator({
      store: { audit() {} },
      async resolveEnv() {
        await failGate.promise;
        return { daemon: failDaemon, workdir: '/tmp/ws' };
      },
    });
    const fp1 = failCoord.dispatchAgentRun('owner', { ...params, op_id: 'op-dup-fail-1' });
    const fp2 = failCoord.dispatchAgentRun('owner', { ...params, op_id: 'op-dup-fail-1' });
    failGate.resolve();
    const [e1, e2] = await Promise.allSettled([fp1, fp2]);
    assert.equal(e1.status, 'rejected');
    assert.equal(e2.status, 'rejected');
    assert.equal(failStarts, 1);
    assert.match(e1.reason.message, /daemon-boom/);
    assert.match(e2.reason.message, /daemon-boom/);
  });

  for (const order of ['interrupt-first', 'start-rejects-first']) {
    it(`maps startup cancellation uniformly to interrupted with complete audit (${order})`, async () => {
      const startGate = makeDeferred();
      const cancelGate = makeDeferred();
      let capturedRunId = null;
      const startCalled = makeDeferred();

      const daemon = {
        onEvent() {},
        async startAgent(params) {
          capturedRunId = params.run_id;
          startCalled.resolve(params.run_id);
          return startGate.promise;
        },
        async cancelAgent() {
          return cancelGate.promise;
        },
        async attachAgent() {
          return { events: [], last_seq: 0, truncated: false };
        },
      };
      const audits = [];
      const coordinator = new AgentRunCoordinator({
        store: { audit(principal, action, target, outcome, meta) { audits.push({ principal, action, target, outcome, meta }); } },
        async resolveEnv() { return { daemon, workdir: '/tmp/ws' }; },
      });

      const dispatchP = coordinator.dispatchAgentRun('owner', {
        op_id: `op-cancel-${order}`,
        environment_id: 'env-cancel',
        session_id: 'sess-cancel',
        backend: AgentBackend.codex,
        prompt: 'slow start',
      });
      const runId = await startCalled.promise;

      const cancelP = coordinator.controlAgentRun('owner', {
        op_id: `op-ctrl-${order}`,
        run_id: runId,
        command: 'interrupt',
        force: true,
      });

      if (order === 'interrupt-first') {
        cancelGate.resolve({ run_id: runId, state: RunState.interrupted });
        const ctrlRes = await cancelP;
        assert.equal(ctrlRes.interrupted, true);
        assert.equal(ctrlRes.run.state, RunState.interrupted);

        startGate.reject(new Error('run-canceled-during-startup'));
        await assert.rejects(
          () => dispatchP,
          err => err instanceof StudioError && err.code === 'run-canceled-during-startup',
        );
      } else {
        startGate.reject(new Error('run-canceled-during-startup'));
        await assert.rejects(
          () => dispatchP,
          err => err instanceof StudioError && err.code === 'run-canceled-during-startup',
        );

        cancelGate.resolve({ run_id: runId, state: RunState.interrupted });
        const ctrlRes = await cancelP;
        assert.equal(ctrlRes.interrupted, true);
        assert.equal(ctrlRes.run.state, RunState.interrupted);
      }

      const finalView = coordinator.get('owner', capturedRunId);
      assert.equal(finalView.state, RunState.interrupted);

      const dispatchAudit = audits.find(a => a.action === 'agent.dispatch');
      const controlAudit = audits.find(a => a.action === 'agent.control');
      assert.ok(dispatchAudit, 'agent.dispatch audit must always be recorded');
      assert.equal(dispatchAudit.outcome, RunState.interrupted);
      assert.equal(dispatchAudit.meta.code, 'run-canceled-during-startup');
      assert.ok(controlAudit, 'agent.control audit must always be recorded');
      assert.equal(controlAudit.outcome, 'interrupt');
    });
  }

  it('keeps started run reconnectable when initial attachAgent disconnects and accepts subsequent exited(0) as completed (#4812719521)', async () => {
    let eventHandler = null;
    const daemon = {
      onEvent(fn) { eventHandler = fn; },
      async startAgent(params) {
        return { run_id: params.run_id, state: RunState.running, last_seq: 1 };
      },
      async attachAgent() {
        throw new StudioError('daemon-disconnected', 'link dropped during initial attach');
      },
    };
    const audits = [];
    const coordinator = new AgentRunCoordinator({
      store: { audit(principal, action, target, outcome, meta) { audits.push({ principal, action, target, outcome, meta }); } },
      async resolveEnv() { return { daemon, workdir: '/tmp/ws' }; },
    });

    const view = await coordinator.dispatchAgentRun('owner', {
      op_id: 'op-attach-drop-1',
      environment_id: 'env-drop',
      session_id: 'sess-drop',
      backend: AgentBackend.codex,
      prompt: 'long task',
    });

    // Run started cleanly on daemon; initial attach disconnect must NOT force irreversible failed state!
    assert.equal(view.state, RunState.running);
    assert.equal(coordinator.get('owner', view.run_id).state, RunState.running);
    assert.equal(audits.find(a => a.action === 'agent.dispatch')?.outcome, RunState.running);

    // Subsequent daemon replay / live event with exit_code: 0 transitions cleanly to completed!
    eventHandler({ run_id: view.run_id, seq: 2, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
    const afterExit = coordinator.get('owner', view.run_id);
    assert.equal(afterExit.state, RunState.completed);
    assert.equal(afterExit.exit_code, 0);
  });

  it('normalizes real DaemonClient JSON-RPC startup cancellation error to run-canceled-during-startup while preserving cause (#4812719533)', async () => {
    let deliverLine = null;
    const client = new DaemonClient({
      onLine(fn) { deliverLine = fn; },
      sendLine(line) {
        const req = JSON.parse(line);
        if (req.method === 'agent.start') {
          queueMicrotask(() => deliverLine(JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32000, message: 'run-canceled-during-startup' },
          })));
        }
      },
    });
    const coordinator = new AgentRunCoordinator({
      store: { audit() {} },
      async resolveEnv() { return { daemon: client, workdir: '/tmp/ws' }; },
    });

    let caught = null;
    try {
      await coordinator.dispatchAgentRun('owner', {
        op_id: 'op-real-rpc-cancel',
        environment_id: 'env-rpc',
        session_id: 'sess-rpc',
        backend: AgentBackend.codex,
        prompt: 'cancel me',
      });
    } catch (err) {
      caught = err;
    }

    assert.ok(caught instanceof StudioError, 'must throw StudioError');
    assert.equal(caught.code, 'run-canceled-during-startup');
    assert.match(caught.message, /run-canceled-during-startup/);
    assert.ok(caught.cause instanceof StudioError, 'must preserve underlying DaemonClient StudioError as cause');
    assert.equal(caught.cause.code, 'daemon-rpc-error');

    const runs = coordinator.list('owner', { environment_id: 'env-rpc' });
    assert.equal(runs.length, 1);
    assert.equal(runs[0].state, RunState.interrupted);
    client.close();
  });
});
