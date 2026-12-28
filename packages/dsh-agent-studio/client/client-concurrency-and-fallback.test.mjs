// Regression tests for #194 (fail-closed SessionFolder lazy fallback) and #195 (UI concurrency & stale-response fences).
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHostsTab } from './hosts-tab.mjs';
import { createRunsTab } from './runs-tab.mjs';
import { createProfilesTab } from './profiles-tab.mjs';
import { TEXT } from './i18n.mjs';

const CLIENT_JS = fileURLToPath(new URL('./client.js', import.meta.url));

function makeReact() {
  const stateByInstance = new Map();
  let currentId = 'root';
  let idx = 0;
  let effects = [];
  const React = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useId: () => 'id-1',
    useCallback: (fn, deps) => {
      const slots = stateByInstance.get(currentId);
      const i = idx++;
      const prev = slots[i];
      const changed = !prev || !deps || deps.length !== prev.deps.length || deps.some((d, j) => !Object.is(d, prev.deps[j]));
      if (changed) slots[i] = { fn, deps };
      return slots[i].fn;
    },
    useLayoutEffect: () => {},
    useState: init => {
      const slots = stateByInstance.get(currentId);
      const i = idx++;
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init;
      return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
    },
    useRef: init => {
      const slots = stateByInstance.get(currentId);
      const i = idx++;
      return slots[i] ??= { current: init };
    },
    useEffect: (fn, deps) => {
      const slots = stateByInstance.get(currentId);
      const i = idx++;
      const prev = slots[i];
      const changed = !prev || !deps || deps.length !== prev.deps.length || deps.some((d, j) => !Object.is(d, prev.deps[j]));
      if (changed) effects.push({ id: currentId, slot: i, fn, deps, prevCleanup: prev?.cleanup });
    },
  };
  function collect(node, path = 'r', out = []) {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { node.forEach((c, i) => collect(c, `${path}.${i}`, out)); return out; }
    out.push(node);
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name || 'anon'}:${node.props?.key ?? ''}`;
      if (!stateByInstance.has(key)) stateByInstance.set(key, []);
      const prevId = currentId, prevIdx = idx;
      currentId = key; idx = 0;
      const rendered = node.type({ ...node.props, children: node.children });
      currentId = prevId; idx = prevIdx;
      return collect(rendered, key, out);
    }
    (node.children ?? []).forEach((c, i) => collect(c, `${path}.${i}`, out));
    return out;
  }
  const flushEffects = () => {
    const pending = effects; effects = [];
    for (const e of pending) {
      e.prevCleanup?.();
      const cleanup = e.fn();
      stateByInstance.get(e.id)[e.slot] = { deps: e.deps, cleanup };
    }
  };
  const unmountPrefix = prefix => {
    for (const [k, slots] of [...stateByInstance.entries()]) {
      if (!k.startsWith(prefix)) continue;
      for (const s of slots) if (typeof s?.cleanup === 'function') s.cleanup();
      stateByInstance.delete(k);
    }
  };
  const render = rootEl => { const nodes = collect(rootEl); flushEffects(); return nodes; };
  return { React, render, unmountPrefix, find: (nodes, id) => nodes.filter(n => (n.props?.testId ?? n.props?.['data-testid']) === id) };
}

const uiDeps = (React, call) => ({
  React, call, parseTags: s => s.split(',').map(x => x.trim()).filter(Boolean),
  Badge: p => p.label, Button: p => p, Field: p => ({ type: 'div', props: p, children: p.children }),
  TextInput: p => p, Menu: p => p, Empty: p => p.text, SectionHead: p => ({ type: 'div', props: p, children: p.children }), Problem: p => p,
  requestId: (() => { let n = 0; return () => `r-${++n}`; })(), timeoutMs: 5000,
});

test('#194: SessionFolder React.lazy catches asset import failure and renders fail-closed fallback without abdicating slot', async () => {
  const lazyLoaders = [];
  const registeredSlots = [];
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Suspense: ({ children }) => children,
    lazy: loader => { lazyLoaders.push(loader); return 'LazyFolder'; },
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useCallback: (fn, deps) => {
      const slots = stateByInstance.get(currentId);
      const i = idx++;
      const prev = slots[i];
      const changed = !prev || !deps || deps.length !== prev.deps.length || deps.some((d, j) => !Object.is(d, prev.deps[j]));
      if (changed) slots[i] = { fn, deps };
      return slots[i].fn;
    },
    useRef: init => ({ current: init }),
    useId: () => 'id-1',
  };
  let exported = null;
  const src = readFileSync(CLIENT_JS, 'utf8');
  const script = new vm.Script(src, { filename: 'client.js' });
  const ctxObj = {
    window: { __ModuleLoader__: { load: ({ factory }) => { exported = factory(id => (id === 'react' ? React : {})); } } },
    globalThis: {},
    navigator: { language: 'zh-CN' },
    console: { warn: () => {}, log: () => {}, error: () => {} },
    Promise, Set, Map, URL, Error, Object, Array, String, Number, Boolean, Math, Date, JSON, Symbol, RegExp, Uint8Array,
    setTimeout, clearTimeout, setInterval, clearInterval, AbortController,
  };
  ctxObj.globalThis = ctxObj;
  const vmCtx = vm.createContext(ctxObj);
  script.runInContext(vmCtx, {
    importModuleDynamically: async () => { throw new Error('network-failure-503'); },
  });
  assert.ok(exported?.apply);

  const slots = {
    inject: (_name, fn) => fn(),
    register: (meta, comp) => { registeredSlots.push({ meta, comp }); return () => {}; },
  };
  exported.apply({
    slots,
    inject: (deps, fn) => {
      if (deps.includes('remote')) fn({ remote: { $host: {} }, on: () => () => {}, slots });
      if (deps.includes('uiWorkspace')) fn({ get: () => ({ editProject: () => {} }), slots });
    },
  });
  assert.equal(lazyLoaders.length, 2);
  const envResolved = await lazyLoaders[0]();
  assert.equal(typeof envResolved?.default, 'function', 'environment row lazy loader must resolve to fail-closed null fallback');
  assert.equal(envResolved.default({}), null);
  const resolved = await lazyLoaders[1]();
  assert.equal(typeof resolved?.default, 'function', 'lazy loader must resolve to fallback component instead of rejecting');
  const el = resolved.default({});
  assert.equal(el.props['data-session-panel-row'], '');
  assert.equal(el.props['data-testid'], 'studio-session-folder-fallback');
  const folderSlot = registeredSlots.find(s => s.meta.name === 'conversation.session.panel.environment.row' && s.meta.id === 'project');
  const envSlot = registeredSlots.find(s => s.meta.name === 'conversation.session.panel.environment.row' && s.meta.id === 'environment');
  assert.equal(folderSlot.meta.priority, -1);
  assert.equal(envSlot.meta.priority, -1);
});

test('#195 (1): Panel.run blocks same-name synchronous double submit & keeps busy until slowest op finishes', async () => {
  const { React, render, find } = makeReact();
  let capturedRun = null;
  let capturedBusy = null;
  let exported = null;
  const src = readFileSync(CLIENT_JS, 'utf8').replace(/\bimport\(/g, '__import(');
  const script = new vm.Script(src, { filename: 'client.js' });
  const ctxObj = {
    window: { __ModuleLoader__: { load: ({ factory }) => { exported = factory(id => (id === 'react' ? React : {})); } } },
    __import: async spec => mods[spec],
    navigator: { language: 'en-US' },
    console: { warn: () => {}, log: () => {}, error: () => {} },
    fetch: async () => ({ ok: true, json: async () => ({ result: { ok: true, value: [] } }) }),
    crypto: { randomUUID: () => 'uuid-1' },
    Promise, Set, Map, URL, Error, Object, Array, String, Number, Boolean, Math, Date, JSON, Symbol, RegExp, Uint8Array,
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {}, AbortController,
  };
  ctxObj.globalThis = ctxObj;
  const vmCtx = vm.createContext(ctxObj);
  const mods = {
    '/agent-studio-assets/i18n.mjs': { dictionary: () => TEXT.en },
    '/agent-studio-assets/hosts-tab.mjs': { createFormControls: () => ({}), hostAvailability: () => 'ready', createHostsTab: () => () => null },
    '/agent-studio-assets/workspaces-tab.mjs': {
      sessionReady: () => true,
      createWorkspacesTab: () => ({ run, busy }) => { capturedRun = run; capturedBusy = busy; return null; },
      createRunsTab: () => () => null,
    },
    '/agent-studio-assets/profiles-tab.mjs': { createProfilesTab: () => () => null },
  };
  script.runInContext(vmCtx);
  let PanelComp = null;
  exported.apply({
    slots: { inject: (_n, fn) => fn(), register: (m, c) => { if (m.name === 'main') PanelComp = c; } },
  });
  render({ type: PanelComp, props: {} });
  await new Promise(r => setTimeout(r, 20));
  render({ type: PanelComp, props: {} });
  assert.equal(typeof capturedRun, 'function');

  // Same-name double submit is ignored synchronously.
  const gateA = Promise.withResolvers();
  const gateB = Promise.withResolvers();
  let countA = 0;
  const pA1 = capturedRun('op-a', async () => { countA += 1; await gateA.promise; });
  const pA2 = capturedRun('op-a', async () => { countA += 1; });
  const pB = capturedRun('op-b', async () => { await gateB.promise; });
  await pA2;
  assert.equal(countA, 1, 'synchronous re-entry with same op name must be blocked');
  render({ type: PanelComp, props: {} });
  assert.equal(capturedBusy, 'op-b');

  // Fast op-b finishing MUST NOT clear busy while op-a is still in flight.
  gateB.resolve();
  await pB;
  render({ type: PanelComp, props: {} });
  assert.equal(capturedBusy, 'op-a');

  gateA.resolve();
  await pA1;
  render({ type: PanelComp, props: {} });
  assert.equal(capturedBusy, null);

  // Also verify HostRow tags-save button honors disabled: busy !== null.
  const HostsTab = createHostsTab(uiDeps(React, async () => ({})));
  const hNodes = render({
    type: HostsTab,
    props: {
      t: TEXT.en, busy: 'tags:h1', run: (_k, fn) => fn(), load: async () => {}, go: () => {},
      data: { loaded: true, hosts: [{ host_id: 'h1', name: 'box', state: 'ready', tags: ['a'], transport: 'daemon', daemon_online: true }], workspaces: [], profiles: [], checks: {} },
    },
  });
  find(hNodes, 'tags-edit')[0].props.onClick();
  const hNodes2 = render({
    type: HostsTab,
    props: {
      t: TEXT.en, busy: 'tags:h1', run: (_k, fn) => fn(), load: async () => {}, go: () => {},
      data: { loaded: true, hosts: [{ host_id: 'h1', name: 'box', state: 'ready', tags: ['a'], transport: 'daemon', daemon_online: true }], workspaces: [], profiles: [], checks: {} },
    },
  });
  assert.equal(find(hNodes2, 'tags-save')[0].props.disabled, true);
});

test('#195 (2): RegisterHost fences slow bootstrap/register across unmount+mode switch & disables mode buttons while pending', async () => {
  const { React, render, find, unmountPrefix } = makeReact();
  const bootGate = Promise.withResolvers();
  let hostDraft = { adding: true, mode: 'bash', form: { name: 'node-a', origin: 'https://dsh.example.com' } };
  const setHostDraft = updater => { hostDraft = typeof updater === 'function' ? updater(hostDraft) : updater; };
  const HostsTab = createHostsTab(uiDeps(React, async method => {
    if (method === 'host.bootstrap_token') return bootGate.promise;
    return {};
  }));
  const props = (busy = null) => ({
    t: TEXT.en, busy, run: (_k, fn) => fn(), load: async () => {}, go: () => {},
    hostDraft, setHostDraft, openHere: () => {},
    data: { loaded: true, hosts: [], workspaces: [], profiles: [], checks: {} },
  });

  // Start slow bootstrap in bash mode.
  let nodes = render({ type: HostsTab, props: props() });
  find(nodes, 'register-host')[0].props.onSubmit({ preventDefault() {} });

  // While pending, mode switch buttons must be disabled.
  nodes = render({ type: HostsTab, props: props('bootstrap') });
  assert.equal(find(nodes, 'register-mode-bash')[0].props.disabled, true);
  assert.equal(find(nodes, 'register-mode-ssh')[0].props.disabled, true);

  // Unmount RegisterHost (simulating tab switch), remount, and switch to SSH mode.
  unmountPrefix('r');
  nodes = render({ type: HostsTab, props: props(null) });
  find(nodes, 'register-mode-ssh')[0].props.onClick();
  assert.equal(hostDraft.mode, 'ssh');

  // Resolve slow bash bootstrap -> MUST NOT populate draft.boot or show bootstrap box in SSH mode!
  bootGate.resolve({ command: 'curl https://stale | bash', expires_at: new Date(Date.now() + 60_000).toISOString(), registration_id: 'reg-old' });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(hostDraft.boot, null);
  nodes = render({ type: HostsTab, props: props(null) });
  assert.equal(find(nodes, 'bootstrap-command-box').length, 0);
});

test('#195 (3 & 4): RunRow.act blocks synchronous double click & fetchLogs aborts/ignores superseded requests', async () => {
  const { React, render, find } = makeReact();
  const interruptGate = Promise.withResolvers();
  const attachCalls = [];
  let interruptCount = 0;
  const RunsTab = createRunsTab(uiDeps(React, async (_method, payload, opts) => {
    if (payload.command === 'interrupt') { interruptCount += 1; return interruptGate.promise; }
    if (payload.command === 'attach') {
      const gate = Promise.withResolvers();
      attachCalls.push({ payload, signal: opts?.signal, gate });
      return gate.promise;
    }
    return {};
  }));
  const runEntry = { run_id: 'r1', session_id: 's1', environment_id: 'e1', backend: 'codex', state: 'running', last_seq: 5 };
  const renderRuns = () => render({
    type: RunsTab,
    props: { t: TEXT.en, data: { runs: [runEntry], workspaces: [], egress: {} }, hostName: id => id, run: (_k, fn) => fn(), busy: null, load: async () => {} },
  });

  // 1. Synchronous double-click on Interrupt fires only once.
  let nodes = renderRuns();
  const btn = find(nodes, 'run-interrupt')[0].props;
  const p1 = btn.onClick();
  const p2 = btn.onClick();
  assert.equal(interruptCount, 1);
  interruptGate.resolve({ ok: true });
  await Promise.all([p1, p2]);

  // 2. Overlapping fetchLogs: newer call aborts earlier call and ignores earlier failure/stale response.
  nodes = renderRuns();
  const pLog1 = find(nodes, 'run-logs')[0].props.onClick();
  assert.equal(attachCalls.length, 1);
  nodes = renderRuns();
  const pLog2 = find(nodes, 'run-log-refresh')[0].props.onClick();
  assert.equal(attachCalls.length, 2);
  assert.equal(attachCalls[0].signal?.aborted, true, 'superseded attach must be aborted');

  // Resolve newer call 2 first with seq=5, then reject older call 1!
  attachCalls[1].gate.resolve({ events: [{ seq: 5, kind: 'stdout', data: { text: 'fresh' } }], run: { last_seq: 5 } });
  await pLog2;
  attachCalls[0].gate.reject(Object.assign(new Error('stale fail'), { code: 'timeout' }));
  await pLog1;
  nodes = renderRuns();
  assert.equal(find(nodes, 'run-log-error').length, 0, 'superseded fetch error must not stall log panel');
  assert.match(find(nodes, 'run-log-output')[0].children.join(''), /#5 \[stdout\] fresh/);
});

test('#195 (5): CredentialRows avoids duplicate check + aborts stale checks; ProfileRow & NewProfile guard saving/create', async () => {
  const { React, render, find } = makeReact();
  const checkCalls = [];
  const createGate = Promise.withResolvers();
  const doneGate = Promise.withResolvers();
  const ProfilesTab = createProfilesTab(uiDeps(React, async (method, payload, opts) => {
    if (method === 'profile.check') {
      const gate = Promise.withResolvers();
      checkCalls.push({ payload, signal: opts?.signal, gate });
      return gate.promise;
    }
    if (method === 'profile.create') return createGate.promise;
    return { ok: true };
  }));
  const profile = { profile_id: 'p1', name: 'team', digest: 'd1', hosts: [], content: { backends: {} } };
  const renderProfiles = (busy = null, load = async () => {}) => render({
    type: ProfilesTab,
    props: { t: TEXT.en, data: { loaded: true, profiles: [profile], hosts: [], stale: {} }, hostName: id => id, run: (_k, fn) => fn(), busy, load },
  });

  // 1. Initial mount triggers 1 profile.check; saving a credential triggers only 1 refresh (via credVersion), aborting stale check.
  let nodes = renderProfiles();
  assert.equal(checkCalls.length, 1);
  checkCalls[0].gate.resolve({ credentials: [{ ref: 'AGENT_STUDIO_TOK', configured: false }] });
  await new Promise(r => setTimeout(r, 10));
  nodes = renderProfiles();
  find(nodes, 'credential-input')[0].props.onChange({ target: { value: 'secret-val' } });
  nodes = renderProfiles();
  await find(nodes, 'credential-save')[0].props.onClick();
  // Re-render to flush credVersion effect.
  nodes = renderProfiles();
  assert.equal(checkCalls.length, 2, 'credential save must issue exactly one follow-up profile.check, not two overlapping');

  // 2. ProfileRow disables textarea & cancel while saving.
  find(nodes, 'profile-edit')[0].props.onClick();
  nodes = renderProfiles('save:p1');
  assert.equal(find(nodes, 'profile-content')[0].props.disabled, true);
  assert.equal(find(nodes, 'profile-edit')[0].props.disabled, true);

  // 3. NewProfile without external setDraft does not crash before onClose while onDone() is pending.
  nodes = renderProfiles(null);
  find(nodes, 'new-profile-open')[0].props.onClick();
  nodes = renderProfiles(null);
  find(nodes, 'profile-name')[0].props.onChange('fresh-prof');
  nodes = renderProfiles(null, () => doneGate.promise);
  const pCreate = find(nodes, 'new-profile')[0].props.onSubmit({ preventDefault() {} });
  createGate.resolve({ profile_id: 'p2' });
  await new Promise(r => setTimeout(r, 10));
  // Render while onDone() is still pending — must NOT throw TypeError on null cur!
  nodes = renderProfiles('profile-create', () => doneGate.promise);
  assert.equal(find(nodes, 'new-profile-close')[0].props.disabled, true);
  doneGate.resolve();
  await pCreate;
});

test('#211: RegisterHost SSH awaits onDone before reset/close & fences mode switch; RunRow.sendInput guards actBusyRef same-frame', async () => {
  const { React, render, find } = makeReact();
  const regGate = Promise.withResolvers();
  const doneGate = Promise.withResolvers();
  let hostDraft = { adding: true, mode: 'ssh', form: { name: 'ssh-box', alias: 'ssh-box' } };
  const setHostDraft = updater => { hostDraft = typeof updater === 'function' ? updater(hostDraft) : updater; };
  const HostsTab = createHostsTab(uiDeps(React, async method => (method === 'host.register' ? regGate.promise : {})));
  const renderHosts = (busy = null) => render({
    type: HostsTab,
    props: {
      t: TEXT.en, busy, run: (_k, fn) => fn(), load: () => doneGate.promise, go: () => {},
      hostDraft, setHostDraft, openHere: () => {},
      data: { loaded: true, hosts: [], workspaces: [], profiles: [], checks: {} },
    },
  });

  // 1. Submit SSH form: form stays open and populated while onDone() is still pending.
  let nodes = renderHosts();
  const pReg = find(nodes, 'register-host')[0].props.onSubmit({ preventDefault() {} });
  regGate.resolve({ host_id: 'h-ssh' });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(hostDraft.adding, true, 'SSH form must not close before onDone() finishes');
  assert.equal(hostDraft.form.name, 'ssh-box', 'SSH form must not reset before onDone() finishes');
  doneGate.resolve();
  await pReg;
  assert.equal(hostDraft.adding, false, 'SSH form closes after onDone() resolves');

  // 2. Same-frame race: act('interrupt') sets actBusyRef.current before re-render -> sendInput() must NOT clear draft.delivery!
  const interruptGate = Promise.withResolvers();
  let inputCalls = 0;
  const RunsTab = createRunsTab(uiDeps(React, async (_m, payload) => {
    if (payload.command === 'interrupt') return interruptGate.promise;
    if (payload.command === 'input') {
      inputCalls += 1;
      if (inputCalls === 1) throw Object.assign(new Error('timeout'), { code: 'timeout' });
      return { accepted: true };
    }
    return {};
  }));
  const renderRuns = () => render({
    type: RunsTab,
    props: {
      t: TEXT.en, busy: null, run: (_k, fn) => fn(), load: async () => {}, hostName: id => id,
      data: { runs: [{ run_id: 'r1', session_id: 's1', state: 'running' }], workspaces: [], egress: {} },
    },
  });
  let rNodes = renderRuns();
  find(rNodes, 'run-input-text')[0].props.onChange('deploy');
  rNodes = renderRuns();
  await find(rNodes, 'run-input-send')[0].props.onClick();
  rNodes = renderRuns();
  assert.equal(find(rNodes, 'run-input-delivery').length, 1, 'unconfirmed delivery warning visible');
  // Click Interrupt then click Send in the SAME render frame (before actionBusy state updates).
  const pInt = find(rNodes, 'run-interrupt')[0].props.onClick();
  await find(rNodes, 'run-input-send')[0].props.onClick();
  rNodes = renderRuns();
  assert.equal(inputCalls, 1, 'same-frame sendInput while actBusyRef is held must not send');
  assert.equal(find(rNodes, 'run-input-delivery').length, 1, 'same-frame sendInput must preserve draft.delivery warning');
  interruptGate.resolve({ ok: true });
  await pInt;
});
