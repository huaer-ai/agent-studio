import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspacesTab } from './workspaces-tab.mjs';
import { TEXT } from './i18n.mjs';

const host = (host_id, docker_ready, state = 'ready') => ({ host_id, name: host_id, docker_ready, state, tags: ['linux'] });
const A = host('A', true), B = host('B', false), C = host('C', true);
const listing = path => ({ path, entries: [], parent: '/', home: '/' });
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// Render the panel's own component functions with persistent hook slots, keyed
// child lifetimes and the RPC port injected. No DOM, daemon or SDK required.
function mount(hosts, preset, rpc = async () => {}, { profiles = [], draft = null, workspaces = [], load = async () => {} } = {}) {
  const setWorkspaceDraft = next => { draft = typeof next === 'function' ? next(draft) : next; };
  let slots, index, effects, live, controls, pending;
  const instances = new Map(), calls = [];
  const React = {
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
      if (old && deps.every((v, j) => Object.is(v, old.deps[j]))) return;
      const effect = slots[i] = { deps };
      effects.push(() => { old?.cleanup?.(); effect.cleanup = fn(); });
    },
  };
  const Tab = createWorkspacesTab({ React, Button: 'Button', TextInput: 'Input', Field: 'Field',
    call(method, payload) { calls.push([method, payload]); return rpc(method, payload); },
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
      const id = node.props['data-testid'] ?? node.props.testId;
      if (id) controls.set(id, node);
      visit(node.children, path);
    }
  }
  function render(next = hosts) {
    hosts = next; controls = new Map(); live = new Set(); effects = [];
    visit(React.createElement(Tab, { t: TEXT.en, data: { loaded: true, hosts, workspaces, profiles }, hostName: id => id,
      workspaceDraft: draft, setWorkspaceDraft,
      intent: { openDirectory: true, host_id: preset }, consumeIntent() {}, load, run: (_key, act) => { pending = act(); },
    }), 'tab');
    for (const [key, state] of instances) if (!live.has(key)) {
      for (const slot of state) slot?.cleanup?.();
      instances.delete(key);
    }
    for (const effect of effects) effect();
  }
  render();
  const get = id => controls.get(id)?.props;
  function change(id, value) {
    assert.ok(get(id), `missing ${id}`);
    get(id).onChange(id === 'workspace-host' || id === 'workspace-kind' ? { target: { value } } : value);
    render();
  }
  function fill() { change('workspace-root', '/project'); change('workspace-name', 'my-project'); }
  function submit() {
    pending = undefined;
    get('add-workspace').onSubmit({ preventDefault() {} });
    return pending;
  }
  return { get, change, fill, render, calls, draft: () => draft, submit };
}

test('#138: preserve edits made during the post-create refresh, then close an unchanged submission', async () => {
  const refreshing = deferred(), release = deferred();
  const ui = mount([A], 'A', async () => ({ workspace_id: 'w1' }), {
    load: () => { refreshing.resolve(); return release.promise; },
  });
  ui.fill();
  const first = ui.submit();
  await refreshing.promise;
  ui.change('workspace-root', '/next');
  release.resolve();
  await first; ui.render();
  assert.equal(ui.get('workspace-root')?.value, '/next');
  assert.equal(ui.draft().root, '/next');
  await ui.submit(); ui.render();
  assert.equal(ui.calls[1][1].root, '/next');
  assert.equal(ui.draft(), null);
  assert.equal(ui.get('add-workspace'), undefined);
});

test('#120: typed and browsed names follow the directory until the user edits the name', async () => {
  const ui = mount([A], 'A', async () => listing('/src/work/'));
  assert.equal(ui.get('workspace-root').required, true);
  assert.equal(ui.get('workspace-name').required, true);
  assert.ok(ui.get('workspace-required'));
  for (const [path, name] of [['/', 'root'], ['/srv/', 'srv'], ['/srv//app//', 'app']]) {
    ui.change('workspace-root', path);
    assert.equal(ui.get('workspace-name').value, name);
    assert.equal(ui.get('workspace-open').disabled, false);
  }
  ui.change('workspace-name', 'manual'); ui.change('workspace-root', '/src/other');
  assert.equal(ui.get('workspace-name').value, 'manual');
  await ui.get('workspace-browse').onClick(); ui.render(); ui.get('picker-use').onClick(); ui.render();
  assert.equal(ui.get('workspace-name').value, 'manual');
  ui.change('workspace-name', ''); ui.change('workspace-root', '/srv/app');
  assert.equal(ui.get('workspace-open').title, TEXT.en.missingField(TEXT.en.workspaceName));
  ui.submit(); assert.equal(ui.calls.length, 1);
  ui.change('workspace-name', 'x'.repeat(101)); ui.submit();
  assert.equal(ui.get('workspace-open').title, TEXT.en.errors['invalid-workspace-name']);
  assert.equal(ui.calls.length, 1);
});

test('#120: reject ambiguous roots, also on Enter, and send the canonical host directory', () => {
  const ui = mount([A]);
  for (const path of ['~/project', 'repo', '/srv/../app', '/srv/./app', '/srv/a\0b', '/srv/app /']) {
    ui.change('workspace-root', path); ui.submit();
    assert.equal(ui.get('workspace-open').disabled, true);
    assert.match(ui.get('workspace-open').title, /absolute path|characters/);
  }
  ui.change('workspace-root', '/srv//app///'); ui.submit();
  assert.deepEqual(ui.calls, [['workspace.create', { host_id: 'A', root: '/srv/app', name: 'app', kind: 'host' }]]);
});

test('#120: a legacy trailing slash blocks a duplicate only on the same host', () => {
  const workspaces = [{ host_id: 'A', workspace_id: 'w1', remote_root: '/srv/app/', name: 'old', kind: 'sandbox' }];
  const ui = mount([A, B], 'A', undefined, { workspaces });
  ui.change('workspace-root', '/srv//app'); ui.submit();
  assert.equal(ui.get('workspace-open').title, TEXT.en.errors['workspace-already-exists']);
  assert.deepEqual(ui.calls, []);
  ui.change('workspace-host', 'B'); ui.submit();
  assert.deepEqual(ui.calls, [['workspace.create', { host_id: 'B', root: '/srv/app', name: 'app', kind: 'host' }]]);
});

test('switching to a host without Docker keeps sandbox intent; only explicit host mode opens a bare directory', () => {
  const ui = mount([A, B]);
  ui.fill(); ui.change('workspace-kind', 'sandbox'); ui.change('workspace-image', 'my-image');
  ui.change('workspace-host', 'B');
  assert.equal(ui.get('workspace-host').value, 'B');
  assert.equal(ui.get('workspace-kind')?.value, 'sandbox');
  assert.ok(ui.get('workspace-kind-warning'));
  assert.equal(ui.get('workspace-open').disabled, true);
  ui.submit(); assert.deepEqual(ui.calls, []);
  ui.change('workspace-kind', 'host');
  assert.equal(ui.get('workspace-open').disabled, false);
  ui.submit();
  assert.deepEqual(ui.calls, [['workspace.create', { host_id: 'B', root: '/project', name: 'my-project', kind: 'host' }]]);
});

test('polling cannot replace the initial host or a preset; a recovered sandbox uses the original target and image', () => {
  for (const preset of [undefined, 'A']) {
    const ui = mount(preset ? [C, A] : [A, C], preset);
    ui.fill(); ui.change('workspace-kind', 'sandbox'); ui.change('workspace-image', 'my-image');
    ui.render([C, A]); // even before a user touches the host selector, its visible default is pinned
    assert.equal(ui.get('workspace-host').value, 'A');
    for (const hosts of [[C, host('A', true, 'failed')], [C], []]) {
      ui.render(hosts);
      assert.equal(ui.get('workspace-host')?.value, 'A');
      assert.ok(ui.get('workspace-host-warning'));
      assert.equal(ui.get('workspace-open').disabled, true);
      assert.equal(ui.get('workspace-browse').disabled, true);
      ui.submit(); assert.deepEqual(ui.calls, []);
    }
    ui.render([C, host('A', false)]);
    assert.ok(ui.get('workspace-kind-warning'));
    ui.submit(); assert.deepEqual(ui.calls, []);
    ui.render([C, A]);
    assert.equal(ui.get('workspace-open').disabled, false);
    ui.submit();
    assert.deepEqual(ui.calls, [['workspace.create', { host_id: 'A', root: '/project', name: 'my-project', kind: 'sandbox', image: 'my-image' }]]);
  }
});

test('an offline reverse daemon is unavailable despite ready state; SSH does not require daemon_online', () => {
  const online = { ...A, transport: 'daemon', daemon_online: true }, offline = { ...online, daemon_online: false };
  const ssh = { ...C, transport: 'ssh', daemon_online: false, profile_id: 'build' };
  const profiles = [{ profile_id: 'build', content: { sandbox_spec: { image: 'studio:build' } } }];
  const ui = mount([online, ssh], undefined, undefined, { profiles });
  ui.fill(); ui.change('workspace-kind', 'sandbox'); ui.render([offline, ssh]);
  assert.equal(ui.get('workspace-host').value, 'A'); assert.ok(ui.get('workspace-host-warning'));
  assert.equal(ui.get('workspace-open').disabled, true); assert.equal(ui.get('workspace-browse').disabled, true);
  ui.submit(); assert.deepEqual(ui.calls, []);
  ui.change('workspace-host', 'C');
  assert.equal(ui.get('workspace-open').disabled, false); assert.equal(ui.get('workspace-browse').disabled, false);
  ui.submit(); assert.deepEqual(ui.calls, [['workspace.create', { host_id: 'C', root: '/project', name: 'my-project', kind: 'sandbox' }]]);
  assert.equal(mount([offline, ssh]).get('workspace-host').value, 'C');
});

test('#90: require an explicit image unless the selected host profile supplies it; re-evaluate on polls', () => {
  const profile = { profile_id: 'build', content: { sandbox_spec: { image: 'studio:build' } } };
  const ui = mount([A, { ...C, profile_id: 'build' }], undefined, undefined, { profiles: [profile] });
  ui.fill(); ui.change('workspace-kind', 'sandbox'); ui.change('workspace-image', '   ');
  assert.equal(ui.get('workspace-image').required, true);
  assert.equal(ui.get('workspace-open').disabled, true);
  ui.submit(); assert.deepEqual(ui.calls, []);
  ui.change('workspace-host', 'C');
  assert.equal(ui.get('workspace-image').placeholder, 'studio:build');
  assert.equal(ui.get('workspace-image').required, false);
  assert.equal(ui.get('workspace-open').disabled, false);
  profile.content.sandbox_spec.image = ' '; ui.render();
  assert.equal(ui.get('workspace-open').disabled, true);
  ui.change('workspace-image', 'studio:override'); ui.submit();
  assert.deepEqual(ui.calls, [['workspace.create', { host_id: 'C', kind: 'sandbox', image: 'studio:override', root: '/project', name: 'my-project' }]]);
});

test('#90: restore the sandbox draft, not picker results or a browsed root from another host generation', async () => {
  const edge = { ...A, generation: 1 };
  let path = '/src/one';
  const ui = mount([edge, C], 'A', async () => listing(path));
  const pick = async next => {
    path = next; await ui.get('workspace-browse').onClick(); ui.render();
    ui.get('picker-use').onClick(); ui.render();
  };
  ui.change('workspace-kind', 'sandbox'); ui.change('workspace-image', 'studio:test');
  await pick('/src/one'); await pick('/src/two');
  assert.equal(ui.get('workspace-name').value, 'two');
  ui.change('workspace-name', 'docs'); await pick('/src/three');
  await ui.get('workspace-browse').onClick(); ui.render();
  const draft = ui.draft();
  const restored = mount([C, edge], undefined, undefined, { draft });
  assert.equal(restored.get('workspace-host').value, 'A');
  assert.equal(restored.get('workspace-kind').value, 'sandbox');
  assert.equal(restored.get('workspace-image').value, 'studio:test');
  assert.equal(restored.get('workspace-name').value, 'docs');
  assert.equal(restored.get('workspace-root').value, '/src/three');
  assert.equal(restored.get('directory-picker'), undefined);
  for (const [hosts, preset] of [[[{ ...edge, generation: 2 }], undefined], [[edge, C], 'C']]) {
    const switched = mount(hosts, preset, undefined, { draft });
    assert.equal(switched.get('workspace-root').value, '');
    assert.equal(switched.get('workspace-open').disabled, true);
    assert.equal(switched.get('workspace-kind').value, 'sandbox');
  }
  restored.get('add-workspace-close').onClick(); assert.equal(restored.draft(), null);
});

test('browse results belong to the host, picker lifetime and latest request, including late errors', async () => {
  const requests = [];
  const ui = mount([A, B], 'A', () => { const d = deferred(); requests.push(d); return d.promise; });
  const browse = () => ui.get('workspace-browse').onClick();
  const oldHost = browse();
  ui.change('workspace-host', 'B'); ui.change('workspace-host', 'A');
  const oldPath = browse(), current = browse();
  requests[2].resolve(listing('/current')); await current; ui.render();
  requests[0].resolve(listing('/wrong-host-lifetime')); await oldHost;
  requests[1].reject(new Error('wrong-path-error')); await oldPath; ui.render();
  assert.equal(ui.get('picker-error'), undefined);
  ui.get('picker-use').onClick(); ui.render();
  assert.equal(ui.get('workspace-root').value, '/current');
  for (const close of [() => ui.get('picker-close').onClick(), () => ui.render([B]), () => ui.change('workspace-host', 'B')]) {
    const pending = browse(); ui.render(); close();
    requests.at(-1).resolve(listing('/stale')); await pending; ui.render([A, B]);
    assert.equal(ui.get('directory-picker'), undefined);
  }
  assert.equal(ui.get('workspace-root').value, '', 'a directory picked from A is not reused on B');
});

test('initial hosts can arrive late and an eligible-host change discards pending ranking', async () => {
  const d = deferred(), ui = mount([], undefined, () => d.promise);
  ui.render([A, C]); ui.render(); // allow the default to initialize from the first nonempty poll
  assert.equal(ui.get('workspace-host').value, 'A');
  ui.change('workspace-kind', 'sandbox');
  const pending = ui.get('pick-tag').onClick();
  ui.render([host('C', false), A]);
  d.resolve({ chosen: 'C', candidates: [], excluded: [] }); await pending; ui.render();
  assert.equal(ui.get('workspace-host').value, 'A'); assert.equal(ui.get('pick-result'), undefined);
});

test('tag ranking respects sandbox intent and cannot overwrite a later manual host selection', async () => {
  const d = deferred(), ui = mount([A, B, C], 'A', () => d.promise);
  ui.change('workspace-kind', 'sandbox'); ui.change('workspace-host', 'B');
  const pending = ui.get('pick-tag').onClick();
  assert.deepEqual(ui.calls, [['host.select', { tags: ['linux'], require_docker: true }]]);
  ui.change('workspace-host', 'C');
  d.resolve({ chosen: 'A', candidates: [], excluded: [] }); await pending; ui.render();
  assert.equal(ui.get('workspace-host').value, 'C');
  assert.equal(ui.get('workspace-kind').value, 'sandbox');
});
