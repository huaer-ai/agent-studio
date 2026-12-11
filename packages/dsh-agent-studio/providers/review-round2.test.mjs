import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentKind, HostState, Store, now } from '../store.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';
import { DaemonSubprocess } from '../hosts/daemon-subprocess.mjs';
import { DaemonHub } from '../hosts/daemon-hub.mjs';
import { renderBootstrapScript } from '../hosts/bootstrap-script.mjs';
import { createRpcDispatcher } from '../cli/rpc-dispatch.mjs';
import { listCatalogModelsForBackend } from '../cli/plugin-helpers.mjs';
import { createServer as createMcpServer } from '../cli/mcp-server.mjs';
import { createHostsTab } from '../client/hosts-tab.mjs';
import { dictionary } from '../client/i18n.mjs';

function makeTempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-rev2-'));
  const store = new Store(join(dir, 'studio.db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store };
}

function seedHost(store, { host_id = 'host-1', name = 'h1', state = HostState.ready, identity = 'a'.repeat(64), docker = 1, error_code = null } = {}) {
  const at = now();
  store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,docker_ready,tools_json,error_code,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    host_id, store.principal, name, 'ssh', name, '[]', state, 1, identity, docker,
    JSON.stringify({ reverse_ws: true, daemon_managed: true }), error_code, at, at,
  );
}

describe('PR #73 Review Round-2 Fixes (B1, B2, B3, B4, N-a, N-d, #74, #75)', () => {
  it('B1 & B2 (Node DaemonSubprocess): serializes stdin in FIFO order, propagates execStdin errors, and waits for started before execKill', async () => {
    const events = [];
    let emitExec;
    let resolveStart;
    const startedGate = new Promise(r => { resolveStart = r; });
    const fakeDaemon = {
      onNotification(m, fn) { if (m === 'exec.event') emitExec = fn; return () => {}; },
      onClose() { return () => {}; },
      async execStart(p) {
        events.push(['start', p.id]);
        await startedGate;
        events.push(['started', p.id]);
        return { pid: 1234 };
      },
      async execStdin(p) {
        const text = p.data_b64 ? Buffer.from(p.data_b64, 'base64').toString('utf8') : '';
        events.push(['stdin', text, p.eof]);
        if (text === 'FAIL') throw new Error('daemon-busy');
        return { ok: true };
      },
      async execKill(id) { events.push(['kill', id]); return { ok: true }; },
    };
    const sub = new DaemonSubprocess(fakeDaemon);

    // B2: terminate() called while exec.start is still in flight waits until started settles, then sends execKill.
    const ac = new AbortController();
    const p1 = sub.spawn({ argv: ['sleep', '5'], cwd: '/', stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }, signal: ac.signal });
    ac.abort();
    assert.equal(events.filter(e => e[0] === 'kill').length, 0, 'kill must wait for exec.start to settle');
    resolveStart();
    await new Promise(r => setTimeout(r, 15));
    assert.deepEqual(events.map(e => e[0]), ['start', 'started', 'kill']);
    emitExec({ id: p1.id, kind: 'exit', exit_code: 0 });
    await p1.done;

    // B1: sequential writes preserve order and surface exec.stdin error to callback instead of swallowing.
    events.length = 0;
    const p2 = sub.spawn({ argv: ['cat'], cwd: '/', stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' } });
    await new Promise((res, rej) => p2.stdin.write('first', e => (e ? rej(e) : res())));
    await new Promise((res, rej) => p2.stdin.write('second', e => (e ? rej(e) : res())));
    const errSeen = await new Promise(res => {
      p2.stdin.once('error', err => res(err));
      p2.stdin.write('FAIL', err => { if (err) res(err); });
    });
    assert.match(String(errSeen?.message), /daemon-busy/);
    assert.deepEqual(events.filter(e => e[0] === 'stdin'), [['stdin', 'first', false], ['stdin', 'second', false], ['stdin', 'FAIL', false]]);
    emitExec({ id: p2.id, kind: 'exit', exit_code: 0 });
    await p2.done;
  });

  it('B3 (K4): DaemonHub never writes hosts.state and preserves unrelated error_code on Reverse WS connect', async t => {
    const { dir, store } = makeTempStore(t);
    const idA = 'a'.repeat(64);
    const idB = 'b'.repeat(64);
    seedHost(store, { host_id: 'host-k4', name: 'hk4', state: HostState.ready, identity: idA, error_code: 'host-profile-sync-failed' });
    const mismatches = [];
    const onlines = [];
    const hub = new DaemonHub({
      store,
      daemons: { registerClient() {}, disconnectHost() {}, clients: new Map() },
      root: dir,
      onIdentityMismatch: async (hid, gen) => mismatches.push({ hid, gen }),
      onHostOnline: async hid => onlines.push(hid),
    });
    const token = hub.issueHostToken('host-k4');
    let upgradeHandler;
    hub.mount({ registerUpgrade({ handler }) { upgradeHandler = handler; return () => {}; } });

    const encodeClientTextFrame = text => {
      const payload = Buffer.from(text, 'utf8');
      const mask = Buffer.from([1, 2, 3, 4]);
      const hdr = payload.length < 126
        ? Buffer.from([0x81, 0x80 | payload.length])
        : Buffer.from([0x81, 0xfe, (payload.length >> 8) & 0xff, payload.length & 0xff]);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
      return Buffer.concat([hdr, mask, masked]);
    };
    const dial = identity => new Promise(resolve => {
      const sock = new EventEmitter();
      sock.destroyed = false;
      sock.end = () => { sock.destroyed = true; sock.emit('close'); };
      sock.destroy = () => { sock.destroyed = true; sock.emit('close'); };
      let handshakeDone = false;
      sock.write = chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (!handshakeDone) { handshakeDone = true; return true; }
        const text = buf.subarray(buf[1] === 126 ? 4 : 2).toString('utf8');
        const req = JSON.parse(text.trim());
        if (req.method === 'daemon.info') {
          const reply = JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { identity, arch: 'linux/amd64', hostname: 'box1', docker: { available: true, rootless: false }, tools: {} } }) + '\n';
          queueMicrotask(() => { sock.emit('data', encodeClientTextFrame(reply)); resolve(sock); });
        }
        return true;
      };
      const key = Buffer.from('0123456789abcdef').toString('base64');
      assert.ok(createHash('sha1').update(key).digest('base64'));
      upgradeHandler({
        headers: {
          upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': key, 'sec-websocket-version': '13',
          authorization: `Bearer ${token}`, 'x-agent-studio-host-id': 'host-k4', 'x-agent-studio-arch': 'linux/amd64',
        },
      }, sock, Buffer.alloc(0));
    });

    // 1. Matching identity reconnect: must NOT overwrite hosts.state OR clear host-profile-sync-failed!
    const okSock = await dial(idA);
    await new Promise(r => setTimeout(r, 30));
    assert.deepEqual(onlines, ['host-k4']);
    let row = store.db.prepare('SELECT state, generation, error_code FROM hosts WHERE host_id=?').get('host-k4');
    assert.equal(row.state, HostState.ready);
    assert.equal(row.error_code, 'host-profile-sync-failed', 'hub must NOT clear unrelated profile sync error_code');
    okSock.destroy();
    await new Promise(r => setTimeout(r, 20));

    // 2. Identity mismatch while offline: updates generation & error_code WITHOUT mutating hosts.state (K4)!
    await dial(idB);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(mismatches.length, 1);
    row = store.db.prepare('SELECT state, generation, error_code FROM hosts WHERE host_id=?').get('host-k4');
    assert.equal(row.state, HostState.ready, 'hub must NEVER mutate hosts.state (K4)');
    assert.equal(row.generation, 2);
    assert.equal(row.error_code, 'host-identity-changed');

    // 3. Round-2 Blocker 2 (#37/#60): legitimate original host (idA) reconnects -> clears ONLY host-identity-changed
    // (still never mutating hosts.state) so Profile sync & WorkspaceProvider.reconnectSuspendedOnHost recover cleanly!
    const anchor = join(dir, 'anchors', 'ws-k4', 'proj');
    const at = now();
    store.db.prepare(`INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,generation,state,tombstone,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,0,?,?)`).run('ws-k4', store.principal, 'proj', 'host-k4', EnvironmentKind.host, '/srv/proj', anchor, 3, 'ready', at, at);
    const router = new SessionRouter();
    let opened = 0;
    const wp = new WorkspaceProvider({
      store,
      router,
      anchorsRoot: join(dir, 'anchors'),
      registry: { create: async () => ({ id: 'dsh-k4' }), delete: async () => {} },
      hosts: {
        environments: new Map(),
        onEvent: () => () => {},
        openEnvironment: async () => {
          opened += 1;
          return {
            key: 'ws:ws-k4', generation: 2,
            fs: { resolve: async () => '/srv/proj', stat: async () => ({ type: 'directory' }) },
            subprocess: {}, sandbox: {}, sandboxPolicy: {},
            lost: new Promise(() => {}), close: async () => {},
          };
        },
      },
    });
    wp.setConnection('ws-k4', ChannelState.suspended, 'host-identity-changed');
    router.suspendWorkspace(anchor, 'host-identity-changed');

    const recoveredSock = await dial(idA);
    await new Promise(r => setTimeout(r, 30));
    row = store.db.prepare('SELECT state, generation, error_code FROM hosts WHERE host_id=?').get('host-k4');
    assert.equal(row.state, HostState.ready, 'hub must NEVER mutate hosts.state (K4)');
    assert.equal(row.error_code, null, 'verified original host reconnect must clear host-identity-changed');
    await wp.reconnectSuspendedOnHost('host-k4');
    assert.equal(opened, 1, 'reconnectSuspendedOnHost must recover workspace once original host is verified online');
    assert.equal(wp.get(store.principal, 'ws-k4').connection.state, ChannelState.connected);
    recoveredSock.destroy();
    await wp.dispose();

    const hubSrc = readFileSync(new URL('../hosts/daemon-hub.mjs', import.meta.url), 'utf8');
    assert.equal(/UPDATE\s+hosts\s+SET[^;]*\bstate\s*=/i.test(hubSrc), false, 'daemon-hub.mjs must NEVER write hosts.state (K4)');
    hub.dispose();
  });

  it('B4: host.remove(retire_offline_host) rejects online hosts, workspace.remove rejects retire_offline_host, and UI hides retire while online', async t => {
    const { dir, store } = makeTempStore(t);
    seedHost(store, { host_id: 'host-on', name: 'online-host', state: HostState.ready, error_code: 'host-profile-sync-failed' });
    let hostOnline = true;
    const removedWs = [];
    const removedHosts = [];
    const router = new SessionRouter();
    const dispatch = createRpcDispatcher({
      ctx: { logger: { warn() {}, info() {} }, sessions: { get: () => undefined } },
      store,
      router,
      hosts: {
        get: (_p, id) => ({ host_id: id, name: 'online-host', state: HostState.ready, daemon_online: hostOnline, open_environments: hostOnline ? 1 : 0 }),
        remove: async (_p, id) => { removedHosts.push(id); },
      },
      workspaces: {
        list: () => [{ workspace_id: 'ws-1', host_id: 'host-on', anchor_path: join(dir, 'anchors', 'ws-1'), connection: { state: hostOnline ? 'connected' : 'suspended' } }],
        anyLiveRow: () => ({ workspace_id: 'ws-1', anchor_path: join(dir, 'anchors', 'ws-1') }),
        remove: async (_p, id, opts) => { removedWs.push({ id, opts }); },
      },
      profiles: { assigned: () => null, dropHost() {} },
      git: { forget() {} },
      transfers: { forget() {} },
      daemons: { getClient: () => (hostOnline ? {} : undefined), disconnectHost() {} },
      daemonHub: { isOnline: () => hostOnline, revokeHostToken() {} },
      bootstrap: { revokeForHost() {} },
    });

    // 1. Online host cannot be retired offline.
    await assert.rejects(
      () => dispatch('host.remove', { host_id: 'host-on', retire_offline_host: true }, undefined, store.principal),
      err => err.code === 'host-online-cannot-retire',
    );
    assert.deepEqual(removedWs, []);
    assert.deepEqual(removedHosts, []);

    // 2. workspace.remove rejects retire_offline_host altogether.
    await assert.rejects(
      () => dispatch('workspace.remove', { workspace_id: 'ws-1', retire_offline_host: true }, undefined, store.principal),
      err => err.code === 'unknown-field',
    );

    // 3. Once genuinely offline, host.remove(retire_offline_host:true) succeeds.
    hostOnline = false;
    const res = await dispatch('host.remove', { host_id: 'host-on', retire_offline_host: true }, undefined, store.principal);
    assert.equal(res.removed, true);
    assert.equal(res.retired_workspaces, 1);
    assert.equal(removedWs[0].opts?.retire_offline_host, true);

    // 4. UI HostRow: online host with host-profile-sync-failed MUST NOT render host-retire-offline; offline host DOES.
    const fakeReact = {
      Fragment: Symbol('Fragment'),
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(Boolean) }),
      useState: init => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {},
      useRef: v => ({ current: v }),
    };
    const Menus = [];
    const HostsTab = createHostsTab({
      React: fakeReact,
      call: async () => ({}),
      Badge: () => null, Button: () => null, Field: () => null, TextInput: () => null, Empty: () => null, SectionHead: () => null,
      Menu: props => { Menus.push(props.items); return null; },
      parseTags: () => [],
      hostNameValid: () => true,
      aliasValid: () => true,
    });
    const renderTree = node => {
      if (!node || typeof node !== 'object') return;
      if (typeof node.type === 'function') return renderTree(node.type({ ...node.props, children: node.children }));
      for (const c of node.children ?? []) renderTree(c);
    };
    const common = { t: dictionary(), profiles: [], checks: {}, run: async () => {}, busy: null, load: async () => {}, go: () => {}, openHere: () => {} };
    renderTree(HostsTab({
      ...common,
      data: {
        loaded: true,
        hosts: [
          { host_id: 'h-online', name: 'h-online', state: 'ready', daemon_online: true, error_code: 'host-profile-sync-failed', tags: [] },
          { host_id: 'h-offline', name: 'h-offline', state: 'ready', daemon_online: false, error_code: null, tags: [] },
        ],
        workspaces: [{ workspace_id: 'w1', host_id: 'h-online' }, { workspace_id: 'w2', host_id: 'h-offline' }],
        profiles: [],
        checks: {},
      },
    }));
    assert.equal(Menus[0].some(i => i.testId === 'host-retire-offline'), false, 'online host with error_code must NOT show retire option');
    assert.equal(Menus[1].some(i => i.testId === 'host-retire-offline'), true, 'offline host with workspaces shows retire option');
  });

  it('N-a & #75: requires explicit sandbox image (no mutable :latest default) and restarts stopped container via sandbox.start on reconnect', async t => {
    const { dir, store } = makeTempStore(t);
    seedHost(store, { host_id: 'host-sbx', name: 'hsbx', state: HostState.ready, docker: 1 });
    const router = new SessionRouter();
    let running = true;
    const startCalls = [];
    const fakeDaemon = {
      closed: false,
      async createSandbox(p) { return { container_id: 'cid-keep-1', image: p.image }; },
      async inspectSandbox(cid) { return { exists: true, running, status: running ? 'running' : 'exited', container_id: cid }; },
      async startSandbox(cid) { startCalls.push(cid); running = true; return { exists: true, running: true, status: 'running', container_id: cid }; },
      async attachActiveRuns() {},
    };
    const hosts = {
      get: () => ({ host_id: 'host-sbx', name: 'hsbx', state: HostState.ready, generation: 1, docker_ready: true }),
      onEvent: () => () => {},
      environments: new Map(),
      async openEnvironment(_p, { key, root }) {
        const env = {
          key,
          root: '/workspace',
          hostRoot: root,
          daemon: fakeDaemon,
          isolation: 'docker-sandbox',
          fs: { async resolve() { return '/workspace'; }, async stat() { return { type: 'directory' }; } },
          subprocess: { spawn() {}, spawnTerminal() {} },
          sandbox: { wrap() {} },
          sandboxPolicy: { check() {} },
          executables: { git: 'git' },
          lost: new Promise(() => {}),
          async close() { hosts.environments.delete(key); },
        };
        hosts.environments.set(key, env);
        return env;
      },
    };
    const wp = new WorkspaceProvider({
      store, hosts, router,
      registry: { async create() { return { id: 'dsh-w1' }; }, async delete() {} },
      anchorsRoot: join(dir, 'anchors'),
      daemons: { getClient: () => fakeDaemon, ensureConnected: async () => fakeDaemon },
    });

    // #75: creating a sandbox without image or profile sandbox_spec.image is refused with zero DB row created!
    await assert.rejects(
      () => wp.create(store.principal, { host_id: 'host-sbx', root: '/srv/app', name: 'app', kind: EnvironmentKind.sandbox }),
      err => err.code === 'sandbox-image-required',
    );
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM workspaces').get().n, 0);

    // Explicit image succeeds.
    const ws = await wp.create(store.principal, { host_id: 'host-sbx', root: '/srv/app', name: 'app', kind: EnvironmentKind.sandbox, image: 'agent-studio-sandbox:local' });
    assert.equal(ws.container_id, 'cid-keep-1');
    assert.equal(ws.generation, 1);

    // Simulate host reboot: container is stopped; explicit reconnect starts the SAME container preserving container_id & generation!
    running = false;
    await assert.rejects(() => wp.connect(ws.workspace_id), err => err.code === 'container-stopped');
    const reconnected = await wp.reconnect(store.principal, ws.workspace_id);
    assert.deepEqual(startCalls, ['cid-keep-1']);
    assert.equal(reconnected.container_id, 'cid-keep-1');
    assert.equal(reconnected.generation, 1);
    assert.equal(reconnected.connection.state, ChannelState.connected);

    // Host comes back online via Reverse WS after reboot: reconnectSuspendedOnHost restarts stopped container automatically!
    running = false;
    wp.setConnection(ws.workspace_id, ChannelState.suspended, 'container-stopped');
    await wp.reconnectSuspendedOnHost('host-sbx');
    assert.deepEqual(startCalls, ['cid-keep-1', 'cid-keep-1']);
    assert.equal(wp.get(store.principal, ws.workspace_id).connection.state, ChannelState.connected);
    await wp.dispose();
  });

  it('N-d: renderBootstrapScript single-quotes values so $() and backticks cannot expand in bash', () => {
    const script = renderBootstrapScript({
      origin: 'https://studio.example.com',
      name: 'prod-1',
      digests: { 'linux/amd64': 'a'.repeat(64), 'linux/arm64': 'b'.repeat(64) },
      allow_insecure: false,
    }, 'tok$(id)`uname`');
    assert.ok(script.includes("ORIGIN='https://studio.example.com'"));
    assert.ok(script.includes("TOKEN='tok$(id)`uname`'"));
    assert.ok(script.includes("HOST_NAME='prod-1'"));
  });

  it('#74: MCP --allow-orchestrator implies write tier, enforces destructiveHint/confirm on high-impact tools, and gates approve behind --allow-approve', async () => {
    const calls = [];
    const make = async opts => {
      const server = createMcpServer({ call: async (m, p) => { calls.push([m, p]); return { ok: true }; }, ...opts });
      await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
      return server;
    };

    const orch = await make({ allowOrchestrator: true });
    const listed = (await orch.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).result.tools;
    const byName = new Map(listed.map(x => [x.name, x]));
    assert.ok(byName.has('workspace_create'), '--allow-orchestrator must imply write tier');
    assert.equal(byName.has('host_remove'), false, '--allow-orchestrator alone does not expose destructive host_remove');
    for (const hi of ['host_bootstrap', 'profile_apply', 'host_assign_profile', 'agent_control']) {
      assert.equal(byName.get(hi).annotations.destructiveHint, true, `${hi} must carry destructiveHint: true`);
    }
    assert.equal(byName.get('egress_status').annotations.readOnlyHint, true);

    // profile_apply without confirm: true is rejected; with confirm: true succeeds and strips confirm!
    const noConf = await orch.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'profile_apply', arguments: { name: 'p1', content: {}, confirm: false } } });
    assert.equal(noConf.result.isError, true);
    assert.match(noConf.result.content[0].text, /confirmation-required/);

    const okApply = await orch.handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'profile_apply', arguments: { name: 'p1', content: {}, confirm: true } } });
    assert.equal(okApply.result.isError, false);
    assert.equal('confirm' in calls.at(-1)[1], false, 'confirm must be stripped before RPC');

    // agent_control interrupt requires confirm: true.
    const noIntConf = await orch.handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'agent_control', arguments: { op_id: 'op1', run_id: 'r1', command: 'interrupt' } } });
    assert.equal(noIntConf.result.isError, true);
    assert.match(noIntConf.result.content[0].text, /confirmation-required/);

    // agent_control approve is blocked without --allow-approve even if confirm: true!
    const noApprove = await orch.handle({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'agent_control', arguments: { op_id: 'op2', run_id: 'r1', command: 'approve', approval_id: 'a1', decision: 'allow', confirm: true } } });
    assert.equal(noApprove.result.isError, true);
    assert.match(noApprove.result.content[0].text, /approval-not-allowed/);

    // With --allow-approve, approve still requires confirm: true, and succeeds with both.
    const orchApprove = await make({ allowOrchestrator: true, allowApprove: true });
    const needConf = await orchApprove.handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'agent_control', arguments: { op_id: 'op3', run_id: 'r1', command: 'approve', approval_id: 'a1', decision: 'allow' } } });
    assert.equal(needConf.result.isError, true);
    assert.match(needConf.result.content[0].text, /confirmation-required/);

    const okApprove = await orchApprove.handle({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'agent_control', arguments: { op_id: 'op4', run_id: 'r1', command: 'approve', approval_id: 'a1', decision: 'allow', confirm: true } } });
    assert.equal(okApprove.result.isError, false);
    assert.equal('confirm' in calls.at(-1)[1], false);
  });

  it('N1 (#59): listCatalogModelsForBackend scopes to active hostIds when supplied', () => {
    const fakeProfiles = {
      list: () => [
        { profile_id: 'p-active', content: { model_config: { providers: { anthropic: { api: 'anthropic-messages', models: ['claude-sonnet-4'] } } } } },
        { profile_id: 'p-unbound', content: { model_config: { providers: { ghost: { api: 'anthropic-messages', models: ['ghost-model'] } } } } },
      ],
      assigned: hostId => (hostId === 'host-1' ? 'p-active' : null),
    };
    const activeOnly = listCatalogModelsForBackend(fakeProfiles, 'owner', 'claude-code', { hostIds: ['host-1', 'host-2'] });
    assert.deepEqual(activeOnly.map(m => m.id), ['anthropic/claude-sonnet-4']);
    const noneBound = listCatalogModelsForBackend(fakeProfiles, 'owner', 'claude-code', { hostIds: ['host-2'] });
    assert.deepEqual(noneBound, []);
  });
});
