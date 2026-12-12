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
function mount(hosts, preset, rpc = async () => {}) {
  let slots, index, effects, live, controls;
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
    visit(React.createElement(Tab, { t: TEXT.en, data: { loaded: true, hosts, workspaces: [] },
      intent: { openDirectory: true, host_id: preset }, consumeIntent() {}, load: async () => {}, run: (_key, act) => act(),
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
  return { get, change, fill, render, calls, submit: () => get('add-workspace').onSubmit({ preventDefault() {} }) };
}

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
  const ssh = { ...C, transport: 'ssh', daemon_online: false };
  const ui = mount([online, ssh]);
  ui.fill(); ui.change('workspace-kind', 'sandbox'); ui.render([offline, ssh]);
  assert.equal(ui.get('workspace-host').value, 'A'); assert.ok(ui.get('workspace-host-warning'));
  assert.equal(ui.get('workspace-open').disabled, true); assert.equal(ui.get('workspace-browse').disabled, true);
  ui.submit(); assert.deepEqual(ui.calls, []);
  ui.change('workspace-host', 'C');
  assert.equal(ui.get('workspace-open').disabled, false); assert.equal(ui.get('workspace-browse').disabled, false);
  ui.submit(); assert.deepEqual(ui.calls, [['workspace.create', { host_id: 'C', root: '/project', name: 'my-project', kind: 'sandbox' }]]);
  assert.equal(mount([offline, ssh]).get('workspace-host').value, 'C');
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
