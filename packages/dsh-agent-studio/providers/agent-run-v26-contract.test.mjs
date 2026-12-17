// Contract tests for PR #3 review #6211660387 (v26, 1 P1 + 1 P2 findings):
// - #4817540788 (P1): Deferred atomic bootstrap commit & column-preserving rollback never clobber concurrent host.tags / profile.assign updates while preserving prior identity/generation/token on EACCES
// - #4817540792 (P2): client.js load() compares against appliedSeq (latest committed) so slow continuous overlapping polling (6 rounds) shows data without waiting for polling to stop, while still dropping out-of-order late older responses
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
  const dir = mkdtempSync(join(tmpdir(), 'as-v26-'));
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

function makePanelHarness(fetchImpl) {
  const clientSrc = readFileSync(join(REPO, 'packages/dsh-agent-studio/client/client.js'), 'utf8');
  const states = [];
  const refs = [];
  let stateIdx = 0;
  let refIdx = 0;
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
    useRef(init) {
      const i = refIdx++;
      if (i >= refs.length) refs.push({ current: init });
      return refs[i];
    },
  };
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;
  let factoryFn;
  globalThis.window = { __ModuleLoader__: { load({ factory }) { factoryFn = factory; } } };
  globalThis.fetch = fetchImpl;
  new Function(clientSrc)();
  const mod = factoryFn(id => { if (id === 'react') return fakeReact; throw new Error(id); });
  mod.apply({ slots: { inject: (_slot, fn) => fn(), register: (meta, comp) => { if (meta?.name === 'main') PanelComp = comp; } } });
  stateIdx = 0; refIdx = 0;
  PanelComp();
  return {
    load: capturedLoad,
    getData: () => states[2],
    getLoadError: () => states[4],
    restore: () => { globalThis.window = origWindow; globalThis.fetch = origFetch; },
  };
}

describe('Deferred atomic bootstrap commit & non-starving UI load sequencing v26 (#6211660387)', () => {
  it('P1: failed re-bootstrap during async credential wait preserves concurrent host.tags & profile.assign updates AND original identity/token (#4817540788)', async () => {
    const env = makeTempEnv();
    const sha = binaryDigest(DAEMON_BIN);
    let pauseCredRef = null;
    let hitCredGate;
    let releaseCredGate;
    let credGateReached;
    let credGatePromise;
    const armCredGate = ref => {
      pauseCredRef = ref;
      credGateReached = new Promise(res => { hitCredGate = res; });
      credGatePromise = new Promise(res => { releaseCredGate = res; });
    };

    try {
      const hosts = new HostProvider({ store: env.store });
      const profiles = new ProfileService({
        store: env.store,
        credentials: () => ({
          async resolve(ref) {
            if (ref === pauseCredRef) {
              pauseCredRef = null;
              hitCredGate();
              await credGatePromise;
            }
            return { value: 'secret-val' };
          },
        }),
      });
      const daemonHub = new DaemonHub({ root: env.stateDir, store: env.store });
      const bootstrap = new BootstrapService({
        hosts, profiles, daemonHub, distDir: DIST_DIR, getOrigin: () => 'http://127.0.0.1:8787',
      });

      const p1 = profiles.create(env.principal, { name: 'p-init', content: { backends: {} } });
      const p2 = profiles.create(env.principal, { name: 'p-re', content: { backends: {}, secrets: ['AGENT_STUDIO_REBOOT_KEY'] } });
      const p3 = profiles.create(env.principal, { name: 'p-conc', content: { backends: {} } });

      // 1. Initial successful bootstrap with tags=['before'] and profile p1.
      const tok0 = bootstrap.issueToken(env.principal, { name: 'edge-box', tags: ['before'], profile_id: p1.profile_id });
      const initial = await bootstrap.completeCallback({ token: tok0.token, arch: ARCH, daemon_sha256: sha, identity: '1'.repeat(64) }, '10.0.0.10');
      assert.deepEqual(hosts.get(env.principal, initial.host_id).tags, ['before']);
      assert.equal(daemonHub.verifyToken(initial.host_id, initial.host_token), true);

      // 2. Start re-bootstrap awaiting AGENT_STUDIO_REBOOT_KEY; concurrently update host.tags -> ['after'] AND profile.assign -> p3,
      // then fail token persistence with EACCES!
      armCredGate('AGENT_STUDIO_REBOOT_KEY');
      const tok1 = bootstrap.issueToken(env.principal, { name: 'edge-box', tags: ['re-tag'], profile_id: p2.profile_id, replace_host: true });
      const reCall = bootstrap.completeCallback({ token: tok1.token, arch: ARCH, daemon_sha256: sha, identity: '2'.repeat(64) }, '10.0.0.11');
      await credGateReached;

      // Concurrent normal writes succeed while re-bootstrap awaits credentials!
      hosts.setTags(env.principal, initial.host_id, ['after']);
      await profiles.assign(env.principal, initial.host_id, p3.profile_id);
      chmodSync(env.stateDir, 0o500);
      releaseCredGate();

      try {
        await assert.rejects(() => reCall);
      } finally {
        chmodSync(env.stateDir, 0o700);
      }

      // Assert: prior identity/generation/token preserved AND concurrent host.tags=['after'] + profile=p3 NOT lost!
      const after1 = hosts.get(env.principal, initial.host_id);
      assert.equal(after1.state, HostState.ready);
      assert.equal(after1.identity, '1'.repeat(64), 'prior identity must remain intact');
      assert.equal(after1.generation, 1, 'generation must remain 1');
      assert.deepEqual(after1.tags, ['after'], 'concurrent host.tags update must NOT be reverted to [before]');
      assert.equal(daemonHub.verifyToken(initial.host_id, initial.host_token), true, 'prior host_token must still verify');
      const bound1 = env.store.db.prepare('SELECT profile_id FROM host_profiles WHERE host_id=?').get(initial.host_id);
      assert.equal(bound1?.profile_id, p3.profile_id, 'concurrent profile.assign update must NOT be reverted');

      // 3. Also verify fallback path (custom-overridden profiles.assign) preserves concurrent host.tags update on rollback!
      const tok2 = bootstrap.issueToken(env.principal, { name: 'edge-box', tags: ['fallback-tag'], profile_id: p2.profile_id, replace_host: true });
      const origAssign = profiles.assign.bind(profiles);
      profiles.assign = async () => {
        hosts.setTags(env.principal, initial.host_id, ['after-fallback']);
        throw new StudioError('profile-not-found', 'simulated fallback failure');
      };
      await assert.rejects(
        () => bootstrap.completeCallback({ token: tok2.token, arch: ARCH, daemon_sha256: sha, identity: '3'.repeat(64) }, '10.0.0.12'),
        err => err instanceof StudioError && err.code === 'profile-not-found',
      );
      profiles.assign = origAssign;
      const after2 = hosts.get(env.principal, initial.host_id);
      assert.equal(after2.identity, '1'.repeat(64));
      assert.equal(after2.generation, 1);
      assert.deepEqual(after2.tags, ['after-fallback'], 'column-preserving fallback rollback must keep concurrent host.tags');
      assert.equal(daemonHub.verifyToken(initial.host_id, initial.host_token), true);
    } finally { env.cleanup(); }
  });

  it('P2: client.js load() displays data continuously across 6 slow overlapping rounds without waiting for polling to stop AND still drops late stale responses (#4817540792)', async () => {
    const ok = value => ({ ok: true, json: async () => ({ result: { ok: true, value } }) });
    const gates = new Map();
    let round = 0;

    const harness = makePanelHarness(async (_url, opts) => {
      const { method } = JSON.parse(opts.body);
      if (method === 'host.list') return ok([{ host_id: 'h1', name: 'box1', state: 'ready', daemon_online: false }]);
      if (method === 'workspace.list' || method === 'profile.list') return ok([]);
      if (method === 'agent.list') {
        const myRound = ++round;
        let release;
        const p = new Promise(res => { release = res; });
        gates.set(myRound, release);
        await p;
        return ok({ runs: [{ run_id: `run-${myRound}`, state: 'running', last_seq: myRound }] });
      }
      return ok({});
    });

    try {
      // Simulate 6 consecutive slow polls where round k+1 ALWAYS starts BEFORE round k completes!
      const promises = [];
      promises.push(harness.load()); // round 1 starts
      for (let k = 1; k <= 6; k += 1) {
        promises.push(harness.load()); // round k+1 starts while round k is still in flight!
        // Flush microtasks so round k+1 registers its gate before releasing round k.
        await Promise.resolve();
        gates.get(k)();
        await promises[k - 1];
        assert.equal(harness.getData().loaded, true, `round ${k} must commit loaded=true even while round ${k + 1} is already in flight`);
        assert.equal(harness.getData().runs[0].run_id, `run-${k}`, `round ${k} data must be rendered during continuous polling`);
        assert.equal(harness.getLoadError(), null);
      }

      // Now verify out-of-order protection STILL holds: round 7 (already started) is held while round 8 starts and finishes first!
      const p8 = harness.load(); // round 8
      await Promise.resolve();
      gates.get(8)();
      await p8;
      assert.equal(harness.getData().runs[0].run_id, 'run-8');

      // Releasing late older round 7 MUST NOT overwrite round 8!
      gates.get(7)();
      await promises[6];
      assert.equal(harness.getData().runs[0].run_id, 'run-8', 'late older round 7 must NOT overwrite already-committed round 8');
    } finally { harness.restore(); }
  });
});
