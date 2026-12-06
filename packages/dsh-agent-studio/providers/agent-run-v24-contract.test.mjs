// Contract tests for PR #3 review #6211375116 (v24, 2 P1 + 5 P2 findings):
// - #4817352374 (P1): DaemonDeployer.syncHostProfile serializes per-host read->resolve->sync against real Go daemon so stale REV=one never overwrites REV=two
// - #4817352380 (P1): createCoordinatorEnvResolver rejects dispatch when real WorkspaceProvider is suspended/host-identity-changed (startAgent=0) while verified run cancel still works
// - #4817352386 (P2): normalizeContent rejects plugin.enabled:"false" & plugin.config:[] and valid samples decode on real Go daemon
// - #4817352390 (P2): BootstrapService validates profile_id at issueToken & pre-register and rolls back new host on assign failure (no orphaned tokenless ready host)
// - #4817352394 (P2): client.js polling preserves last-known runs/egress, sets stale flags & keeps loadError on agent.list/egress.status failure
// - #4817352396 (P2): workspaces-tab RunRow preserves attach.truncated warning, exposes cursor refresh & auto-tails when entry.last_seq advances
// - #4817352400 (P2): PROVIDER_ROUTE rejects slash routes like team/openai on write & skips legacy ones in catalog while allowing slashes in model IDs
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { AgentBackend, ChannelState, EnvironmentKind, EnvironmentState, HostArch, HostState, Store, StudioError } from '../store.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { canonical, digestOf } from '../profiles/schema.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { DaemonDeployer, binaryDigest } from '../hosts/daemon-deployer.mjs';
import { BootstrapService } from '../hosts/bootstrap-service.mjs';
import { DaemonHub } from '../hosts/daemon-hub.mjs';
import { HostProvider } from '../providers/host-provider.mjs';
import { WorkspaceProvider } from '../providers/workspace-provider.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { createCoordinatorEnvResolver, listCatalogModelsForBackend } from '../cli/plugin-helpers.mjs';
import { validateBackendModel } from '../cli/orchestrator-tools.mjs';
import { createRunsTab, mergeAttachLogState } from '../client/workspaces-tab.mjs';
import { TEXT } from '../client/i18n.mjs';

const REPO = resolve(new URL('../../..', import.meta.url).pathname);
const DIST_DIR = join(REPO, 'daemon/dist');
const ARCH_NAME = process.arch === 'arm64' ? 'arm64' : 'amd64';
const DAEMON_BIN = join(DIST_DIR, `agent-studio-daemon-linux-${ARCH_NAME}`);

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v24-'));
  const stateDir = join(dir, 'state');
  const store = new Store(stateDir);
  return { dir, stateDir, store, principal: store.principal, cleanup: () => { try { store.close(); } catch (e) { void e; } rmSync(dir, { recursive: true, force: true }); } };
}

async function startRealGoDaemon(root) {
  assert.equal(existsSync(DAEMON_BIN), true, `compiled Go daemon binary required at ${DAEMON_BIN}`);
  const rpcSock = join(root, 'rpc.sock');
  const child = spawn(DAEMON_BIN, ['--state-dir', root, '--listen-uds', rpcSock], { stdio: ['ignore', 'ignore', 'ignore'] });
  try {
    for (let i = 0; i < 60; i += 1) {
      if (existsSync(rpcSock)) break;
      await sleep(50);
    }
    assert.equal(existsSync(rpcSock), true, 'Go daemon UDS socket did not appear');
    const client = await DaemonClient.connectUDS(rpcSock);
    return {
      client,
      managedDir: join(root, 'managed'),
      stop: () => { try { client.close(); } catch (e) { void e; } try { child.kill('SIGTERM'); } catch (e) { void e; } },
    };
  } catch (err) {
    try { child.kill('SIGTERM'); } catch (e) { void e; }
    throw err;
  }
}

describe('Serialized sync, workspace identity guard, wire types, bootstrap atomicity, UI polling/logs & routes v24 (#6211375116)', () => {
  it('P1 & P2: plugin enabled/config wire validation + real Go daemon serialized profile.sync converges to REV=two (#4817352374, #4817352386)', async () => {
    const env = makeTempStore();
    const daemonDir = join(env.dir, 'daemon');
    let daemon;
    try {
      const profiles = new ProfileService({ store: env.store, credentials: () => undefined });
      // 1. Reject invalid wire types for plugin.enabled & plugin.config on create AND import (#4817352386)!
      assert.throws(() => profiles.create(env.principal, { name: 'bad-en', content: { plugins: [{ name: 'p', enabled: 'false' }] } }), err => err instanceof StudioError && err.code === 'invalid-profile');
      assert.throws(() => profiles.create(env.principal, { name: 'bad-cfg', content: { plugins: [{ name: 'p', config: [] }] } }), err => err instanceof StudioError && err.code === 'invalid-profile');
      assert.throws(() => profiles.import(env.principal, { format: 'agent-studio-profiles/1', profiles: [{ name: 'imp-bad', content: { plugins: [{ name: 'p', enabled: 'true', config: [] }] } }] }), err => err instanceof StudioError && err.code === 'invalid-profile');

      // 2. Valid plugin.enabled (boolean) & plugin.config (plain object) + env REV=one -> start real Go daemon!
      const created = profiles.create(env.principal, {
        name: 'sync-prof',
        content: {
          env: { REV: 'one' },
          plugins: [{ name: 'demo', enabled: false, config: { strict: true, retries: 2 } }],
        },
      });
      env.store.db.prepare(
        `INSERT INTO hosts(host_id,principal_id,name,transport,alias,state,created_at,updated_at)
         VALUES('h-sync',?,'sync-box','ssh','sync-box',?,'t','t')`,
      ).run(env.principal, HostState.ready);
      await profiles.assign(env.principal, 'h-sync', created.profile_id);

      daemon = await startRealGoDaemon(daemonDir);
      let releaseGate;
      let hitGate;
      const gateReached = new Promise(res => { hitGate = res; });
      const gatePromise = new Promise(res => { releaseGate = res; });
      const origResolve = profiles.resolveAllSecrets.bind(profiles);
      let blockedOnce = false;
      profiles.resolveAllSecrets = async content => {
        if (!blockedOnce && content?.env?.REV === 'one') {
          blockedOnce = true;
          hitGate();
          await gatePromise;
        }
        return origResolve(content);
      };

      const deployer = new DaemonDeployer({ store: env.store, profiles, distDir: DIST_DIR });
      deployer.clients.set('h-sync', daemon.client);

      // Start sync A (reads REV=one and pauses in resolveAllSecrets).
      const syncA = deployer.syncHostProfile('h-sync');
      await gateReached;

      // Update profile to REV=two and launch sync B while A is still blocked!
      profiles.update(env.principal, created.profile_id, {
        content: {
          env: { REV: 'two' },
          plugins: [{ name: 'demo', enabled: false, config: { strict: true, retries: 2 } }],
        },
      });
      const syncB = deployer.syncHostProfile('h-sync');
      releaseGate();
      const [resA, resB] = await Promise.all([syncA, syncB]);
      assert.equal(resA.synced, true);
      assert.equal(resB.synced, true);

      // Verify ACTUAL Go daemon manifest.json on disk converged to REV=two (NEVER stale REV=one)!
      const manifest = JSON.parse(readFileSync(join(daemon.managedDir, 'manifest.json'), 'utf8'));
      assert.equal(manifest.env.REV, 'two', 'real Go daemon manifest.json must end with REV=two, never overwritten by stale REV=one');

      // Also verify unbind serializes cleanly and purges REV on real Go daemon!
      await profiles.assign(env.principal, 'h-sync', null);
      const resUnbind = await deployer.syncHostProfile('h-sync');
      assert.equal(resUnbind.synced, true);
      const manifestAfterUnbind = JSON.parse(readFileSync(join(daemon.managedDir, 'manifest.json'), 'utf8'));
      assert.equal(manifestAfterUnbind.env?.REV, undefined, 'unbind sync must purge REV on real Go daemon');
    } finally { daemon?.stop(); env.cleanup(); }
  });

  it('P1: dispatch rejects workspace suspended with host-identity-changed via real WorkspaceProvider (startAgent=0) while verified-host run cancel still works (#4817352380)', async () => {
    const env = makeTempStore();
    try {
      env.store.db.prepare(
        `INSERT INTO hosts(host_id,principal_id,name,transport,alias,state,generation,created_at,updated_at)
         VALUES('h-id',?,'id-box','ssh','id-box',?,1,'t','t')`,
      ).run(env.principal, HostState.ready);
      env.store.db.prepare(
        `INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,generation,state,tombstone,created_at,updated_at)
         VALUES('ws-id',?,'app','h-id',?,'/srv/app',?,1,?,0,'t','t')`,
      ).run(env.principal, EnvironmentKind.host, join(env.dir, 'anchors/ws-id/app'), EnvironmentState.ready);

      const hostListeners = new Set();
      const fakeHosts = {
        environments: new Map(),
        onEvent(fn) { hostListeners.add(fn); return () => hostListeners.delete(fn); },
        get(_p, hid) { return { host_id: hid, state: HostState.ready, generation: 1 }; },
      };
      const router = new SessionRouter();
      const profiles = new ProfileService({ store: env.store, credentials: () => undefined });
      const wsProvider = new WorkspaceProvider({
        store: env.store, hosts: fakeHosts, router, profiles,
        registry: { create: async () => ({ id: 'dsh-1' }), delete: async () => {} },
        anchorsRoot: join(env.dir, 'anchors'),
      });
      wsProvider.setConnection('ws-id', ChannelState.connected);

      let startCalls = 0;
      const fakeDaemon = {
        onEvent() {},
        async startAgent() { startCalls += 1; return { run_id: `run-${startCalls}` }; },
        async cancelAgent() { return { ok: true }; },
      };
      const coordinator = new AgentRunCoordinator({
        store: env.store,
        resolveEnv: createCoordinatorEnvResolver({
          workspaces: wsProvider,
          daemons: { getClient: () => fakeDaemon, ensureConnected: async () => fakeDaemon },
          profiles,
        }),
      });
      // First dispatch while connected & verified creates a live run.
      const liveRun = await coordinator.dispatchAgentRun(env.principal, {
        op_id: 'op-before-change', environment_id: 'ws-id', session_id: 's1', backend: AgentBackend.codex, prompt: 'init',
      });
      assert.equal(startCalls, 1);

      // Trigger real WorkspaceProvider generation event -> workspace becomes suspended/host-identity-changed!
      for (const fn of hostListeners) fn({ type: 'generation', host_id: 'h-id', generation: 2 });
      const wsView = wsProvider.get(env.principal, 'ws-id');
      assert.equal(wsView.connection.state, ChannelState.suspended);
      assert.equal(wsView.connection.code, 'host-identity-changed');

      await assert.rejects(
        () => coordinator.dispatchAgentRun(env.principal, {
          op_id: 'op-id-changed', environment_id: 'ws-id', session_id: 's1', backend: AgentBackend.codex, prompt: 'do work',
        }),
        err => err instanceof StudioError && err.code === 'host-identity-changed',
      );
      assert.equal(startCalls, 1, 'startAgent must NEVER be called while workspace is suspended/host-identity-changed');

      await assert.rejects(
        () => coordinator.controlAgentRun(env.principal, { op_id: 'op-cancel-id-changed', run_id: liveRun.run_id, command: 'interrupt' }),
        err => err instanceof StudioError && err.code === 'host-identity-changed',
      );
      wsProvider.setConnection('ws-id', ChannelState.connected);
      const canceled = await coordinator.controlAgentRun(env.principal, { op_id: 'op-cancel-ok', run_id: liveRun.run_id, command: 'interrupt' });
      assert.equal(canceled.state, RunState.interrupted);
    } finally { env.cleanup(); }
  });

  it('P2: BootstrapService rejects missing/removed profile_id and rolls back new host on assign failure (#4817352390)', async () => {
    const env = makeTempStore();
    try {
      const hosts = new HostProvider({ store: env.store });
      const profiles = new ProfileService({ store: env.store, credentials: () => undefined });
      const daemonHub = new DaemonHub({ root: env.stateDir, store: env.store });
      const bootstrap = new BootstrapService({
        hosts, profiles, daemonHub, distDir: DIST_DIR, getOrigin: () => 'http://127.0.0.1:8787',
      });
      const arch = process.arch === 'arm64' ? HostArch.arm64 : HostArch.amd64;
      const sha = binaryDigest(DAEMON_BIN);

      // 1. issueToken rejects non-existent profile_id immediately!
      assert.throws(
        () => bootstrap.issueToken(env.principal, { name: 'box-missing', profile_id: 'no-such-profile' }),
        err => err instanceof StudioError && err.code === 'profile-not-found',
      );

      // 2. Profile removed AFTER token issuance -> completeCallback fails before leaving any ready host or token!
      const p1 = profiles.create(env.principal, { name: 'temp-prof', content: { backends: {} } });
      const issued1 = bootstrap.issueToken(env.principal, { name: 'box-removed-prof', profile_id: p1.profile_id });
      profiles.remove(env.principal, p1.profile_id);
      await assert.rejects(
        () => bootstrap.completeCallback({ token: issued1.token, arch, daemon_sha256: sha, identity: 'a'.repeat(64) }, '10.0.0.5'),
        err => err instanceof StudioError && err.code === 'profile-not-found',
      );
      assert.equal(hosts.list(env.principal).length, 0, 'no ready host may remain when profile disappeared after token issue');

      // 3. Assign throws concurrently AFTER registerBootstrapped -> newly registered host is rolled back cleanly!
      const p2 = profiles.create(env.principal, { name: 'flaky-prof', content: { backends: {} } });
      const issued2 = bootstrap.issueToken(env.principal, { name: 'box-assign-fail', profile_id: p2.profile_id });
      const origAssign = profiles.assign.bind(profiles);
      profiles.assign = async () => { throw new StudioError('profile-not-found', 'deleted mid-callback'); };
      await assert.rejects(
        () => bootstrap.completeCallback({ token: issued2.token, arch, daemon_sha256: sha, identity: 'b'.repeat(64) }, '10.0.0.6'),
        err => err instanceof StudioError && err.code === 'profile-not-found',
      );
      profiles.assign = origAssign;
      assert.equal(hosts.list(env.principal).length, 0, 'newly registered host must be rolled back when assign fails');
    } finally { env.cleanup(); }
  });

  it('P2: client.js polling preserves runs/egress & keeps loadError on partial failure, AND RunRow surfaces truncated + cursor tailing (#4817352394, #4817352396)', async () => {
    // Part A (#4817352394): Execute REAL client/client.js Panel() load() function via minimal React hook harness!
    const clientSrc = readFileSync(join(REPO, 'packages/dsh-agent-studio/client/client.js'), 'utf8');
    let states = [];
    let stateIdx = 0;
    let capturedLoad = null;
    let PanelComp = null;
    const fakeReact = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      useState(init) {
        const i = stateIdx++;
        if (i >= states.length) states.push(typeof init === 'function' ? init() : init);
        const set = val => { states[i] = typeof val === 'function' ? val(states[i]) : val; };
        return [states[i], set];
      },
      useEffect() {},
      useCallback(fn) { if (!capturedLoad) capturedLoad = fn; return fn; },
      useRef(init) { return { current: init }; },
    };
    let failAgentsAndEgress = false;
    const origWindow = globalThis.window;
    const origFetch = globalThis.fetch;
    try {
      let factoryFn;
      globalThis.window = { __ModuleLoader__: { load({ factory }) { factoryFn = factory; } } };
      globalThis.fetch = async (_url, opts) => {
        const { method } = JSON.parse(opts.body);
        const ok = value => ({ ok: true, json: async () => ({ result: { ok: true, value } }) });
        const fail = (code, message) => ({ ok: true, json: async () => ({ result: { ok: false, error: { code, message } } }) });
        if (method === 'host.list') return ok([{ host_id: 'h1', name: 'box1', state: 'ready', daemon_online: true }]);
        if (method === 'workspace.list') return ok([]);
        if (method === 'profile.list') return ok([]);
        if (method === 'agent.list') return failAgentsAndEgress ? fail('agent-studio/daemon-unavailable', 'agent list down') : ok({ runs: [{ run_id: 'r1', state: 'running', last_seq: 3 }] });
        if (method === 'egress.status') return failAgentsAndEgress ? fail('agent-studio/daemon-unavailable', 'egress down') : ok({ listening: true, rules_count: 2, proxied_count: 5, denied_count: 1 });
        return ok({});
      };
      new Function(clientSrc)();
      const mod = factoryFn(id => { if (id === 'react') return fakeReact; throw new Error(id); });
      mod.apply({ slots: { inject: (_slot, fn) => fn(), register: (meta, comp) => { if (meta?.name === 'main') PanelComp = comp; } } });
      stateIdx = 0;
      PanelComp();
      assert.equal(typeof capturedLoad, 'function');

      // 1st poll succeeds -> 1 run, 1 egress, loadError === null!
      await capturedLoad();
      const dataIdx = 2, loadErrIdx = 4;
      assert.equal(states[dataIdx].runs.length, 1);
      assert.equal(states[dataIdx].egress.h1.listening, true);
      assert.equal(states[dataIdx].stale.runs, false);
      assert.equal(states[loadErrIdx], null);

      // 2nd poll fails ONLY agent.list & egress.status -> MUST preserve last-known run & egress, mark stale & keep loadError!
      failAgentsAndEgress = true;
      await capturedLoad();
      assert.equal(states[dataIdx].runs.length, 1, 'failed agent.list poll must preserve last-known runs');
      assert.equal(states[dataIdx].egress.h1.listening, true, 'failed egress.status poll must preserve last-known egress');
      assert.equal(states[dataIdx].stale.runs, true, 'must mark runs stale');
      assert.ok(states[dataIdx].stale.egress.h1, 'must mark egress host stale');
      assert.ok(states[loadErrIdx], 'loadError must NOT be cleared to null on partial polling failure');
    } finally {
      globalThis.window = origWindow;
      globalThis.fetch = origFetch;
    }

    // Part B (#4817352396): mergeAttachLogState & RunRow preserve truncated warning and incrementally tail by cursor!
    const s1 = mergeAttachLogState(null, {
      truncated: true,
      run: { last_seq: 5 },
      events: [{ seq: 4, kind: 'assistant_delta', data: { delta: 'tail4' } }, { seq: 5, kind: 'assistant_delta', data: { delta: 'tail5' } }],
    }, false);
    assert.equal(s1.truncated, true);
    assert.equal(s1.lastSeq, 5);
    assert.deepEqual(s1.events.map(e => e.seq), [4, 5]);

    const s2 = mergeAttachLogState(s1, {
      truncated: false,
      run: { last_seq: 7 },
      events: [{ seq: 5, kind: 'assistant_delta', data: { delta: 'dup5' } }, { seq: 6, kind: 'assistant_delta', data: { delta: 'six' } }, { seq: 7, kind: 'exited', data: { exit_code: 0, state: 'completed' } }],
    }, true);
    assert.equal(s2.truncated, true, 'earlier truncation flag must be preserved across incremental appends');
    assert.equal(s2.lastSeq, 7);
    assert.deepEqual(s2.events.map(e => e.seq), [4, 5, 6, 7]);

    // Render RunsTab + expanded RunRow to verify stale badges, truncated warning & cursor continuation call!
    const attachCalls = [];
    const rowStates = [];
    let rowIdx = 0;
    const rowRefs = [];
    let refIdx = 0;
    const rowReact = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      useState(init) {
        const i = rowIdx++;
        if (i >= rowStates.length) rowStates.push(typeof init === 'function' ? init() : init);
        const set = val => { rowStates[i] = typeof val === 'function' ? val(rowStates[i]) : val; };
        return [rowStates[i], set];
      },
      useEffect() {},
      useRef(init) { const i = refIdx++; if (i >= rowRefs.length) rowRefs.push({ current: init }); return rowRefs[i]; },
    };
    const RunsTab = createRunsTab({
      React: rowReact,
      call: async (_method, params) => {
        attachCalls.push(params);
        return {
          truncated: params.last_seq === 0,
          run: { last_seq: params.last_seq === 0 ? 5 : 7 },
          events: params.last_seq === 0
            ? [{ seq: 4, kind: 'assistant_delta', data: { delta: 'tail4' } }, { seq: 5, kind: 'assistant_delta', data: { delta: 'tail5' } }]
            : [{ seq: 6, kind: 'assistant_delta', data: { delta: 'six' } }],
        };
      },
      Badge: props => ({ type: 'Badge', props }), Button: props => ({ type: 'Button', props }),
      TextInput: props => ({ type: 'TextInput', props }), Empty: props => ({ type: 'Empty', props }),
      SectionHead: props => ({ type: 'SectionHead', props }),
    });
    const renderAll = node => {
      if (!node || typeof node !== 'object') return node;
      if (Array.isArray(node)) return node.map(renderAll);
      if (typeof node.type === 'function') return renderAll(node.type(node.props));
      return { ...node, children: renderAll(node.children) };
    };
    const findNode = (node, pred) => {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) { for (const x of node) { const h = findNode(x, pred); if (h) return h; } return null; }
      if (pred(node)) return node;
      return findNode(node.children, pred);
    };
    const props = {
      t: TEXT.en,
      data: { runs: [{ run_id: 'r1', environment_id: 'ws1', session_id: 's1', backend: 'codex', state: 'running', last_seq: 5 }], egress: { h1: { listening: true } }, stale: { runs: true, egress: { h1: 'down' } } },
      hostName: () => 'box1', run: (_tag, fn) => fn(), busy: null, load: async () => {},
    };
    rowIdx = 0; refIdx = 0;
    const t1 = renderAll(RunsTab(props));
    assert.ok(JSON.stringify(t1).includes('runs-stale') && JSON.stringify(t1).includes('egress-stale'));
    await findNode(t1, n => n.props?.testId === 'run-logs').props.onClick();
    rowIdx = 0; refIdx = 0;
    const t2 = renderAll(RunsTab(props));
    assert.ok(findNode(t2, n => n.props?.['data-testid'] === 'run-log-truncated'), 'expanded RunRow must surface run-log-truncated');
    await findNode(t2, n => n.props?.testId === 'run-log-refresh').props.onClick();
    assert.equal(attachCalls[0].last_seq, 0);
    assert.equal(attachCalls[1].last_seq, 5, 'refresh button must continue from previous lastSeq cursor');
  });

  it('P2: PROVIDER_ROUTE rejects slash route team/openai & filters legacy catalog while allowing slashes in model IDs (#4817352400)', () => {
    const env = makeTempStore();
    try {
      const profiles = new ProfileService({ store: env.store, credentials: () => undefined });
      // 1. New write with slash in provider route MUST be rejected!
      assert.throws(
        () => profiles.create(env.principal, {
          name: 'bad-route',
          content: { backends: {}, model_config: { providers: { 'team/openai': { api: 'openai-responses', baseURL: 'https://api.example/v1', models: ['m'] } } } },
        }),
        err => err instanceof StudioError && err.code === 'invalid-profile',
      );

      // 2. Valid route with slash INSIDE model ID MUST succeed in create, catalog AND validateBackendModel!
      const okProf = profiles.create(env.principal, {
        name: 'slash-model',
        content: { backends: {}, model_config: { providers: { openrouter: { api: 'openai-responses', baseURL: 'https://openrouter.ai/api/v1', models: ['anthropic/claude-3.7', { id: 'openai/gpt-5' }] } } } },
      });
      // Inject a legacy DB profile with slash route team/openai directly to verify catalog skips unroutable legacy routes!
      const legacySlashRoute = canonical({
        backends: {},
        model_config: { providers: { 'team/openai': { api: 'openai-responses', baseURL: 'https://api.example/v1', models: ['m'] } } },
      });
      env.store.db.prepare(
        `INSERT INTO environment_profiles(profile_id,principal_id,name,content_json,digest,state,created_at,updated_at)
         VALUES('p-legacy-slash',?,'legacy-slash',?,?,'ready','t','t')`,
      ).run(env.principal, JSON.stringify(legacySlashRoute), digestOf(legacySlashRoute));

      const catalog = listCatalogModelsForBackend(profiles, env.principal, AgentBackend.codex);
      assert.deepEqual(catalog.map(m => m.id), ['openrouter/anthropic/claude-3.7', 'openrouter/openai/gpt-5']);
      // Every returned catalog model MUST pass validateBackendModel cleanly!
      for (const item of catalog) {
        assert.doesNotThrow(() => validateBackendModel(okProf.content, AgentBackend.codex, item.id));
      }
    } finally { env.cleanup(); }
  });
});
