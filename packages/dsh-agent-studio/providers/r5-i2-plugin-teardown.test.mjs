// Round-5 Batch I2 (#236): plugin.mjs teardown order, preserveProcesses, and disposed callback guards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostState, Store, now } from '../store.mjs';
import { HostProvider } from './host-provider.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';
import { DaemonHub } from '../hosts/daemon-hub.mjs';
import { DaemonDeployer } from '../hosts/daemon-deployer.mjs';

const stubLoader = `
const STUBS = {
  '@deepseek-ai/dsh-fs': 'export class FsError extends Error { constructor(message, code, opts) { super(message, opts); this.code = code; } }',
  '@deepseek-ai/dsh-home-paths': 'export const resolveDshHome = p => p || "/tmp/dsh-home"; export const resolveAgentsHome = p => p || "/tmp/agents-home";',
  '@deepseek-ai/dsh-fs-patch': 'export const applyHunks = text => text;',
  '@deepseek-ai/dsh-sandbox': 'export class SandboxUnavailableError extends Error { constructor(mode, detail) { super(detail); this.mode = mode; } }',
};
export async function resolve(specifier, context, nextResolve) {
  if (Object.hasOwn(STUBS, specifier)) {
    try {
      return await nextResolve(specifier, context);
    } catch (err) {
      void err;
      return { shortCircuit: true, format: 'module', url: 'data:text/javascript,' + encodeURIComponent(STUBS[specifier]) };
    }
  }
  return nextResolve(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(stubLoader)}`, import.meta.url);

const { apply } = await import('../plugin.mjs');

function makePluginFixture(root, { credentialProvider } = {}) {
  const effects = [];
  const warnings = [];
  const errors = [];
  const credHandlers = [];
  const loader = Promise.withResolvers();
  let rpcHandler;
  const origList = async () => [];
  const workspaceFiles = {
    ctx: { fs: {} },
    list: origList,
    stat: async () => ({}),
    read: async () => '',
    readBytes: async () => new Uint8Array(),
    search: async () => [],
    changes: () => ({}),
  };
  const webServer = {
    exact: new Map(),
    prefixes: new Map(),
    upgrades: new Map(),
    getOrigin: () => 'http://127.0.0.1:39998',
    register(route) {
      const table = route.kind === 'prefix' ? webServer.prefixes : webServer.exact;
      table.set(route.path, route);
      return () => table.delete(route.path);
    },
    registerUpgrade(route) {
      webServer.upgrades.set(route.path, route);
      return () => webServer.upgrades.delete(route.path);
    },
  };
  const ctx = {
    logger: {
      info() {},
      warn(...args) { warnings.push(args); },
      debug() {},
      error(...args) { errors.push(args); },
    },
    webServer,
    connection: {
      rpc: {
        handle(channel, handler) {
          if (channel === '/agent-studio-rpc') rpcHandler = handler;
          return () => {};
        },
      },
      admit: () => ({ peer: { principal: { kind: 'owner' } } }),
    },
    workspaceRegistry: { list: () => [], create: async () => ({ id: 'dsh-ws-1' }), delete: async () => {} },
    sessions: new Map(),
    agents: { currentInitiator: () => undefined, get: () => undefined },
    workingDirectory: { get: () => undefined, ensure: async () => undefined, set: async () => undefined },
    workspaceFiles,
    subprocess: {
      spawn() {},
      spawnTerminal() {},
      terminalEnvironment: async () => ({}),
      resolveExecutable: async () => '',
    },
    fs: { resolve: async p => p, lstat: async () => ({}) },
    sandbox: { confine: async argv => argv },
    sandboxPolicy: { resolve: () => ({ workspaceRoot: '/local' }) },
    events: { _hooks: {} },
    on: () => () => {},
    inject(deps, fn) {
      if (Array.isArray(deps) && deps.length === 1 && deps[0] === 'credentials' && credentialProvider) {
        const scope = {
          credentials: credentialProvider,
          on(ev, cb) { if (ev === 'credentials/reference-updated') credHandlers.push(cb); return () => {}; },
          effect(cb) { effects.push(cb()); },
        };
        fn(scope);
      }
    },
    effect(fn) { effects.push(fn()); },
    emit(...args) {
      if (args[0] === webServer && args[1] === 'webserver/entry-url') {
        args[3].push({ label: 'dsh web', open: true, url: `${args[2]}/?token=test-token` });
      }
    },
    loader: { await: () => loader.promise },
  };
  const disposeAll = async () => {
    for (const fn of [...effects].reverse()) await fn?.();
    effects.length = 0;
  };
  return {
    ctx, loader, warnings, errors, credHandlers, workspaceFiles, origList, disposeAll,
    getRpc: () => rpcHandler,
    config: { root, dshHome: join(root, 'dsh-home'), agentsHome: join(root, 'agents-home') },
  };
}

test('#236: plugin teardown runs workspaces -> hosts({ preserveProcesses: true }) -> daemonHub/daemons -> routing -> store.close()', async () => {
  const root = mkdtempSync(join(tmpdir(), 'as-r5-i2-teardown-order-'));
  const f = makePluginFixture(root);
  const steps = [];
  let hostDisposeOpts;
  let routingWrappedDuringDaemons = null;
  let routingRestoredBeforeStoreClose = null;

  const origWsDispose = WorkspaceProvider.prototype.dispose;
  const origHostDispose = HostProvider.prototype.dispose;
  const origHubDispose = DaemonHub.prototype.dispose;
  const origDeployerDispose = DaemonDeployer.prototype.dispose;
  const origStoreClose = Store.prototype.close;

  WorkspaceProvider.prototype.dispose = async function (...args) {
    steps.push('workspaces.dispose');
    return origWsDispose.apply(this, args);
  };
  HostProvider.prototype.dispose = async function (opts) {
    steps.push('hosts.dispose');
    hostDisposeOpts = opts;
    return origHostDispose.call(this, opts);
  };
  DaemonHub.prototype.dispose = function (...args) {
    steps.push('daemonHub.dispose');
    return origHubDispose.apply(this, args);
  };
  DaemonDeployer.prototype.dispose = function (...args) {
    steps.push('daemons.dispose');
    routingWrappedDuringDaemons = f.workspaceFiles.list !== f.origList;
    return origDeployerDispose.apply(this, args);
  };
  Store.prototype.close = function (...args) {
    steps.push('store.close');
    routingRestoredBeforeStoreClose = f.workspaceFiles.list === f.origList;
    return origStoreClose.apply(this, args);
  };

  try {
    await apply(f.ctx, f.config);
    await f.disposeAll();

    assert.deepEqual(steps, [
      'workspaces.dispose',
      'hosts.dispose',
      'daemonHub.dispose',
      'daemons.dispose',
      'store.close',
    ]);
    assert.deepEqual(hostDisposeOpts, { preserveProcesses: true });
    assert.equal(routingWrappedDuringDaemons, true, 'routing must still be active until after daemons.dispose()');
    assert.equal(routingRestoredBeforeStoreClose, true, 'routing must be disposed before store.close()');
  } finally {
    WorkspaceProvider.prototype.dispose = origWsDispose;
    HostProvider.prototype.dispose = origHostDispose;
    DaemonHub.prototype.dispose = origHubDispose;
    DaemonDeployer.prototype.dispose = origDeployerDispose;
    Store.prototype.close = origStoreClose;
    await f.disposeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('#236: disposed guards block credentials/reference-updated and onHostOnline after and across teardown', async () => {
  const root = mkdtempSync(join(tmpdir(), 'as-r5-i2-teardown-guards-'));
  const seed = new Store(root);
  const at = now();
  seed.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,hostname,platform,arch,
      daemon_sha256,docker_ready,managed_config_dir,node_path,node_version,tools_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run('host-td', seed.principal, 'td-node', 'ssh', 'td-node', '[]', HostState.ready, 1, 'a'.repeat(64),
    'td-node', 'linux', 'linux/amd64', null, 0, null, null, null, '{}', at, at);
  seed.close();

  const resolveEntered = Promise.withResolvers();
  const resolveRelease = Promise.withResolvers();
  let gateResolve = false;
  const credentialProvider = {
    async resolve(ref) {
      if (gateResolve && ref === 'AGENT_STUDIO_TD_KEY') {
        resolveEntered.resolve();
        await resolveRelease.promise;
      }
      return { value: 'tok-val', source: 'test' };
    },
    async describe() { return { configured: true, writable: true }; },
  };
  const f = makePluginFixture(root, { credentialProvider });

  let capturedHub = null;
  let reconnectSuspendedCalls = 0;
  const origMount = DaemonHub.prototype.mount;
  const origReconnectSuspended = WorkspaceProvider.prototype.reconnectSuspendedOnHost;
  DaemonHub.prototype.mount = function (...args) {
    capturedHub = this;
    return origMount.apply(this, args);
  };
  WorkspaceProvider.prototype.reconnectSuspendedOnHost = async function (...args) {
    reconnectSuspendedCalls += 1;
    return origReconnectSuspended.apply(this, args);
  };

  try {
    await apply(f.ctx, f.config);
    assert.ok(capturedHub, 'expected DaemonHub instance to be captured on mount');
    assert.equal(f.credHandlers.length, 1);
    const rpc = f.getRpc();
    const owner = { principal: { kind: 'owner' } };

    const prof = await rpc('profile.create', {
      name: 'td-prof',
      content: { backends: { claude: { credentials: { ANTHROPIC_AUTH_TOKEN: 'AGENT_STUDIO_TD_KEY' } } } },
    }, undefined, owner);
    assert.equal(prof.ok, true);
    const assign = await rpc('host.profile', { host_id: 'host-td', profile_id: prof.value.profile_id }, undefined, owner);
    assert.equal(assign.ok, true);

    // Trigger onHostOnline and dispose while syncBoundHosts is awaiting credential resolution.
    gateResolve = true;
    const onlineP = capturedHub.onHostOnline('host-td');
    await resolveEntered.promise;
    await f.disposeAll();
    resolveRelease.resolve();
    await onlineP;
    assert.equal(reconnectSuspendedCalls, 0, 'onHostOnline must skip reconnectSuspendedOnHost after dispose()');

    // Firing onHostOnline and credentials/reference-updated AFTER dispose must be silent no-ops (never touch closed DB).
    await capturedHub.onHostOnline('host-td');
    assert.doesNotThrow(() => f.credHandlers[0]());
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reconnectSuspendedCalls, 0);
    assert.equal(f.errors.length, 0);
  } finally {
    DaemonHub.prototype.mount = origMount;
    WorkspaceProvider.prototype.reconnectSuspendedOnHost = origReconnectSuspended;
    await f.disposeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
