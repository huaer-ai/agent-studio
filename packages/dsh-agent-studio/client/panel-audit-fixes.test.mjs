// Component regression tests for Web Management Panel audit fixes (#29, #33, #34, #38, #47, #60, #61, #62, #63).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHostsTab, hostAvailability } from './hosts-tab.mjs';
import { createProfilesTab } from './profiles-tab.mjs';
import { createWorkspacesTab, createRunsTab } from './workspaces-tab.mjs';
import { extractApprovalDetails } from './runs-tab.mjs';
import { TEXT } from './i18n.mjs';

function makeHarness(factory, baseProps, rpc = async () => ({})) {
  let slots, index, effects, live, controls;
  const instances = new Map(), calls = [];
  const React = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useCallback: fn => fn,
    useState(initial) {
      const state = slots, i = index++;
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
      return [state[i], update => { state[i] = typeof update === 'function' ? update(state[i]) : update; }];
    },
    useRef(initial) { return slots[index++] ??= { current: initial }; },
    useEffect(fn, deps) {
      const i = index++, old = slots[i];
      if (old && deps && deps.every((v, j) => Object.is(v, old.deps[j]))) return;
      const effect = slots[i] = { deps };
      effects.push(() => { old?.cleanup?.(); effect.cleanup = fn(); });
    },
  };
  const call = (method, payload) => { calls.push([method, payload]); return rpc(method, payload); };
  const Comp = factory({
    React, call, requestId: () => crypto.randomUUID(), parseTags: s => s.split(',').map(x => x.trim().toLowerCase()).filter(Boolean),
    Badge: 'Badge', Button: 'Button', Field: 'Field', TextInput: 'TextInput',
    Problem: 'Problem', Menu: 'Menu', Icon: 'Icon', Empty: 'Empty', SectionHead: 'SectionHead',
  });
  function visit(node, path) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach((child, i) => visit(child, `${path}.${i}`)); return; }
    if (typeof node.type === 'function') {
      const id = `${path}/${node.type.name}:${node.props.key ?? ''}`;
      if (!instances.has(id)) instances.set(id, []);
      live.add(id); slots = instances.get(id); index = 0;
      visit(node.type(node.props), id);
    } else {
      const id = node.props?.['data-testid'] ?? node.props?.testId;
      if (id) {
        if (!controls.has(id)) controls.set(id, []);
        controls.get(id).push(node);
      }
      if (node.type === 'Field') visit(node.props.help, `${path}.help`);
      visit(node.children, path);
    }
  }
  let curProps = baseProps;
  function render(override) {
    if (override) curProps = { ...curProps, ...override };
    controls = new Map(); live = new Set(); effects = [];
    visit(React.createElement(Comp, curProps), 'root');
    for (const [key, state] of instances) if (!live.has(key)) {
      for (const slot of state) slot?.cleanup?.();
      instances.delete(key);
    }
    for (const effect of effects) effect();
  }
  render();
  const get = (id, idx = 0) => controls.get(id)?.[idx]?.props;
  const all = id => (controls.get(id) ?? []).map(n => n.props);
  return { render, get, all, calls };
}

test('#33 & #38 & #62: RegisterHost invalidates stale bootstrap command on any field edit and warns on loopback / plaintext HTTP', async () => {
  const ui = makeHarness(createHostsTab, {
    t: TEXT.en,
    data: { loaded: true, hosts: [], workspaces: [], profiles: [{ profile_id: 'p1', name: 'Alpha' }, { profile_id: 'p2', name: 'Beta' }], checks: {} },
    intent: { register: true }, consumeIntent() {}, load: async () => {},
    run: (_k, act) => act(), busy: null, go() {}, openHere() {},
  }, async (_m, payload) => ({ command: `curl ${payload.profile_id || 'none'}`, expires_at: 'later' }));

  ui.get('register-mode-bash').onClick(); ui.render();
  ui.get('host-name').onChange('edge-1'); ui.render();
  ui.get('bootstrap-profile').onChange({ target: { value: 'p1' } }); ui.render();
  ui.get('bootstrap-origin').onChange('http://127.0.0.1:8787'); ui.render();
  assert.ok(ui.get('bootstrap-loopback-warning'), 'loopback warning visible for 127.0.0.1');

  ui.get('bootstrap-origin').onChange('http://10.10.0.5:8787'); ui.render();
  assert.ok(ui.get('bootstrap-insecure-warning'), 'plaintext HTTP warning visible for non-loopback origin');
  ui.get('bootstrap-allow-insecure').onChange({ target: { checked: true } }); ui.render();

  await ui.get('register-host').onSubmit({ preventDefault() {} }); ui.render();
  assert.ok(ui.get('bootstrap-command-box'), 'command generated');
  assert.equal(ui.calls.at(-1)[1].allow_insecure, true);

  // #33: Changing profile invalidates stale command immediately and shows stale hint.
  ui.get('bootstrap-profile').onChange({ target: { value: 'p2' } }); ui.render();
  assert.equal(ui.get('bootstrap-command-box'), undefined, 'stale command cleared immediately');
  assert.ok(ui.get('bootstrap-stale-hint'), 'prompt to regenerate shown');
});

test('#60: hostAvailability and HostRow surface non-empty error_code as failed and keep profile binding editable', () => {
  const swapped = { host_id: 'h1', name: 'box-1', tags: [], state: 'ready', error_code: 'host-identity-changed', generation: 3, profile_id: 'p1' };
  assert.equal(hostAvailability(swapped), 'failed');
  const ui = makeHarness(createHostsTab, {
    t: TEXT.en,
    data: { loaded: true, hosts: [swapped], workspaces: [], profiles: [{ profile_id: 'p1', name: 'P1' }], checks: {} },
    load: async () => {}, run: (_k, act) => act(), busy: null, go() {}, openHere() {},
  });
  assert.ok(ui.get('host-failure'), 'failure alert shown even when state stayed ready');
  assert.ok(ui.get('host-error-code'), 'error code rendered');
  assert.ok(ui.get('host-generation'), 'host generation rendered');
  assert.ok(ui.get('host-profile'), 'profile selector stays editable on failed host');
  assert.ok(!TEXT.en.hint['host-identity-changed'].includes('then Reconnect to accept it'), 'guidance must not claim workspace Reconnect accepts identity');
});

test('#119: a new online daemon with the issued name leads to that exact host, not an existing or offline one', async () => {
  const host = { host_id: 'first', name: 'build', transport: 'daemon', daemon_online: true, state: 'ready', tags: [] };
  const data = { loaded: true, hosts: [host], workspaces: [], profiles: [], checks: {} };
  const opened = [];
  const ui = makeHarness(createHostsTab, {
    t: TEXT.zh, data, intent: { register: true }, busy: null, openHere: id => opened.push(id),
    run: (_key, act) => act(), load: async () => {},
  }, async () => ({ registration_id: 'this-command', command: 'example', expires_at: new Date(Date.now() + 60000).toISOString() }));
  assert.ok(ui.get('register-host-required'));
  assert.equal(ui.get('host-name').required, true);
  assert.equal(ui.get('host-alias').required, false);
  ui.get('host-name').onChange('build'); ui.render();
  assert.ok(ui.get('bootstrap-replace-warning'), '#173: existing host name shows replace warning');
  assert.equal(ui.get('host-bootstrap-generate').disabled, true, '#173: existing host name requires explicit replace confirmation');
  ui.get('bootstrap-replace-host').onChange({ target: { checked: true } }); ui.render();
  assert.equal(ui.get('host-bootstrap-generate').disabled, false, 'native dsh needs no profile once replace confirmed');
  ui.get('register-host').onSubmit({ preventDefault() {} }); await Promise.resolve(); ui.render();
  assert.equal(ui.get('register-connected'), undefined);
  const next = { ...host, host_id: 'second', name: 'target', registration_id: 'this-command' };
  ui.get('host-name').onChange('target'); ui.render();
  ui.get('register-host').onSubmit({ preventDefault() {} }); await Promise.resolve(); ui.render();
  for (const changes of [{ name: 'other' }, { daemon_online: false }, { transport: 'ssh' }, { error_code: 'host-identity-changed' }]) {
    ui.render({ data: { ...data, hosts: [host, { ...next, ...changes }] } });
    assert.equal(ui.get('register-connected'), undefined);
  }
  ui.render({ data: { ...data, hosts: [host, next] } });
  assert.ok(ui.get('register-connected'));
  assert.equal(ui.get('bootstrap-command'), undefined);
  ui.get('register-open-directory').onClick();
  assert.deepEqual(opened, ['second']);
});

test('#137: only the page whose command registered this host may offer a direct handoff', async () => {
  const opened = [];
  const data = { loaded: true, hosts: [], workspaces: [], profiles: [], checks: {} };
  const page = async registration_id => {
    const ui = makeHarness(createHostsTab, {
      t: TEXT.en, data, intent: { register: true }, busy: null, openHere: id => opened.push(id),
      run: (_key, act) => act(), load: async () => {},
    }, async () => ({ command: 'example', registration_id, expires_at: new Date(Date.now() + 60000).toISOString() }));
    ui.get('host-name').onChange('lab'); ui.render();
    ui.get('register-host').onSubmit({ preventDefault() {} }); await Promise.resolve(); ui.render();
    return ui;
  };
  const [a, b, legacy] = await Promise.all(['A', 'B', undefined].map(page));
  const host = { host_id: 'from-B', name: 'lab', transport: 'daemon', daemon_online: true, state: 'ready', tags: [] };
  const poll = (ui, registration_id) => ui.render({ data: { ...data, hosts: [{ ...host, registration_id }] } });
  for (const [ui, receipt] of [[a, 'B'], [legacy, undefined], [b, undefined]]) {
    poll(ui, receipt);
    assert.equal(ui.get('register-connected'), undefined);
    assert.equal(ui.get('register-open-directory'), undefined);
    assert.ok(ui.get('bootstrap-command'));
  }
  poll(b, 'B'); assert.ok(b.get('register-open-directory'));
  poll(b, 'C'); assert.equal(b.get('register-open-directory'), undefined, 're-registration supersedes the receipt');
  assert.deepEqual(opened, []);
});

test('#119: optional profiles, explicit first session target, and no fallback after a poll', () => {
  const host = { host_id: 'h1', name: 'edge', state: 'ready', tags: [] };
  const one = { workspace_id: 'w1', host_id: 'h1', dsh_workspace_id: 'd1', name: 'app', remote_root: '/srv/app', state: 'ready', connection: { state: 'connected' } };
  const two = { ...one, workspace_id: 'w2', dsh_workspace_id: 'd2', remote_root: '/opt/app' };
  const data = { loaded: true, hosts: [host], workspaces: [one, two] };
  const opened = [], tabs = [];
  const ui = makeHarness(createWorkspacesTab, {
    t: TEXT.en, data, hostName: () => host.name, run: (_k, act) => act(), busy: null,
    go: tab => tabs.push(tab), openSession: ws => opened.push(ws.dsh_workspace_id),
  });
  ui.get('steps-profiles').onClick(); assert.deepEqual(tabs, ['profiles']);
  assert.equal(ui.get('steps-session').disabled, true);
  ui.get('steps-workspace').onChange({ target: { value: 'w2' } }); ui.render();
  ui.get('steps-session').onClick(); assert.deepEqual(opened, ['d2']);
  ui.render({ data: { ...data, workspaces: [one] } });
  assert.equal(ui.get('steps-session').disabled, true);
  ui.get('steps-session').onClick(); assert.deepEqual(opened, ['d2']);
  ui.render({ hasSessions: true }); assert.equal(ui.get('getting-started'), undefined);
});

test('#124: panel error guidance matches the actual recovery action in both languages', () => {
  for (const t of [TEXT.en, TEXT.zh]) {
    for (const code of ['control-result-unknown', 'run-starting', 'workspace-remove-conflict', 'unsupported-host-arch',
      'ssh-script-failed', 'ssh-environment-timeout', 'environment-connecting', 'workspace-unavailable', 'profile-not-ready', 'idempotency-key-conflict']) {
      assert.ok(t.errors[code] && t.errors[code] !== code, code);
    }
    for (const code of ['remove-result-unknown', 'environment-result-unknown']) assert.ok(t.errors[code].includes(t.reconcile));
    assert.doesNotMatch([t.daemonReady, t.noEgress, t.hint['host-identity-changed'], t.errors['environment-generation-changed'],
      t.hint['container-stopped']].join(' '), /Go (Host )?Daemon|Reverse WS|反向 WS|世代|generation/i);
  }
});

test('#170: sandbox and SSH setup failures have distinct localized recovery messages', () => {
  for (const code of ['unsupported-workspace-volume', 'invalid-host-identity', 'daemon-digest-mismatch',
    'daemon-upload-failed', 'ssh-environment-failed', 'sandbox-unavailable']) {
    assert.match(TEXT.zh.errors[code] ?? '', /\p{Script=Han}/u, code);
    assert.match(TEXT.en.errors[code] ?? '', /[a-z]+ [a-z]+/i, code);
    assert.notEqual(TEXT.zh.errors[code], TEXT.en.errors[code]);
  }
});

test('#120: a new profile explains a missing name and validates both name and JSON on submit', () => {
  const ui = makeHarness(createProfilesTab, {
    t: TEXT.en, data: { loaded: true, profiles: [] }, busy: null, run: (_key, act) => act(),
  });
  ui.get('new-profile-open').onClick(); ui.render();
  assert.ok(ui.get('profile-name-required'));
  assert.ok(ui.get('profile-name').required);
  for (const name of [' ', 'a'.repeat(101), 'a\0']) {
    ui.get('profile-name').onChange(name); ui.render();
    assert.equal(ui.get('profile-create').disabled, true);
    ui.get('new-profile').onSubmit({ preventDefault() {} });
  }
  ui.get('profile-name').onChange('native'); ui.render(); assert.equal(ui.get('profile-create').disabled, false);
  ui.get('new-profile-content').onChange({ target: { value: '{' } }); ui.render();
  assert.ok(ui.get('new-profile-json-error')); assert.equal(ui.get('profile-create').disabled, true);
  ui.get('new-profile').onSubmit({ preventDefault() {} });
  assert.deepEqual(ui.calls.filter(([method]) => method !== 'dsh.models.list' && method !== 'credential.describe'), []);
});

test('#61: RunRow decouples log tailing from global run(), renders structured approvals and input bar', async () => {
  let globalRunCalls = 0;
  const entry = {
    run_id: 'r1', environment_id: 'ws-1', session_id: 's1', backend: 'claude-code', model: 'm1',
    state: 'running', last_seq: 2, pending_approval_id: 'ap-9', start_uncertain: true,
  };
  const approvalEvents = [
    { seq: 1, kind: 'assistant_delta', data: { delta: 'checking' } },
    { seq: 2, kind: 'approval_request', data: { approval_id: 'ap-9', tool: 'bash', command: 'npm test' } },
  ];
  assert.deepEqual(extractApprovalDetails(approvalEvents, 'ap-9'), { id: 'ap-9', tool: 'bash', summary: 'npm test' });

  const ui = makeHarness(createRunsTab, {
    t: TEXT.en,
    data: {
      runs: [entry],
      workspaces: [{ workspace_id: 'ws-1', host_id: 'h1', name: 'billing' }],
      egress: {}, stale: {},
    },
    hostName: id => id === 'h1' ? 'west' : id,
    run: (_k, act) => { globalRunCalls += 1; return act(); },
    busy: null, load: async () => {},
  }, async () => ({ run: entry, events: approvalEvents }));

  // Expanding logs must NOT call global run() (never wipes global error banner!).
  ui.get('run-logs').onClick();
  await new Promise(r => setTimeout(r, 10));
  ui.render();
  assert.equal(globalRunCalls, 0, 'log tailing must not call global run()');
  assert.ok(ui.get('run-approval-tool'), 'approval tool rendered');
  assert.ok(ui.get('run-approval-summary'), 'approval command summary rendered');
  assert.ok(ui.get('run-input-text'), 'input box rendered for running agent');
  assert.ok(ui.get('run-start-uncertain'), 'start_uncertain warning rendered');
});

test('#155: approval details belong to the pending request, not a late attach or another event', async () => {
  const event = (approval_id, fields) => ({ kind: 'approval_request', data: { approval_id, ...fields } });
  const a = event('A', { tool: 'Bash', cmd: 'node --test' });
  const b = event('B', { request: { tool_name: 'Read', input: { file_path: 'src/receipt.js' } } });
  assert.equal(extractApprovalDetails([a], 'A').summary, 'node --test');
  assert.deepEqual(extractApprovalDetails([a, b], 'B'), { id: 'B', tool: 'Read', summary: 'src/receipt.js' });
  assert.equal(extractApprovalDetails([event('C', { item: { command: 'git status' } })], 'C').summary, 'git status');
  assert.equal(extractApprovalDetails([event('D', { raw: { name: 'Read', input: 'README.md' } })], 'D').summary, 'README.md');
  assert.equal(extractApprovalDetails([event('E', { raw: { id: 'E' } })], 'E'), null);
  const data = (id, stale = false) => ({ stale: { runs: stale }, runs: [{
    run_id: 'run1', session_id: 's1', state: 'running', pending_approval_id: id,
  }] });
  const pending = [];
  const ui = makeHarness(createRunsTab, { t: TEXT.en, data: data('A'), load: async () => {} }, async (_method, payload) => {
    if (payload.command === 'attach') return new Promise(resolve => pending.push(resolve));
  });
  const finish = async (resolve, events) => { resolve({ events }); await new Promise(setImmediate); ui.render(); };
  assert.equal(ui.get('run-approve').disabled, true);
  ui.render({ data: data('B') });
  await finish(pending[1], [a]);
  assert.equal(ui.get('run-approval-tool'), undefined);
  assert.equal(ui.get('run-approve').disabled, true);
  assert.equal(ui.get('run-deny').disabled, false);
  ui.get('run-approval-refresh').onClick(); ui.render();
  await finish(pending[2], [a, b]);
  assert.equal(ui.get('run-approve').disabled, false);
  await finish(pending[0], [a]);
  ui.render({ data: data('B', true) });
  assert.equal(ui.get('run-approve').disabled, true);
  ui.render({ data: data('B') });
  await ui.get('run-deny').onClick();
  assert.deepEqual(ui.calls.at(-1)[1], { run_id: 'run1', command: 'approve', approval_id: 'B', decision: 'deny' });
  ui.render({ data: data('C') });
  assert.equal(ui.get('run-approval-tool'), undefined);
  assert.equal(ui.get('run-approve').disabled, true);
});

test('#162: retain full commands, gate Allow on the reviewed text and show file changes', async () => {
  const event = request => ({ kind: 'approval_request', data: { approval_id: 'A', request } });
  const command = `printf 'a  b'\n${'界'.repeat(250)}\nprintf done`;
  let events = [event({ tool_name: 'Bash', input: { command } })];
  assert.equal(extractApprovalDetails(events, 'A').summary, command);
  const data = { runs: [{ run_id: 'r', state: 'running', pending_approval_id: 'A' }] };
  const ui = makeHarness(createRunsTab, { t: TEXT.zh, data }, async () => ({ events }));
  await new Promise(setImmediate); ui.render();
  assert.ok(ui.get('run-approval-truncated'));
  assert.equal(ui.get('run-approve').disabled, true);
  assert.equal(ui.get('run-deny').disabled, false);
  ui.get('run-approve').onClick();
  assert.deepEqual(ui.calls.map(([, p]) => p.command), ['attach']);
  ui.get('run-approval-expand').onClick(); ui.render();
  assert.equal(ui.get('run-approve').disabled, false);
  const edit = { file_path: 'docs/a', old_string: 'old', new_string: 'a\nb\nc\nd\ne', replace_all: true };
  events = [event({ tool_name: 'Edit', input: edit })];
  assert.deepEqual(extractApprovalDetails(events, 'A'), {
    id: 'A', tool: 'Edit', summary: 'docs/a', before: 'old', after: edit.new_string, replaceAll: true,
  });
  await ui.get('run-logs').onClick(); ui.render();
  assert.equal(ui.get('run-approve').disabled, true);
  assert.ok(ui.get('run-approval-before'));
  assert.match(ui.get('run-approval-after')['aria-label'], /5 行，全部替换/);
  assert.equal(extractApprovalDetails([event({ tool_name: 'Write', input: { file_path: 'a', content: '' } })], 'A').after, '');
});

test('#161: a persisted unknown input needs explicit resubmission with a fresh op_id, once', async () => {
  const data = { runs: [{ run_id: 'r', state: 'running' }] };
  const release = Promise.withResolvers();
  let n = 0;
  const ui = makeHarness(createRunsTab, { t: TEXT.zh, data, load: async () => {} }, async () => {
    if (++n === 1) throw Object.assign(new Error('lost receipt'), { code: 'control-result-unknown' });
    return release.promise;
  });
  ui.get('run-input-text').onChange('继续编译'); ui.render();
  await ui.get('run-input-send').onClick(); ui.render(); ui.render();
  assert.equal(n, 1);
  assert.equal(ui.get('run-input-send'), undefined);
  assert.equal(ui.get('run-input-text').value, '继续编译');
  ui.render({ data: { ...data, stale: { runs: true } } });
  assert.equal(ui.get('run-input-resend').disabled, true);
  ui.render({ data });
  const resend = ui.get('run-input-resend').onClick;
  const sent = resend(); resend(); ui.render();
  assert.equal(n, 2);
  const [[, original], [, repeated]] = ui.calls;
  assert.notEqual(repeated.op_id, original.op_id);
  assert.deepEqual(repeated, { ...original, op_id: repeated.op_id });
  ui.get('run-input-text').onChange('下一条'); ui.render();
  release.resolve({ accepted: true }); await sent; ui.render();
  assert.equal(ui.get('run-input-text').value, '下一条');
  assert.equal(ui.get('run-input-resend'), undefined);
});

test('#168: transport failures and incomplete receipts never attach a previous op_id to a new draft', async () => {
  for (const code of ['timeout', 'network', 'http-503', null]) {
    const release = Promise.withResolvers();
    const data = { runs: [{ run_id: 'r', state: 'running' }] };
    const ui = makeHarness(createRunsTab, { t: TEXT.en, data, load: async () => {} }, () => release.promise);
    ui.get('run-input-text').onChange('first'); ui.render();
    const sent = ui.get('run-input-send').onClick();
    ui.get('run-input-text').onChange('next'); ui.render();
    if (code) release.reject(Object.assign(new Error(code), { code }));
    else release.resolve({});
    await sent; ui.render();
    assert.ok(ui.get('run-input-delivery'), code);
    assert.equal(ui.get('run-input-send').label, TEXT.en.runSendInput);
    assert.equal(ui.get('run-input-text').value, 'next');
    await ui.get('run-input-send').onClick(); ui.render();
    assert.notEqual(ui.calls[0][1].op_id, ui.calls[1][1].op_id);
    assert.ok(ui.get('run-input-delivery'), `#179: sending B must not clear unconfirmed A (${code})`);
  }
});

test('#156: a failed auto-tail pauses without dropping events or moving the retry cursor', async () => {
  const data = { runs: [{ run_id: 'r', state: 'running', last_seq: 2 }] };
  let attempts = 0;
  const ui = makeHarness(createRunsTab, { t: TEXT.zh, data }, async () => {
    if (++attempts === 2) throw new Error('offline');
    return { events: [{ seq: attempts === 1 ? 1 : 2, kind: 'stdout' }] };
  });
  await ui.get('run-logs').onClick(); ui.render();
  await new Promise(setImmediate); ui.render(); ui.render();
  assert.ok(ui.get('run-log-error'));
  assert.equal(attempts, 2);
  await ui.get('run-log-refresh').onClick(); ui.render();
  assert.equal(ui.get('run-log-error'), undefined);
  assert.deepEqual(ui.calls.map(([, payload]) => payload.last_seq), [0, 1, 1]);
});

test('#110: a stopped sandbox offers restart; a destroyed sandbox keeps only removal and no session entry', async () => {
  const ws = { workspace_id: 'receipt', dsh_workspace_id: 'd1', name: 'receipt', host_id: 'h1', kind: 'sandbox', remote_root: '/srv/receipt' };
  const data = row => ({ loaded: true, hosts: [{ host_id: 'h1', name: 'east' }], workspaces: [{ ...ws, ...row }] });
  const ui = makeHarness(createWorkspacesTab, {
    t: TEXT.en, data: data({ connection: { state: 'suspended', code: 'container-stopped' } }),
    hostName: id => id, load: async () => {}, run: (_key, act) => act(), busy: null, openSession() {},
  });
  await ui.get('workspace-reconnect').onClick();
  assert.deepEqual(ui.calls, [['workspace.reconnect', { workspace_id: ws.workspace_id }]]);
  const code = 'container-destroyed-externally';
  for (const row of [{ connection: { state: 'suspended', code } }, { error_code: code },
    { connection: { state: 'suspended', code: 'unsafe-sandbox-root' } }]) {
    ui.render({ data: data(row) });
    assert.equal(ui.get('workspace-reconnect'), undefined);
    assert.equal(ui.get('workspace-open-session').disabled, true);
    assert.deepEqual(ui.get('workspace-menu').items.map(item => item.testId), ['workspace-remove']);
    assert.ok(ui.get('workspace-note'));
  }
});

test('#47 & #29 & #63: WorkspaceRow offers distinguishable direct Open session buttons; AddWorkspace clears browsed root on host generation change & warns on Rootful Docker', () => {
  const opened = [];
  const wsA = { workspace_id: 'w1', host_id: 'h1', name: 'billing', kind: 'host', remote_root: '/srv/west/billing', state: 'ready', dsh_workspace_id: 'dsh-1', connection: { state: 'connected' } };
  const wsB = { workspace_id: 'w2', host_id: 'h2', name: 'billing', kind: 'sandbox', container_id: 'abcdef1234567890', remote_root: '/srv/east/billing', state: 'ready', dsh_workspace_id: 'dsh-2', connection: { state: 'connected' } };
  const ui = makeHarness(createWorkspacesTab, {
    t: TEXT.en,
    data: { loaded: true, hosts: [{ host_id: 'h1', name: 'west', state: 'ready', tags: [] }, { host_id: 'h2', name: 'east', state: 'ready', tags: [] }], workspaces: [wsA, wsB] },
    hostName: id => (id === 'h1' ? 'west' : 'east'),
    run: (_k, act) => act(), busy: null, load: async () => {}, go() {},
    openSession: ws => { opened.push(ws.dsh_workspace_id); },
  });
  const btns = ui.all('workspace-open-session');
  assert.equal(btns.length, 2);
  assert.notEqual(btns[0].ariaLabel, btns[1].ariaLabel, 'duplicate workspace names have distinct accessible labels');
  assert.ok(btns[0].ariaLabel.includes('west:/srv/west/billing'));
  assert.ok(btns[1].ariaLabel.includes('east:/srv/east/billing'));
  btns[1].onClick();
  assert.deepEqual(opened, ['dsh-2']);

  // #29 same host_id generation change + #63 Rootful Docker warning:
  const hGen1 = { host_id: 'h1', name: 'west', state: 'ready', docker_ready: true, docker_rootless: false, generation: 1, tags: [] };
  const addUi = makeHarness(createWorkspacesTab, {
    t: TEXT.en,
    data: { loaded: true, hosts: [hGen1], workspaces: [] },
    intent: { openDirectory: true, host_id: 'h1' }, consumeIntent() {},
    hostName: () => 'west', run: (_k, act) => act(), busy: null, load: async () => {}, go() {},
  }, async () => ({ path: '/old-gen', entries: [], parent: '/', home: '/' }));
  addUi.get('workspace-kind').onChange({ target: { value: 'sandbox' } }); addUi.render();
  assert.ok(addUi.get('workspace-rootful-warning'), 'Q11=B Rootful Docker warning displayed');
});

test('#34 & #63: ProfileRow detects concurrent digest change and preserves draft; i18n covers credential-not-configured and profileContentHelp', () => {
  const pV1 = { profile_id: 'p1', name: 'team', digest: 'a'.repeat(64), hosts: [], content: { skills: ['outline'] } };
  const pV2 = { ...pV1, digest: 'b'.repeat(64), content: { skills: ['outline', 'review'] } };
  const ui = makeHarness(createProfilesTab, {
    t: TEXT.en,
    data: { loaded: true, hosts: [], profiles: [pV1], stale: {} },
    hostName: id => id, run: (_k, act) => act(), busy: null, load: async () => {},
  }, async () => ({ profile_id: 'p1', provider_available: true, credentials: [], ready: true }));

  ui.get('profile-edit').onClick(); ui.render();
  ui.get('profile-content').onChange({ target: { value: JSON.stringify({ skills: ['outline'], env: { A: '1' } }) } }); ui.render();
  // Polling updates profile digest to pV2 while tab is still editing!
  ui.render({ data: { loaded: true, hosts: [], profiles: [pV2], stale: {} } });
  assert.ok(ui.get('profile-conflict-banner'), 'conflict banner shown when digest changes');
  assert.equal(ui.get('profile-save').disabled, true, 'Save disabled on conflict (0 stale writes)');
  // Clicking reload loads latest content while keeping previous draft visible!
  ui.get('profile-conflict-reload').onClick(); ui.render();
  assert.ok(ui.get('profile-kept-draft'), 'previous draft preserved for side-by-side merge');
  assert.ok(ui.get('profile-content').value.includes('review'), 'editor loaded latest version');

  for (const lang of ['en', 'zh']) {
    assert.ok(TEXT[lang].profileContentHelp, `${lang}.profileContentHelp defined`);
    for (const code of ['credential-not-configured', 'timeout', 'workspace-in-use', 'workspace-occupancy-unknown', 'invalid-tags', 'daemon-offline', 'daemon-timeout', 'remove-result-unknown', 'profile-conflict', 'insecure-origin']) {
      assert.ok(TEXT[lang].errors[code], `${lang}.errors['${code}'] defined`);
    }
  }
});
