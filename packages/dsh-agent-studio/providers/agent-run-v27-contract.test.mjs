// Contract tests for PR #3 review #6211725741 (v27, 2 P1 + 1 P2 findings):
// - #4817595153 (P1): Crash-safe shared commit point between SQLite hosts and DaemonHub tokens:
//   (a) stageHostToken without commit/rollback + restart -> original token STILL verifies true, undelivered staged token verifies false
//   (b) SQLite commit with tokenHash + crash before staged.commit() + restart -> reconciled hub accepts committed token & rejects old token
// - #4817595158 (P1): Re-bootstrap started before credential rotation or revocation NEVER overwrites newer backendEnv with stale pre-resolved value
// - #4817595161 (P2): client.js polling enforces cancellable read timeout so hung agent.list preserves prior data, releases single-flight, and recovers on next interval tick
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HostArch, HostState, Store, StudioError } from '../store.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { binaryDigest } from '../hosts/daemon-deployer.mjs';
import { BootstrapService } from '../hosts/bootstrap-service.mjs';
import { DaemonHub } from '../hosts/daemon-hub.mjs';
import { HostProvider } from '../providers/host-provider.mjs';

const REPO = resolve(new URL('../../..', import.meta.url).pathname);
const DIST_DIR = join(REPO, 'daemon/dist');
const ARCH_NAME = process.arch === 'arm64' ? 'arm64' : 'amd64';
const ARCH = process.arch === 'arm64' ? HostArch.arm64 : HostArch.amd64;
const DAEMON_BIN = join(DIST_DIR, `agent-studio-daemon-linux-${ARCH_NAME}`);

function makeTempEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v27-'));
  const stateDir = join(dir, 'state');
  const store = new Store(stateDir);
  return {
    dir, stateDir, store, principal: store.principal,
    cleanup: () => {
      try { chmodSync(stateDir, 0o700); } catch (e) { void e; }
      try { store.close(); } catch (e) { void e; }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('Crash-safe token staging, credential rotation fence & read-poll timeout v27 (#6211725741)', () => {
  it('P1: stageHostToken without commit/rollback + restart keeps original token valid, AND SQLite-committed tokenHash recovers after pre-commit crash (#4817595153)', async () => {
    const env = makeTempEnv();
    const sha = binaryDigest(DAEMON_BIN);
    try {
      const hosts = new HostProvider({ store: env.store });
      const profiles = new ProfileService({ store: env.store, credentials: () => undefined });
      const hub1 = new DaemonHub({ root: env.stateDir, store: env.store });
      const bootstrap = new BootstrapService({
        hosts, profiles, daemonHub: hub1, distDir: DIST_DIR, getOrigin: () => 'http://127.0.0.1:8787',
      });

      // 1. Register host normally and confirm initial token works & daemon_token_hash is NOT leaked in public host.tools.
      const tok0 = bootstrap.issueToken(env.principal, { name: 'crash-box' });
      const initial = await bootstrap.completeCallback({ token: tok0.token, arch: ARCH, daemon_sha256: sha, identity: 'a'.repeat(64) }, '10.0.0.20');
      assert.equal(initial.state, HostState.ready);
      assert.equal(hub1.verifyToken(initial.host_id, initial.host_token), true);
      assert.equal(hosts.get(env.principal, initial.host_id).tools.daemon_token_hash, undefined, 'internal token hash must not leak in host.tools');

      // 2. Crash Point A: call stageHostToken WITHOUT commit() or rollback(), then boot a brand-new DaemonHub from disk!
      const stagedA = hub1.stageHostToken(initial.host_id);
      const restartedA = new DaemonHub({ root: env.stateDir, store: env.store });
      assert.equal(hosts.get(env.principal, initial.host_id).state, HostState.ready);
      assert.equal(restartedA.verifyToken(initial.host_id, initial.host_token), true, 'after crash between stage and SQLite commit, original host token MUST still verify');
      assert.equal(restartedA.verifyToken(initial.host_id, stagedA.token), false, 'undelivered staged token MUST NOT verify after pre-commit crash');
      stagedA.rollback();

      // 3. Crash Point B: SQLite commits host + tokenHash, then crash BEFORE stagedB.commit() writes daemon-tokens.json!
      const stagedB = hub1.stageHostToken(initial.host_id);
      await hosts.registerBootstrapped(env.principal, {
        name: 'crash-box', alias: '10.0.0.21', tags: [], identity: 'b'.repeat(64), arch: ARCH,
        daemon_sha256: sha, tokenHash: stagedB.hash, deferSideEffects: true,
      });
      // Do NOT call stagedB.commit(); construct new DaemonHub from disk -> reconciles from SQLite commit point!
      const restartedB = new DaemonHub({ root: env.stateDir, store: env.store });
      assert.equal(restartedB.verifyToken(initial.host_id, stagedB.token), true, 'restarted hub must reconcile SQLite-committed tokenHash');
      assert.equal(restartedB.verifyToken(initial.host_id, initial.host_token), false, 'superseded token must fail once SQLite committed new tokenHash');
      stagedB.rollback();
    } finally { env.cleanup(); }
  });

  it('P1: re-bootstrap started before credential rotation or revocation never reinstates stale backendEnv (#4817595158)', async () => {
    const env = makeTempEnv();
    const sha = binaryDigest(DAEMON_BIN);
    let currentSecret = 'one';
    let pauseFirstRead = false;
    let hitGate;
    let releaseGate;
    let gateReached;
    let gatePromise;
    const armGate = () => {
      pauseFirstRead = true;
      gateReached = new Promise(res => { hitGate = res; });
      gatePromise = new Promise(res => { releaseGate = res; });
    };

    try {
      const hosts = new HostProvider({ store: env.store });
      const profiles = new ProfileService({
        store: env.store,
        credentials: () => ({
          async resolve(ref) {
            if (ref !== 'AGENT_STUDIO_ROT_KEY') return undefined;
            const snapshotVal = currentSecret;
            if (pauseFirstRead) {
              pauseFirstRead = false;
              hitGate();
              await gatePromise;
            }
            return snapshotVal === undefined ? undefined : { value: snapshotVal };
          },
        }),
      });
      const daemonHub = new DaemonHub({ root: env.stateDir, store: env.store });
      const bootstrap = new BootstrapService({
        hosts, profiles, daemonHub, distDir: DIST_DIR, getOrigin: () => 'http://127.0.0.1:8787',
      });

      const prof = profiles.create(env.principal, {
        name: 'rot-prof',
        content: { backends: { codex: { credentials: { API_KEY: 'AGENT_STUDIO_ROT_KEY' } } } },
      });
      const tok0 = bootstrap.issueToken(env.principal, { name: 'rot-box', profile_id: prof.profile_id });
      const host0 = await bootstrap.completeCallback({ token: tok0.token, arch: ARCH, daemon_sha256: sha, identity: 'c'.repeat(64) }, '10.0.0.30');
      assert.equal(profiles.backendEnv(host0.host_id, 'codex').API_KEY, 'one');

      // Case 1: Rotation ('one' -> 'two') completes while re-bootstrap is paused holding stale 'one'!
      armGate();
      const tok1 = bootstrap.issueToken(env.principal, { name: 'rot-box', profile_id: prof.profile_id, replace_host: true });
      const re1 = bootstrap.completeCallback({ token: tok1.token, arch: ARCH, daemon_sha256: sha, identity: 'c'.repeat(64) }, '10.0.0.30');
      await gateReached;
      currentSecret = 'two';
      await profiles.refresh(host0.host_id);
      assert.equal(profiles.backendEnv(host0.host_id, 'codex').API_KEY, 'two');
      releaseGate();
      await re1;
      assert.equal(profiles.backendEnv(host0.host_id, 'codex').API_KEY, 'two', 'stale pre-resolved "one" must NEVER overwrite rotated "two"');

      // Case 2: Revocation ('two' -> undefined) completes while re-bootstrap is paused holding stale 'two'!
      armGate();
      const tok2 = bootstrap.issueToken(env.principal, { name: 'rot-box', profile_id: prof.profile_id, replace_host: true });
      const re2 = bootstrap.completeCallback({ token: tok2.token, arch: ARCH, daemon_sha256: sha, identity: 'c'.repeat(64) }, '10.0.0.30');
      await gateReached;
      currentSecret = undefined;
      await profiles.refresh(host0.host_id);
      assert.throws(() => profiles.backendEnv(host0.host_id, 'codex'), err => err instanceof StudioError && err.code === 'credential-not-configured');
      releaseGate();
      await re2;
      assert.throws(
        () => profiles.backendEnv(host0.host_id, 'codex'),
        err => err instanceof StudioError && err.code === 'credential-not-configured',
        'stale pre-resolved "two" must NEVER resurrect a revoked credential',
      );
    } finally { env.cleanup(); }
  });

  it('P2: client.js Panel poll times out hung agent.list, preserves prior data, releases single-flight & recovers on next interval tick (#4817595161)', async () => {
    const clientSrc = readFileSync(join(REPO, 'packages/dsh-agent-studio/client/client.js'), 'utf8');
    const states = [];
    const refs = [];
    const effects = [];
    let sIdx = 0;
    let rIdx = 0;
    let PanelComp = null;
    const fakeReact = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      useState(init) {
        const i = sIdx++;
        if (i >= states.length) states.push(typeof init === 'function' ? init() : init);
        const set = val => { states[i] = typeof val === 'function' ? val(states[i]) : val; };
        return [states[i], set];
      },
      useEffect(fn) { effects.push(fn); },
      useCallback(fn) { return fn; },
      useRef(init) { const i = rIdx++; if (i >= refs.length) refs.push({ current: init }); return refs[i]; },
    };

    const origWindow = globalThis.window;
    const origFetch = globalThis.fetch;
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;

    const timeouts = new Map();
    let nextTid = 1;
    let intervalFn = null;
    let agentCalls = 0;
    let phase = 'seed'; // 'seed' -> 'hang' -> 'recover'
    let abortObserved = false;

    const ok = value => ({ ok: true, json: async () => ({ result: { ok: true, value } }) });

    try {
      globalThis.setInterval = fn => { intervalFn = fn; return 999; };
      globalThis.clearInterval = () => { intervalFn = null; };
      globalThis.setTimeout = (fn, ms) => { const id = nextTid++; timeouts.set(id, { fn, ms }); return id; };
      globalThis.clearTimeout = id => { timeouts.delete(id); };

      let factoryFn;
      globalThis.window = { __ModuleLoader__: { load({ factory }) { factoryFn = factory; } } };
      globalThis.fetch = async (_url, opts) => {
        const { method } = JSON.parse(opts.body);
        if (method === 'host.list') return ok([{ host_id: 'h1', name: 'box1', state: 'ready', daemon_online: false }]);
        if (method === 'workspace.list' || method === 'profile.list') return ok([]);
        if (method === 'agent.list') {
          agentCalls += 1;
          if (phase === 'seed') return ok({ runs: [{ run_id: 'run-seed', state: 'running', last_seq: 1 }] });
          if (phase === 'hang') {
            opts?.signal?.addEventListener?.('abort', () => { abortObserved = true; });
            return new Promise(() => {}); // hangs forever even if signal ignored
          }
          return ok({ runs: [{ run_id: 'run-recovered', state: 'running', last_seq: 2 }] });
        }
        return ok({});
      };

      new Function(clientSrc)();
      const mod = factoryFn(id => { if (id === 'react') return fakeReact; throw new Error(id); });
      mod.apply({ slots: { inject: (_slot, fn) => fn(), register: (meta, comp) => { if (meta?.name === 'main') PanelComp = comp; } } });
      sIdx = 0; rIdx = 0;
      PanelComp();

      // Run Panel's poll effect (effects[1] is the polling useEffect; effects[0] is loadModules).
      const pollCleanup = effects[1]();
      const flush = async () => { await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); };
      await flush();
      assert.equal(agentCalls, 1);
      assert.equal(states[2].runs[0].run_id, 'run-seed');
      assert.equal(states[4], null);
      assert.equal(typeof intervalFn, 'function');

      // Switch to 'hang': trigger interval tick -> poll #2 hangs on agent.list!
      phase = 'hang';
      intervalFn();
      await flush();
      assert.equal(agentCalls, 2);

      // While poll #2 is in-flight (before read timeout), an extra interval tick MUST be suppressed (single-flight)!
      intervalFn();
      await flush();
      assert.equal(agentCalls, 2, 'single-flight must suppress overlapping timer tick before read timeout');
      assert.ok(timeouts.size >= 1, 'read call must register a cancellable timeout');

      // Fire the read timeout -> aborts fetch, preserves run-seed, marks stale & loadError=timeout, releases single-flight!
      for (const [id, entry] of [...timeouts.entries()]) {
        timeouts.delete(id);
        entry.fn();
      }
      await flush();
      assert.equal(abortObserved, true, 'read timeout must abort AbortController signal');
      assert.equal(states[2].runs[0].run_id, 'run-seed', 'timeout must preserve existing runs');
      assert.equal(states[2].stale.runs, true, 'timeout must mark runs stale');
      assert.equal(states[4]?.code, 'timeout', 'timeout must surface timeout loadError');

      // Next interval tick MUST recover cleanly (single-flight released!)!
      phase = 'recover';
      intervalFn();
      await flush();
      assert.equal(agentCalls, 3, 'next interval tick after timeout must launch fresh poll');
      assert.equal(states[2].runs[0].run_id, 'run-recovered');
      assert.equal(states[2].stale.runs, false);
      assert.equal(states[4], null);

      pollCleanup?.();
      assert.equal(timeouts.size, 0, 'unmount must leave zero dangling timers');
    } finally {
      globalThis.window = origWindow;
      globalThis.fetch = origFetch;
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });
});
