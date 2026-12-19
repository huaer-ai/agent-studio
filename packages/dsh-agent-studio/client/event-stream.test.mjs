// Unit tests for M1 client SSE multi-tab leader election (Web Locks + BroadcastChannel),
// resync_required alignment, 401/403 fail-closed revocation, desktop approval notifier,
// RunsTab attention buckets/filters/mark-read/open-session, and 5-asset inlining.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createApprovalNotifier, createEventStreamController } from './event-stream.mjs';
import { classifyRunBucket, createRunsTab } from './runs-tab.mjs';
import { installClientAssets } from './assets.mjs';
import { TEXT } from './i18n.mjs';
import { RUN_TEXT } from './run-text.mjs';

function makeFakeBrowserPrimitives() {
  const openedSources = [];
  const channels = new Map();
  const lockQueues = new Map();

  class FakeBroadcastChannel {
    constructor(name) {
      this.name = name;
      this.closed = false;
      this.onmessage = null;
      if (!channels.has(name)) channels.set(name, new Set());
      channels.get(name).add(this);
    }
    postMessage(data) {
      if (this.closed) return;
      for (const peer of [...(channels.get(this.name) ?? [])]) {
        if (peer === this || peer.closed) continue;
        peer.onmessage?.({ data: structuredClone(data) });
      }
    }
    close() {
      this.closed = true;
      channels.get(this.name)?.delete(this);
    }
  }

  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.closed = false;
      this.listeners = new Map();
      this.onerror = null;
      openedSources.push(this);
    }
    addEventListener(name, fn) {
      if (!this.listeners.has(name)) this.listeners.set(name, new Set());
      this.listeners.get(name).add(fn);
    }
    emit(name, dataObj) {
      if (this.closed) return;
      const ev = { data: JSON.stringify(dataObj) };
      for (const fn of [...(this.listeners.get(name) ?? [])]) fn(ev);
    }
    triggerError() {
      if (this.closed) return;
      this.onerror?.(new Event('error'));
    }
    close() { this.closed = true; }
  }

  function pumpLock(name) {
    const q = lockQueues.get(name);
    if (!q || q.held || q.waiters.length === 0) return;
    const next = q.waiters.shift();
    if (next.aborted) { pumpLock(name); return; }
    q.held = true;
    Promise.resolve().then(() => next.cb()).finally(() => {
      q.held = false;
      next.resolve();
      pumpLock(name);
    });
  }

  const locks = {
    request(name, opts, cb) {
      if (!lockQueues.has(name)) lockQueues.set(name, { held: false, waiters: [] });
      const q = lockQueues.get(name);
      return new Promise((resolve, reject) => {
        const entry = { cb, resolve, aborted: false };
        if (opts?.signal?.aborted) {
          const e = new Error('aborted'); e.name = 'AbortError';
          reject(e); return;
        }
        opts?.signal?.addEventListener?.('abort', () => {
          entry.aborted = true;
          const idx = q.waiters.indexOf(entry);
          if (idx >= 0) {
            q.waiters.splice(idx, 1);
            const e = new Error('aborted'); e.name = 'AbortError';
            reject(e);
          }
        }, { once: true });
        q.waiters.push(entry);
        pumpLock(name);
      });
    },
  };

  return { FakeBroadcastChannel, FakeEventSource, locks, openedSources };
}

const flush = () => new Promise(r => setTimeout(r, 15));

describe('M1 event-stream: Web Locks multi-tab leader election, resync & auth revocation', () => {
  it('opens strictly 1 EventSource across 8 tabs, fans out events, and fails over when leader closes', async () => {
    const env = makeFakeBrowserPrimitives();
    const states = Array.from({ length: 8 }, () => null);
    const tabs = states.map((_, i) => createEventStreamController({
      EventSourceImpl: env.FakeEventSource,
      BroadcastChannelImpl: env.FakeBroadcastChannel,
      locks: env.locks,
      fetchImpl: async () => ({ status: 204 }),
      onState: s => { states[i] = s; },
    }));

    for (const tab of tabs) tab.start();
    await flush();

    const active = env.openedSources.filter(s => !s.closed);
    assert.equal(active.length, 1, '8 tabs must share strictly 1 SSE connection via Web Locks');
    assert.equal(states.filter(s => s?.isLeader).length, 1, 'strictly 1 leader tab');

    active[0].emit('snapshot', {
      schema_version: 1, type: 'snapshot', cursor: 5,
      summary: { runs: { pending_approvals: 1 } },
      pending_approvals: [{ run_id: 'r1', approval_id: 'ap1' }],
    });
    for (let i = 0; i < 8; i += 1) {
      assert.equal(states[i].mode, 'live');
      assert.equal(states[i].cursor, 5);
      assert.equal(states[i].pendingApprovals.length, 1);
    }

    active[0].emit('change', {
      schema_version: 1, type: 'change', event_id: 6, topic: 'run', action: 'approval_request',
      summary: { runs: { pending_approvals: 2 } },
      pending_approvals: [{ run_id: 'r1', approval_id: 'ap1' }, { run_id: 'r2', approval_id: 'ap2' }],
    });
    for (let i = 0; i < 8; i += 1) {
      assert.equal(states[i].cursor, 6);
      assert.equal(states[i].pendingApprovals.length, 2);
    }

    // Leader tab closes -> next waiting tab acquires Web Lock and carries ?last_event_id=6
    const leaderIdx = states.findIndex(s => s.isLeader);
    tabs[leaderIdx].stop();
    await flush();
    const afterFailover = env.openedSources.filter(s => !s.closed);
    assert.equal(afterFailover.length, 1, 'exactly 1 failover SSE connection opened');
    assert.match(afterFailover[0].url, /last_event_id=6$/);

    for (const tab of tabs) tab.stop();
  });

  it('propagates resync_required to all tabs and realigns counts on following snapshot', async () => {
    const env = makeFakeBrowserPrimitives();
    const resyncs = [0, 0];
    const states = [null, null];
    const tabs = [0, 1].map(i => createEventStreamController({
      EventSourceImpl: env.FakeEventSource,
      BroadcastChannelImpl: env.FakeBroadcastChannel,
      locks: env.locks,
      fetchImpl: async () => ({ status: 204 }),
      onState: s => { states[i] = s; },
      onResync: () => { resyncs[i] += 1; },
    }));
    tabs.forEach(t => t.start());
    await flush();
    const src = env.openedSources[0];
    src.emit('resync_required', { schema_version: 1, reason: 'buffer_overflow', cursor: 40 });
    src.emit('snapshot', {
      schema_version: 1, type: 'snapshot', cursor: 40,
      summary: { runs: { pending_approvals: 0 } },
      pending_approvals: [],
    });
    assert.deepEqual(resyncs, [1, 1]);
    assert.equal(states[0].cursor, 40);
    assert.equal(states[1].cursor, 40);
    assert.equal(states[1].pendingApprovals.length, 0);
    tabs.forEach(t => t.stop());
  });

  it('401 HEAD probe immediately stops retries, broadcasts auth_revoked, and clears cached approvals across all tabs', async () => {
    const env = makeFakeBrowserPrimitives();
    const revoked = [];
    const states = [null, null];
    const tabs = [0, 1].map(i => createEventStreamController({
      EventSourceImpl: env.FakeEventSource,
      BroadcastChannelImpl: env.FakeBroadcastChannel,
      locks: env.locks,
      fetchImpl: async () => ({ status: 401 }),
      onState: s => { states[i] = s; },
      onAuthRevoked: st => revoked.push([i, st]),
    }));
    tabs.forEach(t => t.start());
    await flush();
    const src = env.openedSources[0];
    src.emit('snapshot', {
      schema_version: 1, type: 'snapshot', cursor: 3,
      summary: { runs: { pending_approvals: 2 } },
      pending_approvals: [{ run_id: 'r1', approval_id: 'ap1' }],
    });
    assert.equal(states[1].pendingApprovals.length, 1);

    src.triggerError();
    await flush();
    assert.equal(env.openedSources.filter(s => !s.closed).length, 0);
    assert.equal(states[0].mode, 'unauthorized');
    assert.equal(states[1].mode, 'unauthorized');
    assert.deepEqual(states[0].pendingApprovals, []);
    assert.deepEqual(states[1].pendingApprovals, []);
    assert.equal(states[0].summary, null);
    assert.equal(revoked.length, 2);
    tabs.forEach(t => t.stop());
  });

  it('transient error enters degraded mode and reconnects after backoff carrying last_event_id', async () => {
    const env = makeFakeBrowserPrimitives();
    const timers = [];
    let state = null;
    const ctrl = createEventStreamController({
      EventSourceImpl: env.FakeEventSource,
      BroadcastChannelImpl: env.FakeBroadcastChannel,
      locks: env.locks,
      fetchImpl: async () => { throw new Error('network down'); },
      setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimer: () => {},
      onState: s => { state = s; },
    });
    ctrl.start();
    await flush();
    env.openedSources[0].emit('snapshot', { schema_version: 1, cursor: 11, summary: {}, pending_approvals: [] });
    env.openedSources[0].triggerError();
    await flush();
    assert.equal(state.mode, 'degraded');
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 1000);
    timers[0].fn();
    assert.equal(env.openedSources.length, 2);
    assert.match(env.openedSources[1].url, /last_event_id=11$/);
    ctrl.stop();
  });
});

describe('M1 approval notifier & attention inbox classification/UI', () => {
  it('createApprovalNotifier suppresses baseline snapshot and alerts once per new approval', () => {
    const fired = [];
    class FakeNotification {
      static permission = 'granted';
      constructor(title, opts) { fired.push({ title, opts }); }
    }
    const notifier = createApprovalNotifier({ NotificationImpl: FakeNotification });
    assert.equal(notifier.notify([{ run_id: 'r0', approval_id: 'old' }], { enabled: true }), 0, 'baseline seed must not spam');
    assert.equal(notifier.notify([{ run_id: 'r0', approval_id: 'old' }, { run_id: 'r1', approval_id: 'new1' }], { enabled: true }), 1);
    assert.equal(notifier.notify([{ run_id: 'r0', approval_id: 'old' }, { run_id: 'r1', approval_id: 'new1' }], { enabled: true }), 0, 'deduplicated');
    assert.equal(fired.length, 1);
  });

  it('classifyRunBucket sorts runs into needs_attention, running, completed, and archived accurately', () => {
    assert.equal(classifyRunBucket({ state: 'running', pending_approval_id: 'ap1' }), 'needs_attention');
    assert.equal(classifyRunBucket({ state: 'running', start_uncertain: true }), 'needs_attention');
    assert.equal(classifyRunBucket({ state: 'running', error: 'err' }), 'needs_attention');
    assert.equal(classifyRunBucket({ state: 'running' }, { hasUnconfirmedInput: true }), 'needs_attention');
    assert.equal(classifyRunBucket({ state: 'failed' }), 'needs_attention');
    assert.equal(classifyRunBucket({ state: 'failed' }, { acknowledged: true }), 'archived');
    assert.equal(classifyRunBucket({ state: 'running' }), 'running');
    assert.equal(classifyRunBucket({ state: 'completed' }), 'completed');
    assert.equal(classifyRunBucket({ state: 'completed' }, { acknowledged: true }), 'archived');
    assert.equal(classifyRunBucket({ state: 'interrupted' }), 'archived');
  });

  it('keeps EN and ZH RUN_TEXT keys 100% aligned', () => {
    assert.deepEqual(Object.keys(RUN_TEXT.en).sort(), Object.keys(RUN_TEXT.zh).sort());
  });

  function makeRunsRenderer(call = async () => ({})) {
    const instances = new Map();
    let slots = [], index = 0, reqN = 0;
    const React = {
      Fragment: 'Fragment',
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      useState(initial) {
        const state = slots, i = index++;
        if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
        return [state[i], update => { state[i] = typeof update === 'function' ? update(state[i]) : update; }];
      },
      useRef(initial) { return slots[index++] ??= { current: initial }; },
      useEffect() {},
    };
    const RunsTab = createRunsTab({
      React, call, requestId: () => `id-${++reqN}`, timeoutMs: 5000,
      Badge: 'Badge', Button: 'Button', TextInput: 'TextInput', Empty: 'Empty', SectionHead: 'SectionHead', Problem: 'Problem',
    });
    const render = props => {
      const controls = new Map();
      const visit = (node, path) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) { node.forEach((c, i) => visit(c, `${path}.${i}`)); return; }
        if (typeof node.type === 'function') {
          const id = `${path}/${node.type.name}:${node.props.key ?? ''}`;
          if (!instances.has(id)) instances.set(id, []);
          slots = instances.get(id); index = 0;
          visit(node.type(node.props), id);
        } else {
          const id = node.props?.['data-testid'] ?? node.props?.testId;
          if (id) { if (!controls.has(id)) controls.set(id, []); controls.get(id).push(node); }
          visit(node.children, path);
        }
      };
      visit(React.createElement(RunsTab, props), 'root');
      return controls;
    };
    return { render };
  }

  it('RunsTab renders grouped attention buckets, bounded completed note, filters, mark-read, open-session, and live status', () => {
    const { render } = makeRunsRenderer();
    const openedSessions = [];
    const baseProps = {
      t: TEXT.en,
      data: {
        hosts: [{ host_id: 'h1', name: 'lab' }, { host_id: 'h2', name: 'gpu' }],
        workspaces: [{ workspace_id: 'w1', host_id: 'h1', name: 'api' }, { workspace_id: 'w2', host_id: 'h2', name: 'ml' }],
        runs: [
          { run_id: 'r-ap', environment_id: 'w1', session_id: 'sess-1', backend: 'claude-code', model: 'sonnet', state: 'running', pending_approval_id: 'ap-1', last_seq: 3 },
          { run_id: 'r-run', environment_id: 'w2', session_id: 'sess-2', backend: 'codex', model: 'gpt-5', state: 'running', last_seq: 2 },
          { run_id: 'r-ok', environment_id: 'w1', session_id: 'sess-3', backend: 'opencode', model: 'm1', state: 'completed', exit_code: 0, last_seq: 9 },
          { run_id: 'r-int', environment_id: 'w2', session_id: 'sess-4', backend: 'agy', model: 'm2', state: 'interrupted', last_seq: 4 },
        ],
        egress: {}, stale: {},
      },
      hostName: id => (id === 'h1' ? 'lab' : 'gpu'),
      run: (_k, fn) => fn(), busy: null, load: async () => {},
      eventsMode: 'live',
      openRunSession: entry => openedSessions.push(entry.session_id),
      knownSessionIds: new Set(['sess-1', 'sess-3']),
      notifyEnabled: false, notifyPermission: 'default', onToggleNotify: () => {},
    };
    let controls = render(baseProps);
    assert.ok(controls.get('events-status')?.[0]?.props['data-mode'] === 'live');
    assert.ok(controls.get('runs-notify-toggle')?.[0]);
    assert.ok(controls.get('runs-group-needs_attention'));
    assert.ok(controls.get('runs-group-running'));
    assert.ok(controls.get('runs-group-completed'));
    assert.ok(controls.get('runs-completed-bounded-note'));
    assert.ok(controls.get('runs-group-archived'));

    assert.equal(controls.get('run-open-session')?.length, 2);
    controls.get('run-open-session')[0].props.onClick();
    assert.deepEqual(openedSessions, ['sess-1']);

    controls.get('run-mark-read')[0].props.onClick();
    controls = render(baseProps);
    assert.equal(controls.get('runs-group-completed'), undefined);
    assert.ok(controls.get('run-unmark-read'));

    controls.get('runs-filter-host')[0].props.onChange({ target: { value: 'h2' } });
    controls = render(baseProps);
    assert.equal(controls.get('runs-group-needs_attention'), undefined);
    assert.equal(controls.get('agent-run')?.length, 2);

    controls.get('runs-clear-filters')[0].props.onClick();
    controls = render(baseProps);
    assert.equal(controls.get('agent-run')?.length, 4);
  });

  it('preserves draft, unconfirmed input banner, and in-flight retry receipt across running <-> needs_attention bucket moves', async () => {
    const releaseRetry = Promise.withResolvers();
    let callCount = 0;
    const { render } = makeRunsRenderer(async (_method, payload) => {
      callCount += 1;
      if (callCount === 1) throw Object.assign(new Error('network drop'), { code: 'network' });
      await releaseRetry.promise;
      return { accepted: true, op_id: payload.op_id };
    });
    const props = {
      t: TEXT.en,
      data: { runs: [{ run_id: 'r1', environment_id: 'w1', session_id: 's1', backend: 'codex', model: 'gpt-5', state: 'running', last_seq: 1 }], workspaces: [], hosts: [], egress: {}, stale: {} },
      hostName: () => 'lab', run: (_k, fn) => fn(), busy: null, load: async () => {},
    };
    let ui = render(props);
    assert.ok(ui.get('runs-group-running'));
    ui.get('run-input-text')[0].props.onChange('deploy');
    ui = render(props);
    await ui.get('run-input-send')[0].props.onClick();
    ui = render(props);
    assert.ok(ui.get('runs-group-needs_attention'), 'unconfirmed input moves run into needs_attention');
    assert.equal(ui.get('run-input-text')[0].props.value, 'deploy', 'draft text must survive bucket move');
    assert.ok(ui.get('run-input-delivery'), 'unconfirmed notice must survive bucket move');
    const retryPromise = ui.get('run-input-send')[0].props.onClick();
    ui = render(props);
    assert.ok(ui.get('runs-group-needs_attention'), 'must not bounce out of needs_attention mid-retry');
    releaseRetry.resolve();
    await retryPromise;
    ui = render(props);
    assert.ok(ui.get('runs-group-running'), 'resolving retry moves run cleanly back to running');
    assert.equal(ui.get('run-input-text')[0].props.value, '');
    assert.equal(ui.get('run-input-delivery'), undefined);
  });

  it('inlines helper modules recursively into served assets preserving exact 5-asset surface', () => {
    const routes = new Map();
    const dispose = installClientAssets({
      webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
      admit: () => true,
    });
    try {
      assert.equal(routes.size, 5);
      const readAsset = name => {
        let body = '';
        const res = {
          statusCode: 0, headers: {},
          setHeader(k, v) { this.headers[k] = v; },
          end(chunk) { body = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? ''); },
        };
        routes.get(`/agent-studio-assets/${name}`)({ method: 'GET' }, res);
        assert.equal(res.statusCode, 200);
        return body;
      };
      const wsBody = readAsset('workspaces-tab.mjs');
      assert.equal(wsBody.includes('./event-stream.mjs'), false);
      assert.equal(wsBody.includes('./event-widgets.mjs'), false);
      assert.equal(wsBody.includes('./run-inbox-helpers.mjs'), false);
      assert.equal(wsBody.includes('./runs-tab.mjs'), false);
      assert.ok(wsBody.includes('createEventStreamController'));
      assert.ok(wsBody.includes('installGlobalWidgets'));
      assert.ok(wsBody.includes('classifyRunBucket'));
      // Verify createEventStreamController is inlined strictly once (no duplicate export syntax error)
      assert.equal(wsBody.match(/export function createEventStreamController\b/g)?.length, 1);
      assert.equal(wsBody.match(/export function classifyRunBucket\b/g)?.length, 1);
      const hostsBody = readAsset('hosts-tab.mjs');
      assert.equal(hostsBody.includes('./form-controls.mjs'), false);
      assert.ok(hostsBody.includes('function Menu('));
    } finally {
      dispose();
    }
  });
});
