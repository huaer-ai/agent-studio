// Round-5 Batch I3 (#239 items 3, 4, 5, 9) regression tests:
// dsh-llm-bridge reasoningEffort precedence, rpc-dispatch live offline retirement checks,
// state.mjs atomic restoreState (self-restore guard, same-ms collision, rollback), and client error-text parity.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SessionRouter } from '../router/session-router.mjs';
import { RunState } from '../router/agent-run.mjs';
import { ChannelState, Store } from '../store.mjs';
import { installClientAssets } from '../client/assets.mjs';
import { EXTRA_ERRORS } from '../client/error-text.mjs';
import { TEXT } from '../client/i18n.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';
import { createRpcDispatcher } from './rpc-dispatch.mjs';
import { StateError, backupState, restoreState } from './state.mjs';

const SSH_ERROR_CODES = [
  'invalid-workspace-root',
  'invalid-node-path',
  'invalid-install-root',
  'invalid-claude-path',
  'invalid-codex-path',
  'invalid-agy-path',
  'invalid-opencode-path',
  'claude-not-executable',
  'codex-not-executable',
  'agy-not-executable',
  'opencode-not-executable',
];

test('#239 item 3: DshLlmBridgeAdapter gives sessionDefaults.reasoning_effort precedence over stale options.reasoningEffort', async () => {
  const dispatched = [];
  const coordinator = {
    async dispatchAgentRun(_p, params) {
      dispatched.push(params);
      return { run_id: `run-${dispatched.length}`, state: RunState.running };
    },
    subscribe() { return () => {}; },
    async controlAgentRun(_p, req) {
      return {
        run: { run_id: req.run_id, state: RunState.completed, exit_code: 0, last_seq: 1 },
        events: [{ seq: 1, kind: 'exited', data: { state: RunState.completed, exit_code: 0 } }],
      };
    },
    get(_p, id) { return { run_id: id }; },
  };
  const sessionDefaults = new Map([
    ['s-override', { backend: 'codex', model: 'p/m2', reasoning_effort: 'high' }],
    ['s-clear', { backend: 'codex', model: 'p/m2', reasoning_effort: undefined }],
    ['s-other-backend', { backend: 'claude-code', model: 'p/c1', reasoning_effort: 'low' }],
  ]);
  const adapter = new DshLlmBridgeAdapter({
    coordinator,
    principal: 'owner-1',
    sessionDefaults,
    resolveSessionEnv: () => ({ environment_id: 'ws-1' }),
  });

  const runTurn = async (sessionId, opts) => {
    for await (const _chunk of adapter.stream({
      provider: 'studio:codex',
      sessionId,
      model: 'p/m1',
      messages: [{ role: 'user', content: 'hi' }],
      ...opts,
    })) { /* drain */ }
    return dispatched.at(-1);
  };

  const d1 = await runTurn('s-override', { reasoningEffort: 'low' });
  assert.equal(d1.model, 'p/m2');
  assert.equal(d1.reasoning_effort, 'high', 'sessionDefaults reasoning_effort must override stale options.reasoningEffort');

  const d2 = await runTurn('s-clear', { reasoningEffort: 'high' });
  assert.equal(d2.model, 'p/m2');
  assert.equal(d2.reasoning_effort, '', 'switching model without effort must clear stale options.reasoningEffort');

  const d3 = await runTurn('s-other-backend', { reasoningEffort: 'medium' });
  assert.equal(d3.model, 'p/m1');
  assert.equal(d3.reasoning_effort, 'medium', 'unrelated backend default must fall back to options.reasoningEffort');

  const d4 = await runTurn('s-none', { reasoningEffort: 'low' });
  assert.equal(d4.model, 'p/m1');
  assert.equal(d4.reasoning_effort, 'low');
});

test('#239 item 4: host.remove(retire_offline_host:true) checks live open_environments, live reconnection, and concurrent workspace creation', async () => {
  const makeDispatch = ({ openEnvs = 0, wsList, onInUse } = {}) => {
    const events = [];
    const state = { openEnvs, workspaces: wsList };
    const dispatch = createRpcDispatcher({
      ctx: { sessions: new Map() },
      store: { audit() {} },
      hosts: {
        // Real HostProvider.get omits open_environments; only HostProvider.list computes it.
        get: () => ({ host_id: 'h1', name: 'node-1' }),
        list: () => [{ host_id: 'h1', name: 'node-1', open_environments: state.openEnvs }],
        async remove(_p, id) { events.push(['hosts.remove', id]); },
      },
      workspaces: {
        list: () => [...state.workspaces],
        async inUse(_p, ws) {
          events.push(['inUse', ws.workspace_id]);
          onInUse?.(state, ws);
          return null;
        },
        async remove(_p, id) { events.push(['ws.remove', id]); },
      },
      router: new SessionRouter(),
      profiles: { dropHost(id) { events.push(['profiles.dropHost', id]); } },
      git: { forget() {} },
      transfers: { forget() {} },
      daemons: { getClient: () => undefined, disconnectHost() {} },
      daemonHub: { isOnline: () => false, revokeHostToken(id) { events.push(['revoke', id]); } },
      bootstrap: { revokeForHost(name) { events.push(['revokeBootstrap', name]); } },
      coordinator: { pruneWorkspace() {} },
    });
    return { dispatch, events };
  };

  // 1. Live open_environments from hosts.list blocks retirement even though hosts.get omits it.
  const fOpen = makeDispatch({
    openEnvs: 1,
    wsList: [{ workspace_id: 'ws-1', name: 'one', host_id: 'h1', anchor_path: '/a/1', connection: { state: ChannelState.disconnected } }],
  });
  await assert.rejects(fOpen.dispatch('host.remove', { host_id: 'h1', retire_offline_host: true }, undefined, 'owner-1'), { code: 'host-online-cannot-retire' });
  assert.equal(fOpen.events.length, 0);

  // 2. Host reconnecting during workspaces.inUse() must be caught by live re-check before any deletion.
  const fReconnect = makeDispatch({
    openEnvs: 0,
    wsList: [{ workspace_id: 'ws-1', name: 'one', host_id: 'h1', anchor_path: '/a/1', connection: { state: ChannelState.disconnected } }],
    onInUse(state) { state.workspaces[0] = { ...state.workspaces[0], connection: { state: ChannelState.connected } }; },
  });
  await assert.rejects(fReconnect.dispatch('host.remove', { host_id: 'h1', retire_offline_host: true }, undefined, 'owner-1'), { code: 'host-online-cannot-retire' });
  assert.equal(fReconnect.events.some(e => e[0] === 'ws.remove' || e[0] === 'hosts.remove' || e[0] === 'revoke'), false);

  // 3. New workspace created concurrently during workspaces.inUse() must abort instead of leaving/deleting unchecked workspaces.
  const fConcurrentWs = makeDispatch({
    openEnvs: 0,
    wsList: [{ workspace_id: 'ws-1', name: 'one', host_id: 'h1', anchor_path: '/a/1', connection: { state: ChannelState.disconnected } }],
    onInUse(state) {
      state.workspaces.push({ workspace_id: 'ws-2', name: 'two', host_id: 'h1', anchor_path: '/a/2', connection: { state: ChannelState.disconnected } });
    },
  });
  await assert.rejects(fConcurrentWs.dispatch('host.remove', { host_id: 'h1', retire_offline_host: true }, undefined, 'owner-1'), { code: 'host-has-workspaces' });
  assert.equal(fConcurrentWs.events.some(e => e[0] === 'ws.remove' || e[0] === 'hosts.remove' || e[0] === 'revoke'), false);
});

test('#239 item 5: restoreState blocks self-restore, survives same-ms collisions, and rolls back on copy/rename failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'as-r5i3-state-'));
  const stateDir = join(root, 'state');
  const backupDir = join(root, 'backup');
  const stateLink = join(root, 'state-link');
  const readHostNames = dbPath => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { return db.prepare('SELECT name FROM hosts ORDER BY name').all().map(r => r.name); }
    finally { db.close(); }
  };
  try {
    const store = new Store(stateDir);
    const addHost = (id, name) => store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,tools_json,created_at,updated_at)
       VALUES(?,?,?,'ssh',?,'[]','ready',1,'{}','t','t')`,
    ).run(id, store.principal, name, name);
    addHost('h1', 'alpha');
    const origTokens = JSON.stringify({ h1: 'a'.repeat(64) });
    writeFileSync(join(stateDir, 'daemon-tokens.json'), origTokens, { mode: 0o600 });
    backupState({ state: stateDir, out: backupDir, clock: () => new Date('2026-12-19T00:00:00.000Z') });

    // Advance live state after backup.
    addHost('h2', 'later');
    const liveTokens = JSON.stringify({ h1: 'b'.repeat(64) });
    writeFileSync(join(stateDir, 'daemon-tokens.json'), liveTokens, { mode: 0o600 });
    store.close();
    symlinkSync(stateDir, stateLink);

    // 1. Self-restore (direct and via symlink) must fail cleanly without touching live state.
    assert.throws(() => restoreState({ from: stateDir, state: stateDir }), err => err instanceof StateError && err.code === 'invalid-state-path');
    assert.throws(() => restoreState({ from: stateLink, state: stateDir }), err => err instanceof StateError && err.code === 'invalid-state-path');
    assert.deepEqual(readHostNames(join(stateDir, 'bindings.sqlite')), ['alpha', 'later']);

    // 2. Staging copy failure leaves live state untouched, creates no previous-* dir, and cleans up staged temps.
    let copyCalls = 0;
    assert.throws(() => restoreState({
      from: backupDir,
      state: stateDir,
      clock: () => new Date('2026-12-19T01:00:00.000Z'),
      copyFile(src, dst) {
        copyCalls += 1;
        if (copyCalls === 2) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        copyFileSync(src, dst);
      },
    }), { code: 'ENOSPC' });
    assert.deepEqual(readHostNames(join(stateDir, 'bindings.sqlite')), ['alpha', 'later']);
    assert.equal(readFileSync(join(stateDir, 'daemon-tokens.json'), 'utf8'), liveTokens);
    assert.equal(readdirSync(stateDir).some(n => n.startsWith('previous-') || n.startsWith('.restore-')), false);

    // 3. Failure while moving staged files into place rolls back live state and cleans up previous-* and temps.
    let stagedRenames = 0;
    assert.throws(() => restoreState({
      from: backupDir,
      state: stateDir,
      clock: () => new Date('2026-12-19T02:00:00.000Z'),
      rename(src, dst) {
        if (src.includes('.restore-')) {
          stagedRenames += 1;
          if (stagedRenames === 2) throw Object.assign(new Error('rename io error'), { code: 'EIO' });
        }
        renameSync(src, dst);
      },
    }), { code: 'EIO' });
    assert.deepEqual(readHostNames(join(stateDir, 'bindings.sqlite')), ['alpha', 'later']);
    assert.equal(readFileSync(join(stateDir, 'daemon-tokens.json'), 'utf8'), liveTokens);
    assert.equal(readdirSync(stateDir).some(n => n.startsWith('previous-') || n.startsWith('.restore-')), false);

    // 4. Two restores in the exact same millisecond create distinct previous-* directories without collision.
    const sameClock = () => new Date('2026-12-19T03:00:00.000Z');
    const r1 = restoreState({ from: backupDir, state: stateDir, clock: sameClock });
    const r2 = restoreState({ from: backupDir, state: stateDir, clock: sameClock });
    assert.match(r1.previous_state, /previous-2026-12-19T03-00-00-000Z$/);
    assert.match(r2.previous_state, /previous-2026-12-19T03-00-00-000Z-1$/);
    assert.equal(existsSync(r1.previous_state), true);
    assert.equal(existsSync(r2.previous_state), true);
    assert.deepEqual(readHostNames(join(stateDir, 'bindings.sqlite')), ['alpha']);
    assert.equal(readFileSync(join(stateDir, 'daemon-tokens.json'), 'utf8'), origTokens);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#239 item 9: client/error-text.mjs provides aligned EN/ZH copy for all 11 SSH StudioError codes and inlines cleanly', () => {
  assert.deepEqual(Object.keys(EXTRA_ERRORS.en).sort(), Object.keys(EXTRA_ERRORS.zh).sort());
  assert.deepEqual(Object.keys(TEXT.en.errors).sort(), Object.keys(TEXT.zh.errors).sort());
  for (const code of SSH_ERROR_CODES) {
    assert.equal(typeof EXTRA_ERRORS.en[code], 'string', `missing EN ${code}`);
    assert.equal(typeof EXTRA_ERRORS.zh[code], 'string', `missing ZH ${code}`);
    assert.ok(TEXT.en.errors[code].trim().length > 0, `empty EN ${code}`);
    assert.ok(TEXT.zh.errors[code].trim().length > 0, `empty ZH ${code}`);
  }
  const routes = new Map();
  const dispose = installClientAssets({
    webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
    admit: () => true,
  });
  try {
    let body = '';
    const res = {
      statusCode: 0,
      setHeader() {},
      end(chunk) { body = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? ''); },
    };
    routes.get('/agent-studio-assets/i18n.mjs')({ method: 'GET' }, res);
    assert.equal(res.statusCode, 200);
    for (const code of SSH_ERROR_CODES) {
      assert.ok(body.includes(`'${code}':`), `inlined i18n.mjs missing ${code}`);
    }
  } finally {
    dispose();
  }
});
