// Round-4 Batch H2 regression tests for CLI control plane (#227 items 2, 3, 4; #228 items 6, 7, 8, 14).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionRouter } from '../router/session-router.mjs';
import { RunState } from '../router/agent-run.mjs';
import { ChannelState, Store, StudioError } from '../store.mjs';
import { guardCommandWorkdir } from './command-workdir.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';
import { storedSessionCwd } from './plugin-helpers.mjs';
import { createRpcDispatcher } from './rpc-dispatch.mjs';
import { validateDispatchArgs } from './rpc-validators.mjs';
import { backupState, restoreState } from './state.mjs';

function makeWorkdirFixture({ root = '/srv/project', anchor = '/state/project-1', anchorsRoot = '/state', canonical = p => p } = {}) {
  const router = new SessionRouter();
  const started = [];
  const controller = new AbortController();
  let dispatch;
  const ctx = {
    on(name, fn) { assert.equal(name, 'tools/execute'); dispatch = fn; },
    workingDirectory: { ensure: async () => anchor },
  };
  const raw = {
    async resolve(path) { return canonical(path); },
    contains(parent, child) { return child === parent || child.startsWith(`${parent}/`); },
  };
  router.bindWorkspace(anchor, { key: 'project', root, raw, fs: {}, subprocess: {}, accelerate: false });
  guardCommandWorkdir(ctx, router, { anchorsRoot });
  const runTool = (name, args, cwd = anchor) => dispatch(
    { agent: { session: { header: { cwd } } }, name, signal: controller.signal, arguments: args },
    () => started.push({ name, args }),
  );
  return { runTool, started, anchor };
}

test('#227 item 2: guardCommandWorkdir confines terminal_open arguments.cwd to workspace', async () => {
  const f = makeWorkdirFixture({
    canonical: p => (p === '/srv/project/escape-link' ? '/elsewhere' : p),
  });
  for (const badCwd of ['..', 'src/../../other', '/etc', '/srv/project-copy', '/state/project-2', 'escape-link']) {
    await assert.rejects(f.runTool('terminal_open', { cwd: badCwd }), { code: 'working-directory-outside-workspace' }, badCwd);
  }
  assert.equal(f.started.length, 0);

  for (const goodCwd of ['src', '/srv/project/src', `${f.anchor}/src`, undefined]) {
    await f.runTool('terminal_open', goodCwd === undefined ? {} : { cwd: goodCwd });
  }
  await f.runTool('terminal_open', { cwd: '/etc' }, '/local');
  assert.equal(f.started.length, 5);
});

test('#227 item 3: document_render, document_convert, document_recalculate are forbidden in workspace and orphaned anchor sessions', async () => {
  const f = makeWorkdirFixture();
  for (const name of ['document_render', 'document_convert', 'document_recalculate']) {
    await assert.rejects(f.runTool(name, {}), { code: 'forbidden-in-workspace-session' }, `managed ${name}`);
    await assert.rejects(f.runTool(name, {}, '/state/orphaned-ws'), { code: 'forbidden-in-workspace-session' }, `orphaned ${name}`);
  }
  assert.equal(f.started.length, 0);

  for (const name of ['document_render', 'document_convert', 'document_recalculate']) {
    await f.runTool(name, {}, '/local');
  }
  assert.equal(f.started.length, 3);
});

test('#227 item 4: validateDispatchArgs and agent.dispatch reject malformed env keys and NUL values', async () => {
  validateDispatchArgs({ env: { FOO: 'bar', _A_1: '', Z9: 'value=with=equals' } });
  const badEnvs = [
    { 'FOO=BAR': '1' },
    { 'FOO\0': '1' },
    { 'FOO\nBAR': '1' },
    { '1BAD': '1' },
    { '': '1' },
    { ['A'.repeat(129)]: '1' },
    { GOOD: 'bad\0val' },
    { GOOD: 42 },
  ];
  for (const env of badEnvs) {
    assert.throws(() => validateDispatchArgs({ env }), { code: 'invalid-input' }, JSON.stringify(env));
  }

  let dispatched = 0;
  const dispatch = createRpcDispatcher({
    ctx: { sessions: new Map() },
    store: { audit() {} },
    hosts: {},
    workspaces: {},
    router: new SessionRouter(),
    profiles: {},
    git: {},
    transfers: {},
    coordinator: { async dispatchAgentRun() { dispatched += 1; return { run_id: 'r1' }; } },
  });
  await assert.rejects(
    dispatch('agent.dispatch', {
      op_id: 'op-1', environment_id: 'ws-1', session_id: 's1', backend: 'codex', env: { 'BAD=KEY': 'x' },
    }, undefined, 'owner-1'),
    { code: 'invalid-input' },
  );
  assert.equal(dispatched, 0);
});

test('#228 item 6a: DshLlmBridgeAdapter schedules gap replay when initial attach leaves buffered out-of-order events', async () => {
  const listeners = new Set();
  const attachSeqs = [];
  const coordinator = {
    async dispatchAgentRun() { return { run_id: 'run-gap-init', state: RunState.running }; },
    subscribe(_id, fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async controlAgentRun(_principal, req) {
      attachSeqs.push(req.last_seq);
      if (req.last_seq === 0) {
        // Out-of-order seq 3 arrives in liveBuffer before initial attach resolves.
        for (const fn of listeners) fn({ seq: 3, kind: 'assistant_delta', data: { text: 'C' } });
        return {
          run: { run_id: 'run-gap-init', state: RunState.running, last_seq: 1 },
          events: [{ seq: 1, kind: 'assistant_delta', data: { text: 'A' } }],
        };
      }
      return {
        run: { run_id: 'run-gap-init', state: RunState.completed, exit_code: 0, last_seq: 4 },
        events: [
          { seq: 2, kind: 'assistant_delta', data: { text: 'B' } },
          { seq: 3, kind: 'assistant_delta', data: { text: 'C' } },
          { seq: 4, kind: 'exited', data: { state: RunState.completed, exit_code: 0 } },
        ],
      };
    },
    get() { return { run_id: 'run-gap-init' }; },
  };
  const adapter = new DshLlmBridgeAdapter({
    coordinator,
    principal: 'owner-1',
    modelsForBackend: () => [{ id: 'z/m1', name: 'z/m1' }],
    resolveSessionEnv: () => ({ environment_id: 'ws-1' }),
    gapReplayBaseMs: 5,
    gapReplayMaxMs: 20,
  });

  const chunks = [];
  for await (const chunk of adapter.stream({
    provider: 'studio:claude-code', model: 'z/m1', sessionId: 's-gap-a',
    messages: [{ role: 'user', content: 'hi' }],
  })) {
    chunks.push(chunk);
  }
  assert.deepEqual(attachSeqs, [0, 1]);
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ABC');
  assert.equal(chunks.at(-1)?.reason?.kind, 'stop');
});

test('#228 item 6b: live-phase gap replay triggers bounded post-exit follow-up attach when exited arrives mid-replay', async () => {
  // Case 1: follow-up post-exit attach recovers seq 2 and finishes with stop.
  const runCase = async ({ recoverOnFollowUp }) => {
    const listeners = new Set();
    let attachCalls = 0;
    const coordinator = {
      async dispatchAgentRun() { return { run_id: 'run-gap-live', state: RunState.running }; },
      subscribe(_id, fn) { listeners.add(fn); return () => listeners.delete(fn); },
      async controlAgentRun(_principal, req) {
        attachCalls += 1;
        if (attachCalls === 1) {
          setTimeout(() => {
            for (const fn of listeners) fn({ seq: 3, kind: 'assistant_delta', data: { text: 'C' } });
          }, 5);
          return {
            run: { run_id: 'run-gap-live', state: RunState.running, last_seq: 1 },
            events: [{ seq: 1, kind: 'assistant_delta', data: { text: 'A' } }],
          };
        }
        if (attachCalls === 2) {
          // Exited arrives while live-phase gap attach is in flight; attach returns stale running snapshot.
          for (const fn of listeners) fn({ seq: 4, kind: 'exited', data: { state: RunState.completed, exit_code: 0 } });
          return {
            run: { run_id: 'run-gap-live', state: RunState.running, last_seq: 1 },
            events: [],
          };
        }
        if (recoverOnFollowUp) {
          return {
            run: { run_id: 'run-gap-live', state: RunState.completed, exit_code: 0, last_seq: 4 },
            events: [
              { seq: 2, kind: 'assistant_delta', data: { text: 'B' } },
              { seq: 3, kind: 'assistant_delta', data: { text: 'C' } },
              { seq: 4, kind: 'exited', data: { state: RunState.completed, exit_code: 0 } },
            ],
          };
        }
        // Unclosable gap: follow-up still returns stale snapshot; must terminate cleanly without looping.
        return {
          run: { run_id: 'run-gap-live', state: RunState.running, last_seq: 1 },
          events: [],
        };
      },
      get() { return { run_id: 'run-gap-live' }; },
    };
    const adapter = new DshLlmBridgeAdapter({
      coordinator,
      principal: 'owner-1',
      modelsForBackend: () => [{ id: 'z/m1', name: 'z/m1' }],
      resolveSessionEnv: () => ({ environment_id: 'ws-1' }),
      gapReplayBaseMs: 5,
      gapReplayMaxMs: 20,
    });
    const chunks = [];
    for await (const chunk of adapter.stream({
      provider: 'studio:claude-code', model: 'z/m1', sessionId: `s-gap-b-${recoverOnFollowUp}`,
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      chunks.push(chunk);
    }
    return { chunks, attachCalls };
  };

  const recovered = await runCase({ recoverOnFollowUp: true });
  assert.equal(recovered.attachCalls, 3);
  assert.equal(recovered.chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ABC');
  assert.equal(recovered.chunks.at(-1)?.reason?.kind, 'stop');

  const unclosable = await runCase({ recoverOnFollowUp: false });
  assert.equal(unclosable.attachCalls, 3, 'post-exit follow-up must be bounded to 1 retry');
  assert.equal(unclosable.chunks.at(-1)?.reason?.kind, 'error');
  assert.equal(unclosable.chunks.at(-1)?.reason?.failure?.code, 'REPLAY_INCOMPLETE');
});

test('#228 item 7: restoreState archives -journal alongside -wal/-shm and ignores non-positive ready.json pids', () => {
  const root = mkdtempSync(join(tmpdir(), 'as-r4h2-state-'));
  const stateDir = join(root, 'state');
  const snapDir = join(root, 'backup');
  try {
    const store = new Store(stateDir);
    store.close();
    backupState({ state: stateDir, out: snapDir, clock: () => new Date('2026-12-05T10:00:00Z') });

    // 1. Stale rollback journal in active state dir must be moved into previous-* on restore.
    const journalPath = join(stateDir, 'bindings.sqlite-journal');
    writeFileSync(journalPath, 'stale-journal-bytes', { mode: 0o600 });

    // 2. Non-positive or invalid pids in ready.json must NOT throw dsh-running or signal process groups (0, -1).
    let step = 0;
    for (const badPid of [0, -1, -999, null, '123']) {
      writeFileSync(join(stateDir, 'ready.json'), JSON.stringify({ pid: badPid }), { mode: 0o600 });
      const res = restoreState({
        from: snapDir,
        state: stateDir,
        clock: () => new Date(Date.UTC(2026, 11, 5, 10, ++step, 0)),
      });
      if (badPid === 0) {
        assert.equal(existsSync(journalPath), false, 'active bindings.sqlite-journal must be moved aside');
        assert.equal(readFileSync(join(res.previous_state, 'bindings.sqlite-journal'), 'utf8'), 'stale-journal-bytes');
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#228 item 8: host.remove(retire_offline_host:true) never revokes durable tokens before all workspace removals succeed', async () => {
  const makeFixture = ({ busyOnWs2 = false, failRemove = false } = {}) => {
    const events = [];
    const wsList = [
      { workspace_id: 'ws-1', name: 'one', host_id: 'h1', anchor_path: '/a/1', connection: { state: ChannelState.disconnected } },
      { workspace_id: 'ws-2', name: 'two', host_id: 'h1', anchor_path: '/a/2', connection: { state: ChannelState.disconnected } },
    ];
    const dispatch = createRpcDispatcher({
      ctx: { sessions: new Map() },
      store: { audit(_p, act, id, outcome) { events.push(['audit', act, id, outcome]); } },
      hosts: {
        get: () => ({ host_id: 'h1', name: 'node-1', open_environments: 0 }),
        async remove(_p, id) { events.push(['hosts.remove', id]); },
      },
      workspaces: {
        list: () => wsList,
        async inUse(_p, ws, opts) {
          events.push(['inUse', ws.workspace_id, opts.retireOfflineHost]);
          return busyOnWs2 && ws.workspace_id === 'ws-2' ? { reason: 'active-dsh-session' } : null;
        },
        async remove(_p, id, opts) {
          events.push(['ws.remove', id, opts.retire_offline_host]);
          if (failRemove) throw new StudioError('workspace-remove-failed', 'registry error');
        },
      },
      router: new SessionRouter(),
      profiles: { dropHost(id) { events.push(['profiles.dropHost', id]); } },
      git: { forget(a) { events.push(['git.forget', a]); } },
      transfers: { forget(a) { events.push(['transfers.forget', a]); } },
      daemons: {
        getClient: () => undefined,
        disconnectHost(id) { events.push(['daemons.disconnectHost', id]); },
      },
      daemonHub: {
        isOnline: () => false,
        revokeHostToken(id) { events.push(['daemonHub.revokeHostToken', id]); },
      },
      bootstrap: {
        revokeForHost(name) { events.push(['bootstrap.revokeForHost', name]); },
      },
      coordinator: { pruneWorkspace(id) { events.push(['coord.prune', id]); } },
    });
    return { dispatch, events };
  };

  // 1. Occupancy conflict on ws-2 aborts BEFORE removing ws-1 or revoking tokens.
  const fBusy = makeFixture({ busyOnWs2: true });
  await assert.rejects(fBusy.dispatch('host.remove', { host_id: 'h1', retire_offline_host: true }, undefined, 'owner-1'), { code: 'workspace-in-use' });
  assert.equal(fBusy.events.some(e => e[0] === 'ws.remove' || e[0] === 'hosts.remove' || e[0] === 'daemonHub.revokeHostToken' || e[0] === 'bootstrap.revokeForHost'), false);

  // 2. Failure inside workspaces.remove aborts BEFORE hosts.remove or revoking tokens.
  const fFail = makeFixture({ failRemove: true });
  await assert.rejects(fFail.dispatch('host.remove', { host_id: 'h1', retire_offline_host: true }, undefined, 'owner-1'), { code: 'workspace-remove-failed' });
  assert.equal(fFail.events.some(e => e[0] === 'hosts.remove' || e[0] === 'daemonHub.revokeHostToken' || e[0] === 'bootstrap.revokeForHost'), false);

  // 3. Success order: all ws.remove -> hosts.remove -> durable token revocations.
  const fOk = makeFixture();
  const res = await fOk.dispatch('host.remove', { host_id: 'h1', retire_offline_host: true }, undefined, 'owner-1');
  assert.deepEqual(res, { host_id: 'h1', removed: true, retired_workspaces: 2 });
  const names = fOk.events.map(e => e[0]);
  assert.ok(names.lastIndexOf('ws.remove') < names.indexOf('hosts.remove'));
  assert.ok(names.indexOf('hosts.remove') < names.indexOf('daemonHub.revokeHostToken'));
  assert.ok(names.indexOf('hosts.remove') < names.indexOf('bootstrap.revokeForHost'));
});

test('#228 item 14: storedSessionCwd and session.environment.status swallow persistence.stat() errors cleanly', async () => {
  assert.equal(await storedSessionCwd({ stat() { throw new Error('sync boom'); } }, 's1'), undefined);
  assert.equal(await storedSessionCwd({ async stat() { throw new Error('async boom'); } }, 's2'), undefined);

  const dispatch = createRpcDispatcher({
    ctx: { sessions: new Map() },
    store: { audit() {} },
    hosts: {},
    workspaces: { anchorsRoot: '/anchors' },
    router: new SessionRouter(),
    profiles: {},
    git: {},
    transfers: {},
    coordinator: {},
    getSessionPersistence: () => ({ async stat() { throw new Error('db locked'); } }),
  });
  assert.equal(await dispatch('session.environment.status', { session_id: 'cold-1' }, undefined, 'owner-1'), null);
});
