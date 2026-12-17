// Contract tests for PR #3 review #6211562591 (v25, 1 P1 + 2 P2 findings):
// - #4817453269 (P1): BootstrapService serializes same-name callbacks and commits/rolls back host record + profile binding + DaemonHub token atomically
//   (1) Interleaved A & B for same host name: A fails assign, B succeeds -> B's host & host_token remain intact and usable
//   (2) Re-bootstrap existing ready host when token file write fails -> DB keeps prior identity/generation=1/ready/profile AND old token still verifies
// - #4817453273 (P2): client.js load() sequences overlapping polls so stale success AND stale failure never overwrite a newer response
// - #4817453279 (P2): mergeAttachLogState + RunRow advance replay cursor only from received events (not run.last_seq), so event #2 after #1-only replay is fetched and rendered exactly once
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HostArch, HostState, Store, StudioError } from '../store.mjs';
import { AgentRun } from '../router/agent-run.mjs';
import { buildAttachSnapshotView } from '../router/agent-run-helpers.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { binaryDigest } from '../hosts/daemon-deployer.mjs';
import { BootstrapService } from '../hosts/bootstrap-service.mjs';
import { DaemonHub } from '../hosts/daemon-hub.mjs';
import { HostProvider } from '../providers/host-provider.mjs';
import { createRunsTab, mergeAttachLogState } from '../client/workspaces-tab.mjs';
import { TEXT } from '../client/i18n.mjs';

const REPO = resolve(new URL('../../..', import.meta.url).pathname);
const DIST_DIR = join(REPO, 'daemon/dist');
const ARCH_NAME = process.arch === 'arm64' ? 'arm64' : 'amd64';
const ARCH = process.arch === 'arm64' ? HostArch.arm64 : HostArch.amd64;
const DAEMON_BIN = join(DIST_DIR, `agent-studio-daemon-linux-${ARCH_NAME}`);

function makeTempEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v25-'));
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

describe('Atomic bootstrap serialization, load sequencing & attach replay cursor v25 (#6211562591)', () => {
  it('P1: same-name interleaved callbacks A(fail) & B(ok) preserve B host+token, AND failed re-bootstrap on token save preserves prior host+generation+token (#4817453269)', async () => {
    const env = makeTempEnv();
    const sha = binaryDigest(DAEMON_BIN);
    try {
      const hosts = new HostProvider({ store: env.store });
      const profiles = new ProfileService({ store: env.store, credentials: () => undefined });
      const daemonHub = new DaemonHub({ root: env.stateDir, store: env.store });
      const bootstrap = new BootstrapService({
        hosts, profiles, daemonHub, distDir: DIST_DIR, getOrigin: () => 'http://127.0.0.1:8787',
      });

      // Scenario 1: Interleaved concurrent callbacks A & B for the same host name "shared-box".
      // A's profile pA is deleted while A is mid-assign, while B (with valid pB) runs concurrently.
      const pA = profiles.create(env.principal, { name: 'prof-a', content: { backends: {} } });
      const pB = profiles.create(env.principal, { name: 'prof-b', content: { backends: {} } });
      const tokA = bootstrap.issueToken(env.principal, { name: 'shared-box', profile_id: pA.profile_id });
      const tokB = bootstrap.issueToken(env.principal, { name: 'shared-box', profile_id: pB.profile_id });

      let hitGateA;
      let releaseGateA;
      const gateReachedA = new Promise(res => { hitGateA = res; });
      const gatePromiseA = new Promise(res => { releaseGateA = res; });
      const origAssign = profiles.assign.bind(profiles);
      profiles.assign = async (principal, hostId, profileId) => {
        if (profileId === pA.profile_id) {
          hitGateA();
          await gatePromiseA;
          // Delete pA before calling origAssign -> A fails with profile-not-found!
          profiles.remove(principal, pA.profile_id);
        }
        return origAssign(principal, hostId, profileId);
      };

      const callA = bootstrap.completeCallback({ token: tokA.token, arch: ARCH, daemon_sha256: sha, identity: '1'.repeat(64) }, '10.0.0.1');
      await gateReachedA;
      // Launch B concurrently while A is paused mid-assign!
      const callB = bootstrap.completeCallback({ token: tokB.token, arch: ARCH, daemon_sha256: sha, identity: '2'.repeat(64) }, '10.0.0.2');
      releaseGateA();

      await assert.rejects(() => callA, err => err instanceof StudioError && err.code === 'profile-not-found');
      const resB = await callB;
      profiles.assign = origAssign;

      // B MUST remain ready, bound to pB, and its host_token MUST verify in DaemonHub!
      assert.equal(resB.state, HostState.ready);
      assert.ok(resB.host_token);
      const hostB = hosts.get(env.principal, resB.host_id);
      assert.equal(hostB.state, HostState.ready);
      assert.equal(hostB.identity, '2'.repeat(64));
      assert.equal(daemonHub.verifyToken(resB.host_id, resB.host_token), true, 'B token must remain valid after A rollback');
      const boundB = env.store.db.prepare('SELECT profile_id FROM host_profiles WHERE host_id=?').get(resB.host_id);
      assert.equal(boundB?.profile_id, pB.profile_id);

      // Also verify reverse order: C fails AFTER B already succeeded -> B stays intact!
      const pC = profiles.create(env.principal, { name: 'prof-c', content: { backends: {} } });
      const tokC = bootstrap.issueToken(env.principal, { name: 'shared-box', profile_id: pC.profile_id, replace_host: true });
      profiles.assign = async () => { throw new StudioError('profile-not-found', 'deleted mid-rebootstrap'); };
      await assert.rejects(
        () => bootstrap.completeCallback({ token: tokC.token, arch: ARCH, daemon_sha256: sha, identity: '3'.repeat(64) }, '10.0.0.3'),
        err => err instanceof StudioError && err.code === 'profile-not-found',
      );
      profiles.assign = origAssign;
      const hostBAfterC = hosts.get(env.principal, resB.host_id);
      assert.equal(hostBAfterC.state, HostState.ready);
      assert.equal(hostBAfterC.identity, '2'.repeat(64));
      assert.equal(hostBAfterC.generation, 1);
      assert.equal(daemonHub.verifyToken(resB.host_id, resB.host_token), true);

      // Scenario 2: Re-bootstrap an existing ready host with a NEW identity while daemon-tokens.json write fails!
      const tokRe = bootstrap.issueToken(env.principal, { name: 'shared-box', profile_id: pC.profile_id, replace_host: true });
      const genEvents = [];
      hosts.onEvent(ev => genEvents.push(ev));
      // Inject real token file write failure by making token directory unwritable!
      chmodSync(env.stateDir, 0o500);
      try {
        await assert.rejects(
          () => bootstrap.completeCallback({ token: tokRe.token, arch: ARCH, daemon_sha256: sha, identity: '4'.repeat(64) }, '10.0.0.4'),
        );
      } finally {
        chmodSync(env.stateDir, 0o700);
      }

      // Prior committed state MUST be 100% preserved: identity='2'*64, generation=1, ready, profile=pB, old token valid, ZERO generation events!
      const restored = hosts.get(env.principal, resB.host_id);
      assert.equal(restored.state, HostState.ready);
      assert.equal(restored.identity, '2'.repeat(64), 'failed re-bootstrap must restore prior identity');
      assert.equal(restored.generation, 1, 'failed re-bootstrap must keep generation=1');
      assert.equal(daemonHub.verifyToken(resB.host_id, resB.host_token), true, 'prior host_token must still verify after token persistence failure');
      const boundAfter = env.store.db.prepare('SELECT profile_id FROM host_profiles WHERE host_id=?').get(resB.host_id);
      assert.equal(boundAfter?.profile_id, pB.profile_id, 'failed re-bootstrap must restore prior profile assignment');
      assert.equal(genEvents.length, 0, 'failed re-bootstrap must NOT emit host generation change event');
    } finally { env.cleanup(); }
  });

  it('P2: client.js load() drops late stale success AND late stale failure after newer response (#4817453273)', async () => {
    let agentCall = 0;
    let hostCall = 0;
    let releaseStaleSuccess;
    let releaseStaleFailure;
    const staleSuccessGate = new Promise(res => { releaseStaleSuccess = res; });
    const staleFailureGate = new Promise(res => { releaseStaleFailure = res; });

    const ok = value => ({ ok: true, json: async () => ({ result: { ok: true, value } }) });
    const fail = (code, message) => ({ ok: true, json: async () => ({ result: { ok: false, error: { code, message } } }) });

    const harness = makePanelHarness(async (_url, opts) => {
      const { method } = JSON.parse(opts.body);
      if (method === 'host.list') {
        hostCall += 1;
        if (hostCall === 3) {
          // 3rd poll hangs and later throws a top-level load failure!
          await staleFailureGate;
          return fail('agent-studio/internal', 'late poll 3 failure');
        }
        return ok([{ host_id: 'h1', name: 'box1', state: 'ready', daemon_online: false }]);
      }
      if (method === 'workspace.list' || method === 'profile.list') return ok([]);
      if (method === 'agent.list') {
        agentCall += 1;
        if (agentCall === 1) {
          // 1st poll hangs and later resolves with empty runs: []!
          await staleSuccessGate;
          return ok({ runs: [] });
        }
        return ok({ runs: [{ run_id: 'r-fresh', state: 'running', last_seq: 4 }] });
      }
      return ok({});
    });

    try {
      // Case A: Stale success arrives AFTER newer poll succeeded with 1 run.
      const p1 = harness.load();
      const p2 = harness.load();
      await p2;
      assert.equal(harness.getData().runs.length, 1);
      assert.equal(harness.getData().runs[0].run_id, 'r-fresh');
      assert.equal(harness.getData().stale.runs, false);
      assert.equal(harness.getLoadError(), null);

      releaseStaleSuccess();
      await p1;
      assert.equal(harness.getData().runs.length, 1, 'late stale empty success must NOT overwrite newer run list');
      assert.equal(harness.getData().runs[0].run_id, 'r-fresh');
      assert.equal(harness.getData().stale.runs, false);
      assert.equal(harness.getLoadError(), null);

      // Case B: Stale failure arrives AFTER newer poll succeeded cleanly.
      const p3 = harness.load();
      const p4 = harness.load();
      await p4;
      assert.equal(harness.getData().runs.length, 1);
      assert.equal(harness.getLoadError(), null);

      releaseStaleFailure();
      await p3;
      assert.equal(harness.getData().runs.length, 1, 'late stale failure must NOT corrupt data');
      assert.equal(harness.getLoadError(), null, 'late stale failure must NOT overwrite newer clean loadError');
    } finally { harness.restore(); }
  });

  it('P2: buildAttachSnapshotView + mergeAttachLogState + RunRow keep replay cursor at #1 when run.last_seq=2 so #2 is fetched and rendered once (#4817453279)', async () => {
    // Reproduce exact coordinator race with REAL AgentRun + REAL buildAttachSnapshotView!
    const run = new AgentRun({ id: 'run-gap', environment_id: 'ws-1', session_id: 's-1', backend: 'codex', model: 'gpt-5' });
    // Live event #2 arrived on coordinator BEFORE attach replay batch (which only contains #1) finished.
    run.applyEvent({ seq: 2, kind: 'assistant_delta', data: { delta: 'second-event' } });
    const attachedBatch1 = {
      events: [{ seq: 1, kind: 'assistant_delta', data: { delta: 'first-event' } }],
      truncated: false,
      last_seq: 1,
    };
    const snapView = buildAttachSnapshotView(AgentRun, run, attachedBatch1, () => {});
    assert.equal(snapView.last_seq, 2, 'buildAttachSnapshotView reflects live seq=2');

    // Merge 1st attach response: replay cursor MUST stay at 1 while knownLastSeq tracks 2!
    const s1 = mergeAttachLogState(null, { run: snapView, events: attachedBatch1.events, truncated: false }, false);
    assert.equal(s1.events.length, 1);
    assert.equal(s1.events[0].seq, 1);
    assert.equal(s1.lastSeq, 1, 'replay cursor must NOT jump to run.last_seq=2 before event #2 is received');
    assert.equal(s1.knownLastSeq, 2);

    // Now drive REAL RunRow with effects enabled: opening logs fetches #1 (last_seq=0),
    // then useEffect sees knownLastSeq(2) > lastSeq(1) and automatically fetches from last_seq=1 -> #2 displayed ONCE!
    const attachCalls = [];
    const rowStates = [];
    const rowRefs = [];
    const pendingEffects = [];
    let sIdx = 0;
    let rIdx = 0;
    const rowReact = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      useState(init) {
        const i = sIdx++;
        if (i >= rowStates.length) rowStates.push(typeof init === 'function' ? init() : init);
        const set = val => { rowStates[i] = typeof val === 'function' ? val(rowStates[i]) : val; };
        return [rowStates[i], set];
      },
      useEffect(fn) { pendingEffects.push(fn); },
      useRef(init) {
        const i = rIdx++;
        if (i >= rowRefs.length) rowRefs.push({ current: init });
        return rowRefs[i];
      },
    };
    const RunsTab = createRunsTab({
      React: rowReact,
      call: async (_method, params) => {
        attachCalls.push(params);
        if (params.last_seq === 0) {
          return { run: snapView, events: attachedBatch1.events, truncated: false };
        }
        assert.equal(params.last_seq, 1, 'follow-up attach must resume from seq=1 so #2 is not skipped');
        return {
          run: snapView,
          events: [{ seq: 2, kind: 'assistant_delta', data: { delta: 'second-event' } }],
          truncated: false,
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
    const runProps = {
      t: TEXT.en,
      data: { runs: [{ run_id: 'run-gap', environment_id: 'ws-1', session_id: 's-1', backend: 'codex', state: 'running', last_seq: 2 }], egress: {}, stale: { runs: false, egress: {} } },
      hostName: () => 'box1',
      run: (_tag, fn) => fn(),
      busy: null,
      load: async () => {},
    };

    const renderTick = () => {
      sIdx = 0; rIdx = 0; pendingEffects.length = 0;
      return renderAll(RunsTab(runProps));
    };

    const t0 = renderTick();
    // Click "Logs" -> calls attach(last_seq=0) returning only #1 while run.last_seq=2.
    await findNode(t0, n => n.props?.testId === 'run-logs').props.onClick();

    // Re-render & run effects -> useEffect MUST auto-fetch from last_seq=1!
    renderTick();
    for (const fx of [...pendingEffects]) await fx();
    // Wait microtasks for async fetchLogs(1, true)
    await Promise.resolve();
    await Promise.resolve();

    const tFinal = renderTick();
    const logPre = findNode(tFinal, n => n.props?.['data-testid'] === 'run-log-output');
    const renderedText = String(logPre.children.join(''));
    assert.equal(attachCalls.map(c => c.last_seq).join(','), '0,1');
    assert.ok(renderedText.includes('#1 [assistant_delta] first-event'), 'event #1 must be rendered');
    assert.equal(renderedText.split('#2 [assistant_delta] second-event').length - 1, 1, 'event #2 must be rendered exactly once');

    // One more effect tick MUST NOT issue redundant attach calls once lastSeq === 2!
    for (const fx of [...pendingEffects]) await fx();
    assert.equal(attachCalls.length, 2, 'no further auto-tail calls once cursor reaches knownLastSeq');
  });
});
