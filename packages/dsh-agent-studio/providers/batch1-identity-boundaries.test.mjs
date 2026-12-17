// Regression tests for Batch 1 security & host-identity boundaries:
// - #172: Reverse-WS & SSH-daemon repeated identity mismatches count once per episode and throttle audit spam
// - #173: Bootstrap name reuse requires explicit replace_host confirmation AND replaced hosts never auto-reconnect old workspaces
// - #174: host-identity-changed hosts are excluded from rank/select/PickByTag and rejected before workspace slot reservation
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentKind, EnvironmentState, HostArch, HostState, Store, StudioError, now } from '../store.mjs';
import { HostProvider } from './host-provider.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';
import { requireWorkspaceSlot } from './workspace-helpers.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { DaemonHub } from '../hosts/daemon-hub.mjs';
import { DaemonDeployer, binaryDigest } from '../hosts/daemon-deployer.mjs';
import { BootstrapService } from '../hosts/bootstrap-service.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { execute as executeCli } from '../cli/commands.mjs';
import { createOrchestratorTools } from '../cli/orchestrator-tools.mjs';
import { createServer as createMcpServer } from '../cli/mcp-server.mjs';
import { createHostsTab } from '../client/hosts-tab.mjs';
import { createWorkspacesTab } from '../client/workspaces-tab.mjs';
import { TEXT } from '../client/i18n.mjs';

function encodeClientTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = Buffer.from([1, 2, 3, 4]);
  const hdr = payload.length < 126
    ? Buffer.from([0x81, 0x80 | payload.length])
    : Buffer.from([0x81, 0xfe, (payload.length >> 8) & 0xff, payload.length & 0xff]);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([hdr, mask, masked]);
}

function makeFakeWsDial(hub, host_id, token) {
  let upgradeHandler;
  hub.mount({ registerUpgrade({ handler }) { upgradeHandler = handler; return () => {}; } });
  return identity => new Promise(resolve => {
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
        const reply = JSON.stringify({
          jsonrpc: '2.0', id: req.id,
          result: { identity, arch: 'linux/amd64', hostname: 'box1', docker: { available: true, rootless: false }, tools: {} },
        }) + '\n';
        queueMicrotask(() => { sock.emit('data', encodeClientTextFrame(reply)); resolve(sock); });
      }
      return true;
    };
    const key = Buffer.from('0123456789abcdef').toString('base64');
    upgradeHandler({
      headers: {
        upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': key, 'sec-websocket-version': '13',
        authorization: `Bearer ${token}`, 'x-agent-studio-host-id': host_id, 'x-agent-studio-arch': 'linux/amd64',
      },
    }, sock, Buffer.alloc(0));
  });
}

function seedHost(store, { host_id, name, identity, state = HostState.ready, error_code = null, tags = [], docker_ready = 1, tools = { reverse_ws: true, daemon_managed: true } }) {
  const at = now();
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,hostname,platform,arch,docker_ready,tools_json,error_code,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(host_id, store.principal, name, 'ssh', name, JSON.stringify(tags), state, 1, identity, name, 'Linux x86_64', HostArch.amd64, docker_ready, JSON.stringify(tools), error_code, at, at);
}

function makeUiHarness(factory, initialProps, call = async () => ({})) {
  const slots = [], controls = new Map();
  let cursor = 0, props = initialProps;
  const React = {
    Fragment: ({ children }) => children,
    createElement(type, p, ...children) {
      const id = p?.testId ?? p?.['data-testid'];
      if (id) controls.set(id, p);
      if (typeof type === 'function') return type({ ...(p ?? {}), children });
      return children.flat(Infinity).filter(Boolean).join(' ');
    },
    useRef(init) { return slots[cursor++] ??= { current: init }; },
    useState(init) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init;
      return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
    },
    useEffect() {},
  };
  const noop = p => [p?.label, p?.children].flat(Infinity).filter(Boolean).join(' ');
  const Comp = factory({
    React, call, parseTags: s => s.split(',').map(x => x.trim()).filter(Boolean),
    Badge: noop, Button: noop, Field: noop, TextInput: noop, Menu: noop, Empty: noop, SectionHead: noop, Problem: noop, Icon: noop,
  });
  let lastText = '';
  const render = nextProps => {
    if (nextProps) props = { ...props, ...nextProps };
    cursor = 0; controls.clear();
    lastText = Comp(props);
    return lastText;
  };
  render();
  return { render, get: id => controls.get(id), text: () => lastText };
}

describe('#172: repeated Reverse-WS & SSH-daemon identity mismatches count once per episode', () => {
  it('DaemonHub bumps generation, emits onIdentityMismatch, and audits once per identical mismatch episode', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-172-hub-'));
    const store = new Store(join(dir, 'db'));
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
    const idA = 'a'.repeat(64), idB = 'b'.repeat(64), idC = 'c'.repeat(64);
    seedHost(store, { host_id: 'h-172', name: 'box-172', identity: idA });
    const at = now();
    store.db.prepare(
      `INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,generation,state,tombstone,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,0,?,?)`,
    ).run('ws-172', store.principal, 'proj', 'h-172', EnvironmentKind.host, '/srv/proj', join(dir, 'anchors', 'ws-172', 'proj'), 1, EnvironmentState.ready, at, at);

    const hosts = new HostProvider({ store });
    const wp = new WorkspaceProvider({
      store, hosts, router: new SessionRouter(), anchorsRoot: join(dir, 'anchors'),
      registry: { create: async () => ({ id: 'dsh-1' }), delete: async () => {} },
    });
    const mismatches = [];
    const hub = new DaemonHub({
      root: dir, store, daemons: { registerClient() {}, disconnectHost() {}, clients: new Map() },
      onIdentityMismatch: async (hid, gen) => {
        mismatches.push({ hid, gen });
        await hosts.closeHost(hid);
        hosts.emit({ type: 'generation', host_id: hid, generation: gen });
      },
    });
    t.after(async () => { hub.dispose(); await wp.dispose(); await hosts.dispose(); });

    const token = hub.issueHostToken('h-172');
    const dial = makeFakeWsDial(hub, 'h-172', token);
    const hostRow = () => store.db.prepare('SELECT generation, error_code FROM hosts WHERE host_id=?').get('h-172');
    const wsGen = () => store.db.prepare('SELECT generation FROM workspaces WHERE workspace_id=?').get('ws-172').generation;
    const auditCount = () => store.db.prepare("SELECT COUNT(*) AS c FROM audit_events WHERE action='host.identity' AND outcome='mismatch'").get().c;

    // 5 consecutive reconnect attempts from the same wrong machine idB: only the 1st bumps generation & audits.
    for (let i = 0; i < 5; i += 1) {
      await dial(idB);
      await new Promise(r => setTimeout(r, 20));
    }
    assert.deepEqual({ ...hostRow() }, { generation: 2, error_code: 'host-identity-changed' });
    assert.equal(mismatches.length, 1);
    assert.equal(wsGen(), 3);
    assert.equal(auditCount(), 1, 'repeated identical Reverse-WS mismatch must not spam audit_events');

    // A distinct second wrong identity idC during the same episode audits once but still does not re-bump generation.
    await dial(idC);
    await new Promise(r => setTimeout(r, 20));
    await dial(idC);
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual({ ...hostRow() }, { generation: 2, error_code: 'host-identity-changed' });
    assert.equal(mismatches.length, 1);
    assert.equal(auditCount(), 2);

    // Original machine idA returns -> clears host-identity-changed; after disconnect, a fresh mismatch bumps to generation 3.
    const okSock = await dial(idA);
    await new Promise(r => setTimeout(r, 25));
    assert.deepEqual({ ...hostRow() }, { generation: 2, error_code: null });
    okSock.destroy();
    await new Promise(r => setTimeout(r, 20));

    await dial(idB);
    await new Promise(r => setTimeout(r, 25));
    assert.deepEqual({ ...hostRow() }, { generation: 3, error_code: 'host-identity-changed' });
    assert.equal(mismatches.length, 2);
  });

  it('DaemonDeployer SSH-daemon identity mismatch also bumps generation once per episode', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-172-dep-'));
    const store = new Store(join(dir, 'db'));
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
    seedHost(store, { host_id: 'h-dep', name: 'dep', identity: 'a'.repeat(64), tools: { daemon_managed: true } });
    const mismatches = [];
    const dep = new DaemonDeployer({
      store, distDir: dir,
      connectFn: async () => ({ info: async () => ({ identity: 'b'.repeat(64), arch: 'linux/amd64' }), closed: false, close() { this.closed = true; } }),
      onIdentityMismatch: async (hid, gen) => mismatches.push({ hid, gen }),
    });
    for (let i = 0; i < 3; i += 1) {
      await assert.rejects(() => dep.ensureConnected('h-dep'), err => err instanceof StudioError && err.code === 'host-identity-changed');
    }
    const row = store.db.prepare('SELECT generation, error_code FROM hosts WHERE host_id=?').get('h-dep');
    assert.deepEqual({ ...row }, { generation: 2, error_code: 'host-identity-changed' });
    assert.equal(mismatches.length, 1);
  });
});

describe('#173: explicit host replacement confirmation and no silent workspace auto-reconnect', () => {
  it('refuses duplicate bootstrap name without replace_host (both issueToken and TOCTOU callback) and blocks reconnectSuspendedOnHost after machine swap', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-173-'));
    const bin = join(dir, 'agent-studio-daemon-linux-amd64');
    writeFileSync(bin, 'fake-static-daemon');
    const sha = binaryDigest(bin);
    const store = new Store(join(dir, 'db'));
    const profiles = new ProfileService({ store, credentials: () => undefined });
    const hosts = new HostProvider({ store });
    const daemonHub = new DaemonHub({ root: dir, store, daemons: { registerClient() {}, disconnectHost() {}, clients: new Map() } });
    const bootstrap = new BootstrapService({ hosts, profiles, daemonHub, distDir: dir, getOrigin: () => 'https://studio.example' });
    const router = new SessionRouter();
    let openCalls = 0;
    const origOpen = hosts.openEnvironment.bind(hosts);
    hosts.openEnvironment = async (_principal, opts) => {
      openCalls += 1;
      const env = {
        key: opts.key, host_id: opts.host_id, generation: 1, root: opts.root,
        fs: { resolve: async () => ({ path: opts.root }), stat: async () => ({ type: 'directory' }) },
        subprocess: {}, sandbox: {}, lost: new Promise(() => {}), close: async () => { hosts.environments.delete(opts.key); },
      };
      hosts.environments.set(opts.key, env);
      return env;
    };
    const wp = new WorkspaceProvider({
      store, hosts, router, anchorsRoot: join(dir, 'anchors'),
      registry: { create: async () => ({ id: `dsh-${openCalls}` }), delete: async () => {} },
    });
    t.after(async () => { daemonHub.dispose(); await wp.dispose(); await hosts.dispose(); store.close(); rmSync(dir, { recursive: true, force: true }); });
    assert.ok(origOpen);

    const idA = '1'.repeat(64), idB = '2'.repeat(64);
    // Two tokens issued BEFORE host exists (neither has replace_host).
    const tokA1 = bootstrap.issueToken(store.principal, { name: 'prod-box' });
    const tokRace = bootstrap.issueToken(store.principal, { name: 'prod-box' });
    const hostA = await bootstrap.completeCallback({ token: tokA1.token, arch: HostArch.amd64, daemon_sha256: sha, identity: idA }, '10.0.0.1');

    // TOCTOU: second unconfirmed token must be rejected at callback without touching hostA or revoking its token!
    await assert.rejects(
      () => bootstrap.completeCallback({ token: tokRace.token, arch: HostArch.amd64, daemon_sha256: sha, identity: idB }, '10.0.0.2'),
      err => err instanceof StudioError && err.code === 'host-name-taken' && err.message.includes(hostA.host_id) && err.message.includes(idA.slice(0, 12)),
    );
    assert.equal(hosts.get(store.principal, hostA.host_id).identity, idA);
    assert.equal(daemonHub.verifyToken(hostA.host_id, hostA.host_token), true, 'rejected callback must keep old host token valid');

    // Create a workspace on Machine A.
    const fakeDaemon = { _verifiedIdentity: idA, hostResources: async () => ({}), closed: false };
    hosts.getDaemon = () => fakeDaemon;
    const ws1 = await wp.create(store.principal, { host_id: hostA.host_id, root: '/srv/app', name: 'app', kind: EnvironmentKind.host });
    assert.equal(ws1.connection.state, ChannelState.connected);
    const opensBeforeSwap = openCalls;

    // issueToken without replace_host MUST reject with host-name-taken + host_id + identity prefix + workspace count.
    assert.throws(
      () => bootstrap.issueToken(store.principal, { name: 'prod-box' }),
      err => err instanceof StudioError
        && err.code === 'host-name-taken'
        && err.message.includes(hostA.host_id)
        && err.message.includes(idA.slice(0, 12))
        && err.message.includes('workspaces=1'),
    );

    // Explicit replace_host: true replaces prod-box with Machine B (idB).
    const tokReplace = bootstrap.issueToken(store.principal, { name: 'prod-box', replace_host: true });
    const hostB = await bootstrap.completeCallback({ token: tokReplace.token, arch: HostArch.amd64, daemon_sha256: sha, identity: idB }, '10.0.0.2');
    assert.equal(hostB.host_id, hostA.host_id);
    assert.equal(hostB.identity, idB);
    assert.equal(hostB.error_code, null);
    assert.ok(!('pending_identity_workspaces' in hostB.tools), 'internal marker must never leak into public host.tools');
    assert.equal(wp.get(store.principal, ws1.workspace_id).connection.state, ChannelState.suspended);
    assert.equal(wp.get(store.principal, ws1.workspace_id).connection.code, 'host-identity-changed');

    // Machine B dials online -> reconnectSuspendedOnHost MUST NOT auto-connect ws1 onto Machine B!
    await wp.reconnectSuspendedOnHost(hostB.host_id);
    assert.equal(openCalls, opensBeforeSwap, 'reconnectSuspendedOnHost must never auto-connect old workspace onto replaced machine');
    assert.equal(wp.get(store.principal, ws1.workspace_id).connection.code, 'host-identity-changed');

    // Profile sync reconnectHost MUST NOT auto-connect ws1 either.
    await wp.reconnectHost(hostB.host_id);
    assert.equal(openCalls, opensBeforeSwap);

    // Central restart simulation: a fresh WorkspaceProvider.reconcile() MUST keep ws1 suspended (fail-closed across restarts).
    const wpRestart = new WorkspaceProvider({
      store, hosts, router: new SessionRouter(), anchorsRoot: join(dir, 'anchors'),
      registry: { create: async () => ({ id: 'dsh-r' }), delete: async () => {} },
    });
    t.after(async () => { await wpRestart.dispose(); });
    const started = await wpRestart.reconcile();
    await started.settled;
    assert.equal(openCalls, opensBeforeSwap, 'startup reconcile must keep replaced-host workspace suspended');
    assert.equal(wpRestart.get(store.principal, ws1.workspace_id).connection.code, 'host-identity-changed');

    // A brand-new workspace created on Machine B connects normally while ws1 remains suspended.
    const ws2 = await wpRestart.create(store.principal, { host_id: hostB.host_id, root: '/srv/new', name: 'new', kind: EnvironmentKind.host });
    assert.equal(ws2.connection.state, ChannelState.connected);
    assert.equal(wpRestart.get(store.principal, ws1.workspace_id).connection.code, 'host-identity-changed');

    // Explicit owner reconnect on ws1 recovers it onto verified Machine B and clears the pending marker.
    const recovered = await wpRestart.reconnect(store.principal, ws1.workspace_id);
    assert.equal(recovered.connection.state, ChannelState.connected);

    // Re-bootstrapping back to original Machine A (idA) suspends ws2 (created on idB) and keeps ws2 blocked on idA.
    const tokBack = bootstrap.issueToken(store.principal, { name: 'prod-box', replace_host: true });
    await bootstrap.completeCallback({ token: tokBack.token, arch: HostArch.amd64, daemon_sha256: sha, identity: idA }, '10.0.0.1');
    const opensAfterBack = openCalls;
    await wpRestart.reconnectSuspendedOnHost(hostB.host_id);
    assert.equal(openCalls, opensAfterBack, 'workspaces bound to Machine B stay suspended after swapping back to Machine A');
  });

  it('wires replace_host through CLI, studio_host_bootstrap, MCP host_bootstrap, and RegisterHost panel UI', async () => {
    const calls = [];
    const io = { call: async (m, a) => { calls.push([m, a]); return { command: 'cmd', expires_at: new Date(Date.now() + 60000).toISOString() }; } };
    await executeCli(['host', 'bootstrap', '--name', 'lab', '--replace-host'], io);
    assert.deepEqual(calls.at(-1), ['host.bootstrap_token', { name: 'lab', replace_host: true }]);

    const tool = createOrchestratorTools({ invoke: io.call }).find(t => t.name === 'studio_host_bootstrap');
    await tool.execute({ name: 'lab', replace_host: true });
    assert.deepEqual(calls.at(-1), ['host.bootstrap_token', { name: 'lab', replace_host: true, _via: 'orchestrator' }]);

    const mcp = createMcpServer({ call: io.call, allowOrchestrator: true });
    await mcp.handle({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} });
    const mcpRes = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'host_bootstrap', arguments: { name: 'lab', replace_host: true, confirm: true } } });
    assert.equal(mcpRes.result.isError, false);
    assert.deepEqual(calls.at(-1), ['host.bootstrap_token', { name: 'lab', replace_host: true }]);

    // RegisterHost UI shows duplicate warning + identity prefix + workspace count, blocks submit until checked, resets on name change.
    const existing = { host_id: 'h-existing', name: 'lab', identity: 'abcdef1234567890'.repeat(4), transport: 'daemon', daemon_online: true, state: 'ready', tags: [] };
    const uiCalls = [];
    const ui = makeUiHarness(createHostsTab, {
      t: TEXT.en,
      data: { loaded: true, hosts: [existing], workspaces: [{ workspace_id: 'w1', host_id: 'h-existing' }], profiles: [], checks: {} },
      intent: { register: true }, busy: null, openHere() {}, run: (_k, act) => act(), load: async () => {},
    }, async (m, a) => {
      uiCalls.push([m, a]);
      return { registration_id: 'rcpt-replace', command: 'example', expires_at: new Date(Date.now() + 60000).toISOString() };
    });
    ui.get('host-name').onChange('lab'); ui.render();
    assert.ok(ui.get('bootstrap-replace-warning'));
    assert.ok(ui.text().includes('h-existing') && ui.text().includes('abcdef123456') && ui.text().includes('1 workspace'));
    assert.equal(ui.get('host-bootstrap-generate').disabled, true);
    ui.get('bootstrap-replace-host').onChange({ target: { checked: true } }); ui.render();
    assert.equal(ui.get('host-bootstrap-generate').disabled, false);
    // Changing name revokes replace consent immediately.
    ui.get('host-name').onChange('other'); ui.render();
    assert.equal(ui.get('bootstrap-replace-warning'), undefined);
    ui.get('host-name').onChange('lab'); ui.render();
    assert.equal(ui.get('bootstrap-replace-host').checked, false);
    assert.equal(ui.get('host-bootstrap-generate').disabled, true);
    ui.get('bootstrap-replace-host').onChange({ target: { checked: true } }); ui.render();
    ui.get('register-host').onSubmit({ preventDefault() {} }); await Promise.resolve(); ui.render();
    assert.equal(uiCalls.at(-1)[1].replace_host, true);
    // Old host without new receipt does not show connected; once replaced host carries rcpt-replace, it does!
    assert.equal(ui.get('register-connected'), undefined);
    ui.render({ data: { loaded: true, hosts: [{ ...existing, registration_id: 'rcpt-replace' }], workspaces: [], profiles: [], checks: {} } });
    assert.ok(ui.get('register-connected'));
  });
});

describe('#174: host-identity-changed hosts are excluded from host ranking, workspace creation, browse, and PickByTag', () => {
  it('HostProvider.rank excludes host-identity-changed without probing while keeping unrelated sync errors eligible', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-174-'));
    const store = new Store(join(dir, 'db'));
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
    seedHost(store, { host_id: 'h-bad', name: 'bad-box', identity: 'a'.repeat(64), tags: ['gpu'], error_code: 'host-identity-changed', tools: {} });
    seedHost(store, { host_id: 'h-sync', name: 'sync-box', identity: 'b'.repeat(64), tags: ['gpu'], error_code: 'host-profile-sync-failed', tools: {} });

    const probed = [];
    const hosts = new HostProvider({
      store,
      resources: async alias => { probed.push(alias); return { cores: 8, load1: 0.2, memory_available_kb: 8_000_000 }; },
      browse: async () => ({ path: '/srv', entries: [] }),
    });
    const wp = new WorkspaceProvider({
      store, hosts, router: new SessionRouter(), anchorsRoot: join(dir, 'anchors'),
      registry: { create: async () => ({ id: 'dsh-1' }), delete: async () => {} },
    });
    t.after(async () => { await wp.dispose(); await hosts.dispose(); });

    const ranked = await hosts.rank(store.principal, { tags: ['gpu'] });
    assert.equal(ranked.chosen, 'h-sync', 'unrelated host-profile-sync-failed stays eligible while host-identity-changed is excluded');
    assert.deepEqual(probed, ['sync-box'], 'must never probe resources on host-identity-changed host');
    assert.deepEqual(ranked.excluded, [{ host_id: 'h-bad', name: 'bad-box', reason: 'identity-changed', detail: 'host-identity-changed' }]);

    // When ONLY an identity-changed host matches the tag, rank returns chosen: null / no-ready-host.
    hosts.setTags(store.principal, 'h-bad', ['gpu', 'only-bad']);
    const onlyBad = await hosts.rank(store.principal, { tags: ['only-bad'] });
    assert.equal(onlyBad.chosen, null);
    assert.equal(onlyBad.reason, 'no-ready-host');
    assert.equal(onlyBad.excluded[0].reason, 'identity-changed');

    // workspace.create rejects host-identity-changed BEFORE creating any workspace row (zero failed rows left behind).
    await assert.rejects(
      () => wp.create(store.principal, { host_id: 'h-bad', root: '/srv/app', name: 'app', kind: EnvironmentKind.host }),
      err => err instanceof StudioError && err.code === 'host-identity-changed',
    );
    assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM workspaces').get().c, 0);

    // requireWorkspaceSlot enforces the same check atomically inside the transaction.
    assert.throws(
      () => requireWorkspaceSlot(store.db, { principal: store.principal, host_id: 'h-bad', root: '/srv/app' }),
      err => err instanceof StudioError && err.code === 'host-identity-changed',
    );

    // host.browse rejects host-identity-changed before running remote directory listing.
    await assert.rejects(
      () => hosts.browse(store.principal, 'h-bad', { path: '/srv' }),
      err => err instanceof StudioError && err.code === 'host-identity-changed',
    );

    // PickByTag UI ignores tags belonging solely to a host-identity-changed host.
    const ui = makeUiHarness(createWorkspacesTab, {
      t: TEXT.en,
      data: {
        loaded: true,
        hosts: [
          { host_id: 'h-bad', name: 'bad-box', state: 'ready', error_code: 'host-identity-changed', tags: ['bad-only'] },
          { host_id: 'h-ok', name: 'ok-box', state: 'ready', error_code: null, tags: ['good-tag'] },
        ],
        workspaces: [], profiles: [], checks: {},
      },
      intent: { openDirectory: true }, busy: null, hostName: id => id, run: (_k, act) => act(), load: async () => {}, go() {},
    });
    assert.ok(ui.text().includes('good-tag'));
    assert.ok(!ui.text().includes('bad-only'));
  });
});
