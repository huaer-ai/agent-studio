import test from 'node:test';
import assert from 'node:assert/strict';
import { installOrchestratorTools } from './orchestrator-tools.mjs';
import { createRpcDispatcher } from './rpc-dispatch.mjs';
import { execute } from './commands.mjs';
import { createServer } from './mcp-server.mjs';
import { UsageError } from './args.mjs';
import { ChannelState, EnvironmentKind, EnvironmentState, StudioError } from '../store.mjs';

test('#107: session target uses the live or persisted anchor, never an execution path or previous run', async () => {
  const sessions = new Map([['a', { header: { cwd: '/anchors/one/src' } }], ['local', { header: { cwd: '/workspace' } }]]);
  const stored = new Map([['b', { header: { cwd: '/anchors/two' }, cwd: '/workspace' }], ['legacy', { cwd: '/anchors/one' }]]);
  const ws = { kind: EnvironmentKind.sandbox, name: 'receipts', host_id: 'h1', state: EnvironmentState.ready,
    remote_root: '/private/path', container_id: 'private-id', connection: { state: ChannelState.connected } };
  const dispatch = createRpcDispatcher({
    ctx: { sessions, workingDirectory: { get: () => '/workspace' } },
    getSessionPersistence: () => ({ stat: async id => stored.get(id) }),
    router: { locate: cwd => cwd.startsWith('/anchors/') ? { anchor: cwd.split('/').slice(0, 3).join('/') } : undefined },
    workspaces: { byAnchor: (owner, anchor) => owner !== 'owner' ? undefined : anchor === '/anchors/one' ? ws : { ...ws, name: 'other' } },
    hosts: { get(owner, id) { assert.deepEqual([owner, id], ['owner', 'h1']); return { name: 'builder', alias: 'private' }; } },
  });
  const status = (session_id, extra, owner = 'owner') => dispatch('session.environment.status', { session_id, ...extra }, undefined, owner);
  const view = { host: 'builder', kind: EnvironmentKind.sandbox, name: ws.name, connected: true, offline: false };
  assert.deepEqual(await status('a'), view);
  assert.deepEqual(await status('b'), { ...view, name: 'other' });
  assert.deepEqual(await status('legacy'), view);
  assert.equal(await status('local'), null);
  assert.equal(await status('missing'), null);
  await assert.rejects(status('a', { workspace_id: 'two' }), { code: 'unknown-field' });
  await assert.rejects(status('a', { cwd: '/anchors/two' }), { code: 'unknown-field' });
  assert.deepEqual(await status('a', {}, 'different-owner'), { removed: true });
  ws.connection = { state: ChannelState.suspended, code: 'daemon-offline' };
  assert.deepEqual(await status('a'), { ...view, connected: false, offline: true });
  ws.connection = { state: ChannelState.suspended, code: 'host-identity-changed' };
  assert.deepEqual(await status('a'), { ...view, connected: false });
  ws.connection = { state: ChannelState.connected };
  assert.deepEqual(await status('a'), view);
  ws.tombstone = true;
  assert.deepEqual(await status('a'), { removed: true });
});

test('#53: installOrchestratorTools blocks studio_* inside managed workspace/sandbox sessions and omits raw sandbox.create/remove', async () => {
  const registered = [];
  const invoked = [];
  const fakeCtx = {
    tools: { register(def) { registered.push(def); return () => {}; } },
    workingDirectory: { get: s => s?.cwd },
  };
  let currentAct;
  const installed = installOrchestratorTools(fakeCtx, {
    router: { locate: cwd => (cwd?.startsWith('/anchors/') ? { anchor: '/anchors/ws1' } : undefined) },
    acts: { current: () => currentAct },
    invoke: async (m, p) => { invoked.push([m, p]); return { ok: true }; },
  });
  assert.equal(installed.names.includes('studio_sandbox_create'), false);
  assert.equal(installed.names.includes('studio_sandbox_remove'), false);

  const wsCreate = registered.find(t => t.name === 'studio_workspace_create');
  // Inside a workspace session (via exec.agent.session.header.cwd) -> rejected!
  await assert.rejects(
    wsCreate.execute({ host_id: 'h1', root: '/', name: 'pwn', kind: 'host' }, { agent: { session: { header: { cwd: '/anchors/ws1' } } } }),
    err => err?.code === 'forbidden-in-workspace-session',
  );
  // Inside a managed act context -> rejected!
  currentAct = { anchor: '/anchors/ws1' };
  await assert.rejects(
    wsCreate.execute({ host_id: 'h1', root: '/', name: 'pwn', kind: 'host' }, {}),
    err => err?.code === 'forbidden-in-workspace-session',
  );
  currentAct = undefined;
  assert.equal(invoked.length, 0);

  // Outside workspace session (central orchestrator) -> allowed!
  const res = await wsCreate.execute({ host_id: 'h1', root: '/proj', name: 'ok' }, { agent: { session: { header: { cwd: '/central/home' } } } });
  assert.deepEqual(res, { ok: true });
  assert.equal(invoked.length, 1);
  installed.dispose();
});

test('#53 & #54: rpc-dispatch blocks raw sandbox.create/remove, enforces host ownership, keeps egress.status read-only, orders host.remove, confines diag.spawn, and wires git.push/pull', async () => {
  const events = [];
  let ensureCalled = 0;
  let removeFails = true;
  const hostsMap = new Map([['h1', { host_id: 'h1', name: 'box-1', state: 'ready', transport: 'ssh' }]]);
  const dispatch = createRpcDispatcher({
    ctx: { subprocess: { spawn: () => { throw new Error('should not spawn on central'); } } },
    store: { audit: () => {} },
    hosts: {
      get: (p, id) => {
        if (p !== 'owner' || !hostsMap.has(id)) throw new StudioError('host-not-found');
        return hostsMap.get(id);
      },
      remove: async (p, id) => {
        events.push('hosts.remove');
        if (removeFails) throw new StudioError('host-has-workspaces');
        hostsMap.delete(id);
      },
    },
    workspaces: {
      list: () => [],
      get: (p, id) => ({ workspace_id: id, host_id: 'h1', kind: 'host', anchor_path: '/anchors/ws1' }),
    },
    router: { locate: cwd => (cwd === '/anchors/ws1' ? { anchor: '/anchors/ws1' } : undefined) },
    profiles: {
      assigned: () => null,
      dropHost: () => events.push('dropHost'),
      gitCredentials: async () => [{ host: 'github.com', username: 'u', token: 't' }],
      gitHosts: () => ['github.com'],
    },
    git: {
      for: () => ({
        push: async opts => ({ pushed: true, creds: opts.credentials.length }),
        pull: async opts => ({ pulled: true, creds: opts.credentials.length }),
      }),
    },
    transfers: {},
    daemons: {
      ensureConnected: async () => { ensureCalled += 1; return { info: async () => ({}), egressStatus: async () => ({}), listSandboxes: async () => [], inspectSandbox: async () => ({}) }; },
      getClient: () => undefined,
      disconnectHost: () => events.push('disconnectHost'),
    },
    daemonHub: { revokeHostToken: () => events.push('revokeHostToken') },
    bootstrap: { revokeForHost: name => events.push(`revokeBootstrap:${name}`) },
    coordinator: { controlAgentRun: async (_p, input) => ({ ok: true, last_seq: input.last_seq }) },
    sessionDefaults: new Map(),
  });

  // Raw sandbox.create & sandbox.remove rejected
  await assert.rejects(dispatch('sandbox.create', { host_id: 'h1', env_id: 'e1', workspace_root: '/x', image: 'img' }, undefined, 'owner'), err => err.code === 'use-workspace-api');
  await assert.rejects(dispatch('sandbox.remove', { host_id: 'h1', container_id: 'c1' }, undefined, 'owner'), err => err.code === 'use-workspace-api');

  // Cross-principal rejected on daemon.info / egress.status / sandbox.list / sandbox.inspect
  await assert.rejects(dispatch('daemon.info', { host_id: 'h1' }, undefined, 'other'), err => err.code === 'host-not-found');
  await assert.rejects(dispatch('sandbox.list', { host_id: 'h1' }, undefined, 'other'), err => err.code === 'host-not-found');

  // egress.status does NOT trigger ensureConnected when offline
  await assert.rejects(dispatch('egress.status', { host_id: 'h1' }, undefined, 'owner'), err => err.code === 'daemon-offline');
  assert.equal(ensureCalled, 0);

  // host.remove does NOT disconnect or revoke token if hosts.remove fails; DOES after success
  await assert.rejects(dispatch('host.remove', { host_id: 'h1' }, undefined, 'owner'), err => err.code === 'host-has-workspaces');
  assert.deepEqual(events, ['hosts.remove']);
  events.length = 0;
  removeFails = false;
  await dispatch('host.remove', { host_id: 'h1' }, undefined, 'owner');
  assert.deepEqual(events, ['hosts.remove', 'disconnectHost', 'revokeHostToken', 'revokeBootstrap:box-1', 'dropHost']);

  // diag.spawn rejects central host cwd
  const prevDiag = process.env.AGENT_STUDIO_DIAGNOSTICS;
  process.env.AGENT_STUDIO_DIAGNOSTICS = '1';
  try {
    await assert.rejects(dispatch('diag.spawn', { cwd: '/tmp', argv: ['id'] }, undefined, 'owner'), err => err.code === 'outside-workspace');
  } finally {
    if (prevDiag === undefined) delete process.env.AGENT_STUDIO_DIAGNOSTICS;
    else process.env.AGENT_STUDIO_DIAGNOSTICS = prevDiag;
  }

  // git.push & git.pull wired through owner RPC (#54)
  assert.deepEqual(await dispatch('git.push', { workspace_id: 'ws1' }, undefined, 'owner'), { pushed: true, creds: 1 });
  assert.deepEqual(await dispatch('git.pull', { workspace_id: 'ws1' }, undefined, 'owner'), { pulled: true, creds: 1 });

  // #49: agent.control rejects invalid last_seq at RPC boundary
  for (const bad of ['typo', -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, NaN]) {
    await assert.rejects(dispatch('agent.control', { op_id: 'o1', run_id: 'r1', command: 'attach', last_seq: bad }, undefined, 'owner'), err => err.code === 'invalid-input');
  }
  assert.deepEqual(await dispatch('agent.control', { op_id: 'o1', run_id: 'r1', command: 'attach', last_seq: 4 }, undefined, 'owner'), { ok: true, last_seq: 4 });
});

test('#49: CLI --last-seq and MCP agent_control reject invalid/unsafe values and accept valid non-negative safe integers', async () => {
  const calls = [];
  const io = { call: async (m, p) => { calls.push([m, p]); return { events: [] }; } };
  for (const bad of ['typo', '-1', '+4', '4.0', '1e2', ' 4', '4 ', '9007199254740992', '']) {
    await assert.rejects(execute(['agent', 'control', 'run-1', '--command', 'attach', '--last-seq', bad], io), UsageError, bad);
  }
  assert.equal(calls.length, 0);

  await execute(['agent', 'control', 'run-1', '--command', 'attach', '--last-seq', '0004'], io);
  await execute(['agent', 'control', 'run-1', '--command', 'attach', '--last-seq', '0'], io);
  await execute(['agent', 'control', 'run-1', '--command', 'attach', '--last-seq', String(Number.MAX_SAFE_INTEGER)], io);
  await execute(['agent', 'control', 'run-1', '--command', 'attach'], io);
  assert.deepEqual(calls.map(c => c[1].last_seq), [4, 0, Number.MAX_SAFE_INTEGER, undefined]);

  // MCP server rejects MAX_SAFE_INTEGER + 1 and negative/string values before calling owner RPC
  let mcpCalls = 0;
  const server = createServer({ call: async () => { mcpCalls += 1; return { events: [] }; }, allowOrchestrator: true });
  await server.handle({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  for (const bad of [Number.MAX_SAFE_INTEGER + 1, -1, 1.5, 'typo']) {
    const resp = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'agent_control', arguments: { op_id: 'o1', run_id: 'r1', command: 'attach', last_seq: bad } } });
    assert.equal(resp.result?.isError, true, String(bad));
  }
  assert.equal(mcpCalls, 0);
  const okResp = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agent_control', arguments: { op_id: 'o1', run_id: 'r1', command: 'attach', last_seq: Number.MAX_SAFE_INTEGER } } });
  assert.equal(okResp.result?.isError, false);
  assert.equal(mcpCalls, 1);
});
