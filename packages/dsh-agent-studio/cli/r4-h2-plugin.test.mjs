// Round-4 Batch H2 regression tests for plugin.mjs lifecycle guards & host removal catalog sync (#228 item 13).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostState, Store, now } from '../store.mjs';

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

function makePluginFixture(root) {
  const effects = [];
  const emitted = [];
  const errors = [];
  const loader = Promise.withResolvers();
  let rpcHandler;
  const webServer = {
    exact: new Map(),
    prefixes: new Map(),
    upgrades: new Map(),
    getOrigin: () => 'http://127.0.0.1:39999',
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
      warn() {},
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
    workspaceRegistry: { list: () => [], create: async () => ({ id: 'dsh-ws-1' }), remove: async () => {} },
    sessions: new Map(),
    agents: { currentInitiator: () => undefined, get: () => undefined },
    workingDirectory: { get: () => undefined, ensure: async () => undefined, set: async () => undefined },
    workspaceFiles: {
      ctx: { fs: {} },
      list: async () => [],
      stat: async () => ({}),
      read: async () => '',
      readBytes: async () => new Uint8Array(),
      search: async () => [],
      changes: () => ({}),
    },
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
    inject: () => {},
    effect(fn) {
      const teardown = fn();
      effects.push(teardown);
    },
    emit(...args) {
      if (args[0] === webServer && args[1] === 'webserver/entry-url') {
        args[3].push({ label: 'dsh web', open: true, url: `${args[2]}/?token=test-token` });
        return;
      }
      emitted.push(args);
    },
    loader: { await: () => loader.promise },
  };
  const disposeAll = async () => {
    for (const fn of [...effects].reverse()) {
      await fn?.();
    }
    effects.length = 0;
  };
  return {
    ctx,
    loader,
    emitted,
    errors,
    disposeAll,
    getRpc: () => rpcHandler,
    config: { root, dshHome: join(root, 'dsh-home'), agentsHome: join(root, 'agents-home') },
  };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('#228 item 13a: disposing before ctx.loader.await() resolves prevents writing ready.json/login.url', async () => {
  const root = mkdtempSync(join(tmpdir(), 'as-r4h2-plugin-then-'));
  const f = makePluginFixture(root);
  try {
    await apply(f.ctx, f.config);
    await f.disposeAll();
    f.loader.resolve();
    await flush();
    assert.equal(existsSync(join(root, 'ready.json')), false);
    assert.equal(existsSync(join(root, 'login.url')), false);
  } finally {
    await f.disposeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('#228 item 13b: disposing before ctx.loader.await() rejects skips error logging and exitCode mutation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'as-r4h2-plugin-catch-'));
  const f = makePluginFixture(root);
  const prevExitCode = process.exitCode;
  try {
    await apply(f.ctx, f.config);
    await f.disposeAll();
    f.loader.reject(new Error('late startup rejection'));
    await flush();
    assert.equal(f.errors.length, 0);
    assert.equal(process.exitCode, prevExitCode);
  } finally {
    process.exitCode = prevExitCode;
    await f.disposeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('#228 item 13c: teardown removes ready.json, ready.json.tmp, login.url, and login.url.tmp', async () => {
  const root = mkdtempSync(join(tmpdir(), 'as-r4h2-plugin-clean-'));
  const f = makePluginFixture(root);
  try {
    await apply(f.ctx, f.config);
    f.loader.resolve();
    await flush();
    assert.equal(existsSync(join(root, 'ready.json')), true);
    assert.equal(existsSync(join(root, 'login.url')), true);
    writeFileSync(join(root, 'ready.json.tmp'), '{}', { mode: 0o600 });
    writeFileSync(join(root, 'login.url.tmp'), 'http://127.0.0.1/\n', { mode: 0o600 });

    await f.disposeAll();
    for (const file of ['ready.json', 'ready.json.tmp', 'login.url', 'login.url.tmp']) {
      assert.equal(existsSync(join(root, file)), false, `${file} must be removed on teardown`);
    }
  } finally {
    await f.disposeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('#228 item 13d: hosts.onRemove triggers profiles.dropHost and emits llm/models-updated once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'as-r4h2-plugin-hostrm-'));
  // Seed a ready host in SQLite before plugin startup so we can bind a profile and remove it cleanly.
  const seed = new Store(root);
  const at = now();
  seed.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,hostname,platform,arch,
    daemon_sha256,docker_ready,managed_config_dir,node_path,node_version,tools_json,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('host-r4h2', seed.principal, 'r4h2-node', 'ssh', 'r4h2-alias', '[]', HostState.ready, 1, 'a'.repeat(64),
      'r4h2-node', 'linux', 'linux/amd64', null, 0, null, null, null, '{}', at, at);
  seed.close();

  const f = makePluginFixture(root);
  try {
    await apply(f.ctx, f.config);
    const rpc = f.getRpc();
    assert.ok(rpc);
    const owner = { principal: { kind: 'owner' } };

    const created = await rpc('profile.create', {
      name: 'claude-prof',
      content: {
        model_config: {
          providers: {
            anth: { api: 'anthropic-messages', baseURL: 'https://api.example.test/v1', models: ['claude-sonnet-4-6'] },
          },
        },
      },
    }, undefined, owner);
    assert.equal(created.ok, true);

    const assigned = await rpc('host.profile', { host_id: 'host-r4h2', profile_id: created.value.profile_id }, undefined, owner);
    assert.equal(assigned.ok, true);

    f.emitted.length = 0;
    const removed = await rpc('host.remove', { host_id: 'host-r4h2' }, undefined, owner);
    assert.equal(removed.ok, true);
    const modelUpdates = f.emitted.filter(args => args[0] === 'llm/models-updated').map(args => args[1]).sort();
    assert.deepEqual(modelUpdates, ['studio:agy', 'studio:claude-code', 'studio:opencode']);

    // Removing the profile now succeeds immediately because hosts.onRemove + dropHost cleared host_profiles.
    const profRm = await rpc('profile.remove', { profile_id: created.value.profile_id }, undefined, owner);
    assert.equal(profRm.ok, true);
  } finally {
    await f.disposeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
