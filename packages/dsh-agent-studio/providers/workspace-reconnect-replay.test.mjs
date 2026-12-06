// End-to-end production reconnect regression test across WorkspaceProvider.openAndBind ->
// AgentRunCoordinator.reconcileEnvironment using TWO distinct DaemonClient instances (PR #3 review #6207873308 Finding 4).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentBackend, ChannelState, EnvironmentKind, HostState, Store, now } from '../store.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { DshLlmBridgeAdapter } from '../cli/dsh-llm-bridge.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';

function makeWiredDaemonClient(handlers) {
  let deliver = null;
  const client = new DaemonClient({
    onLine(fn) { deliver = fn; },
    sendLine(raw) {
      const req = JSON.parse(raw);
      queueMicrotask(async () => {
        try {
          const result = await handlers[req.method](req.params);
          deliver(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }));
        } catch (err) {
          deliver(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: err.message } }));
        }
      });
    },
  });
  return {
    client,
    pushEvent: ev => deliver(JSON.stringify({ jsonrpc: '2.0', method: 'agent.event', params: ev })),
  };
}

describe('WorkspaceProvider + AgentRunCoordinator reconnect replay across two DaemonClient instances (#4814732294)', () => {
  it('hooks reconnected DaemonClient, replays offline events/exited to coordinator subscribers, and delivers new live events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-ws-recon-'));
    try {
      const store = new Store(dir);
      const router = new SessionRouter();
      const hostId = 'host-recon-1';
      const at = now();
      store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,docker_ready,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,0,?,?)`).run(hostId, store.principal, 'box-recon', 'ssh', 'box-recon', '[]', HostState.ready, 1, at, at);

      // Shared simulated daemon state surviving across client1 disconnect -> client2 reconnect!
      const daemonRuns = new Map();
      const makeHandlers = () => ({
        'agent.start': async params => {
          const rec = {
            run_id: params.run_id,
            env_id: params.env_id,
            state: RunState.running,
            events: [{ run_id: params.run_id, seq: 1, kind: 'started', data: { backend: params.backend, model: params.model ?? '' } }],
          };
          daemonRuns.set(params.run_id, rec);
          return { run_id: params.run_id, state: RunState.running, last_seq: 1 };
        },
        'agent.list': async params => ({
          runs: [...daemonRuns.values()]
            .filter(r => !params?.env_id || r.env_id === params.env_id)
            .map(r => ({ run_id: r.run_id, env_id: r.env_id, state: r.state, last_seq: r.events.at(-1)?.seq ?? 0 })),
        }),
        'agent.attach': async params => {
          const rec = daemonRuns.get(params.run_id);
          if (!rec) throw new Error('run-not-found');
          const fromSeq = params.last_seq ?? 0;
          return {
            run_id: rec.run_id,
            state: rec.state,
            last_seq: rec.events.at(-1)?.seq ?? 0,
            truncated: false,
            events: rec.events.filter(e => e.seq > fromSeq),
          };
        },
      });

      const conn1 = makeWiredDaemonClient(makeHandlers());
      const conn2 = makeWiredDaemonClient(makeHandlers());
      assert.notEqual(conn1.client, conn2.client, 'must use two distinct DaemonClient instances');

      let activeClient = conn1.client;
      let loseCurrentEnv = null;
      const hosts = {
        environments: new Map(),
        onEvent: () => () => {},
        get: () => ({ host_id: hostId, state: HostState.ready, generation: 1, docker_ready: false }),
        async openEnvironment(_principal, { root, key }) {
          const daemon = activeClient;
          let triggerLost;
          const lost = new Promise(resolve => { triggerLost = resolve; });
          loseCurrentEnv = triggerLost;
          const env = {
            key,
            generation: 1,
            isolation: 'host-bare',
            daemon,
            fs: {
              async resolve(rel) { return rel === '.' ? root : join(root, rel); },
              async stat() { return { type: 'directory' }; },
            },
            subprocess: { spawn() {} },
            lost,
            async close() { hosts.environments.delete(key); },
          };
          hosts.environments.set(key, env);
          return env;
        },
      };

      const registry = {
        async create() { return { id: 'dsh-ws-recon-1' }; },
        async delete() {},
      };
      const daemons = {
        getClient: () => activeClient,
        ensureConnected: async () => activeClient,
      };

      let coordinator;
      const workspaces = new WorkspaceProvider({
        store,
        hosts,
        router,
        registry,
        anchorsRoot: join(dir, 'anchors'),
        daemons,
        getCoordinator: () => coordinator,
      });
      coordinator = new AgentRunCoordinator({
        store,
        resolveEnv: async (_principal, envId) => {
          const row = store.db.prepare('SELECT * FROM workspaces WHERE workspace_id=?').get(envId);
          return { daemon: activeClient, workdir: row.remote_root };
        },
      });

      // 1. Create workspace on client1 and dispatch two runs: runDone (exits offline) and runLive (stays alive).
      const ws = await workspaces.create(store.principal, {
        host_id: hostId,
        kind: EnvironmentKind.host,
        name: 'ws-recon',
        root: '/srv/app',
      });
      const rDone = await coordinator.dispatchAgentRun(store.principal, {
        op_id: 'op-done-1',
        environment_id: ws.workspace_id,
        session_id: 'sess-done',
        backend: AgentBackend.codex,
        prompt: 'finish offline',
      });
      const rLive = await coordinator.dispatchAgentRun(store.principal, {
        op_id: 'op-live-1',
        environment_id: ws.workspace_id,
        session_id: 'sess-live',
        backend: AgentBackend.codex,
        prompt: 'stay alive',
      });

      const doneEvents = [];
      const liveEvents = [];
      coordinator.subscribe(rDone.run_id, ev => doneEvents.push(ev));
      coordinator.subscribe(rLive.run_id, ev => liveEvents.push(ev));

      // Live seq=2 delivered over client1 before disconnect.
      const evDone2 = { run_id: rDone.run_id, seq: 2, kind: 'stdout', data: { text: 'before-drop' } };
      daemonRuns.get(rDone.run_id).events.push(evDone2);
      conn1.pushEvent(evDone2);
      assert.equal(doneEvents.length, 1);
      assert.equal(coordinator.get(store.principal, rDone.run_id).last_seq, 2);

      // 2. Drop client1 & suspend workspace!
      conn1.client.close();
      loseCurrentEnv(new Error('channel-disconnected'));
      await new Promise(r => setImmediate(r));
      assert.equal(workspaces.state.get(ws.workspace_id)?.state, ChannelState.suspended);

      // 3. While disconnected, daemon buffers seq=3,4(exited) for rDone and seq=2 for rLive.
      daemonRuns.get(rDone.run_id).events.push(
        { run_id: rDone.run_id, seq: 3, kind: 'stdout', data: { text: 'missed-offline' } },
        { run_id: rDone.run_id, seq: 4, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
      );
      daemonRuns.get(rDone.run_id).state = RunState.completed;
      daemonRuns.get(rLive.run_id).events.push(
        { run_id: rLive.run_id, seq: 2, kind: 'stdout', data: { text: 'live-missed-offline' } },
      );

      // 4. Reconnect via real WorkspaceProvider.openAndBind with fresh client2!
      activeClient = conn2.client;
      await workspaces.openAndBind(ws.workspace_id);
      assert.equal(workspaces.state.get(ws.workspace_id)?.state, ChannelState.connected);

      // Verify rDone replayed seq=3,4 to subscriber and transitioned cleanly to completed!
      const doneFinal = coordinator.get(store.principal, rDone.run_id);
      assert.equal(doneFinal.state, RunState.completed);
      assert.equal(doneFinal.exit_code, 0);
      assert.equal(doneFinal.last_seq, 4);
      assert.deepEqual(doneEvents.map(e => e.seq), [2, 3, 4], 'must replay offline seq=3,4 without duplicating seq=2');

      // Verify rLive replayed seq=2 AND continues receiving brand-new live seq=3 pushed on client2!
      assert.deepEqual(liveEvents.map(e => e.seq), [2]);
      const evLive3 = { run_id: rLive.run_id, seq: 3, kind: 'stdout', data: { text: 'after-reconnect-live' } };
      daemonRuns.get(rLive.run_id).events.push(evLive3);
      conn2.pushEvent(evLive3);
      assert.deepEqual(liveEvents.map(e => e.seq), [2, 3], 'new client2 must be hooked for subsequent live events');
      assert.equal(coordinator.get(store.principal, rLive.run_id).last_seq, 3);

      conn2.client.close();
      await workspaces.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('delivers offline assistant_delta(seq=2) BEFORE live exited(seq=3) across two DaemonClient connections, coordinator, and DshLlmBridgeAdapter (#4814861605)', async () => {
    let capturedRunId = null;
    const makeClient = handlers => {
      let deliver = null;
      const client = new DaemonClient({
        onLine(fn) { deliver = fn; },
        sendLine(raw) {
          const req = JSON.parse(raw);
          queueMicrotask(async () => {
            const res = await handlers[req.method](req.params, ev => deliver(JSON.stringify({ jsonrpc: '2.0', method: 'agent.event', params: ev })));
            deliver(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: res }));
          });
        },
      });
      return client;
    };

    let initialBridgeAttached;
    const bridgeAttachedReady = new Promise(resolve => { initialBridgeAttached = resolve; });
    let attachCountOn1 = 0;
    const client1 = makeClient({
      'agent.start': async params => {
        capturedRunId = params.run_id;
        return { run_id: params.run_id, state: RunState.running, last_seq: 1 };
      },
      'agent.attach': async params => {
        attachCountOn1 += 1;
        if (attachCountOn1 >= 2) initialBridgeAttached();
        return {
          run_id: params.run_id,
          state: RunState.running,
          last_seq: 1,
          truncated: false,
          events: [{ run_id: params.run_id, seq: 1, kind: 'started', data: { backend: 'codex', model: 'm' } }],
        };
      },
    });

    let activeClient = client1;
    const coordinator = new AgentRunCoordinator({
      store: { audit() {} },
      resolveEnv: async () => ({ daemon: activeClient, workdir: '/tmp/ws' }),
    });
    const bridge = new DshLlmBridgeAdapter({
      coordinator,
      principal: 'owner',
      resolveSessionEnv: async () => ({ environment_id: 'env-bridge-ord' }),
    });

    const chunks = [];
    const streamDone = (async () => {
      for await (const chunk of bridge.stream({
        provider: 'studio:codex',
        model: 'm',
        sessionId: 'sess-bridge-ord',
        messages: [{ role: 'user', content: 'emit final delta during reconnect' }],
      })) {
        chunks.push(chunk);
      }
    })();

    await bridgeAttachedReady;
    await new Promise(r => setImmediate(r));
    client1.close();

    // Fresh client2 reconnects: while agent.attach is in flight, live exited(seq=3) arrives FIRST,
    // followed by attach response carrying offline assistant_delta(seq=2)!
    const client2 = makeClient({
      'agent.list': async () => ({ runs: [{ run_id: capturedRunId, env_id: 'env-bridge-ord', state: RunState.running, last_seq: 2 }] }),
      'agent.attach': async (params, pushEvent) => {
        assert.equal(params.last_seq, 1, 'reconnect must resume from confirmed contiguous_seq=1');
        pushEvent({ run_id: capturedRunId, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
        return {
          run_id: capturedRunId,
          state: RunState.running,
          last_seq: 2,
          truncated: false,
          events: [{ run_id: capturedRunId, seq: 2, kind: 'assistant_delta', data: { delta: 'final-before-exit' } }],
        };
      },
    });
    activeClient = client2;
    await coordinator.reconcileEnvironment('env-bridge-ord', client2);
    await streamDone;

    const texts = chunks.filter(c => c.type === 'text-delta').map(c => c.text);
    assert.deepEqual(texts, ['final-before-exit'], 'last delta MUST arrive before finish and never be dropped');
    assert.equal(chunks[0].type, 'block-start', 'first chunk must be text block-start, NOT finish');
    assert.equal(chunks.at(-1)?.type, 'finish');
    assert.equal(chunks.at(-1)?.reason?.kind, 'stop');
    const tracked = coordinator.runs.get(capturedRunId);
    assert.equal(tracked.contiguous_seq, 3);
    assert.equal(tracked.seen_seqs.size, 0);
    client2.close();
  });

  it('keeps DshLlmBridgeAdapter alive when reconnect drops after live exited(3) before seq=2 arrives, then delivers full text on next reconnect (#4814950141)', async () => {
    let capturedRunId = null;
    const makeClient = handlers => {
      let deliver = null;
      return new DaemonClient({
        onLine(fn) { deliver = fn; },
        sendLine(raw) {
          const req = JSON.parse(raw);
          queueMicrotask(async () => {
            const res = await handlers[req.method](req.params, ev => deliver(JSON.stringify({ jsonrpc: '2.0', method: 'agent.event', params: ev })));
            if (res !== undefined) deliver(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: res }));
          });
        },
      });
    };

    let bridgeAttached;
    const bridgeReady = new Promise(resolve => { bridgeAttached = resolve; });
    let attachOn1 = 0;
    const client1 = makeClient({
      'agent.start': async params => { capturedRunId = params.run_id; return { run_id: params.run_id, state: RunState.running, last_seq: 1 }; },
      'agent.attach': async params => {
        attachOn1 += 1;
        if (attachOn1 >= 2) bridgeAttached();
        return { run_id: params.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [{ run_id: params.run_id, seq: 1, kind: 'started', data: { backend: 'codex', model: 'm' } }] };
      },
    });
    let activeClient = client1;
    const coordinator = new AgentRunCoordinator({ store: { audit() {} }, resolveEnv: async () => ({ daemon: activeClient, workdir: '/tmp/ws' }) });
    const bridge = new DshLlmBridgeAdapter({ coordinator, principal: 'owner', resolveSessionEnv: async () => ({ environment_id: 'env-dbl-drop' }) });

    const chunks = [];
    let streamFinished = false;
    const streamDone = (async () => {
      for await (const c of bridge.stream({ provider: 'studio:codex', model: 'm', sessionId: 'sess-dbl-drop', messages: [{ role: 'user', content: 'go' }] })) chunks.push(c);
      streamFinished = true;
    })();
    await bridgeReady;
    await new Promise(r => setImmediate(r));
    client1.close();

    // First reconnect (client2) receives live exited(3), then drops BEFORE attach response with seq=2 arrives!
    const client2 = makeClient({
      'agent.list': async () => ({ runs: [{ run_id: capturedRunId, env_id: 'env-dbl-drop', state: RunState.running, last_seq: 2 }] }),
      'agent.attach': async (_params, push) => {
        push({ run_id: capturedRunId, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
        queueMicrotask(() => client2.close());
        return undefined;
      },
    });
    activeClient = client2;
    await assert.rejects(() => coordinator.reconcileEnvironment('env-dbl-drop', client2), err => err.code === 'daemon-disconnected');
    await new Promise(r => setImmediate(r));
    assert.equal(streamFinished, false, 'stream must NOT end prematurely on unmerged live exited(3)');
    assert.equal(chunks.length, 0);
    assert.equal(coordinator.runs.get(capturedRunId).contiguous_seq, 1);
    assert.equal(coordinator.get('owner', capturedRunId).state, RunState.running);

    // Second reconnect (client3) succeeds from seq=1 and delivers [assistant_delta(2), exited(3)]!
    const client3 = makeClient({
      'agent.list': async () => ({ runs: [{ run_id: capturedRunId, env_id: 'env-dbl-drop', state: RunState.completed, last_seq: 3 }] }),
      'agent.attach': async params => {
        assert.equal(params.last_seq, 1);
        return {
          run_id: capturedRunId, state: RunState.completed, last_seq: 3, truncated: false,
          events: [
            { run_id: capturedRunId, seq: 2, kind: 'assistant_delta', data: { delta: 'survived-double-drop' } },
            { run_id: capturedRunId, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
          ],
        };
      },
    });
    activeClient = client3;
    await coordinator.reconcileEnvironment('env-dbl-drop', client3);
    await streamDone;

    assert.deepEqual(chunks.filter(c => c.type === 'text-delta').map(c => c.text), ['survived-double-drop']);
    assert.equal(chunks.at(-1)?.reason?.kind, 'stop');
    client3.close();
  });
});
