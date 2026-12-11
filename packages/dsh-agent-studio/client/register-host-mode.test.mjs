import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostsTab } from './hosts-tab.mjs';
import { TEXT } from './i18n.mjs';

// Drive the registration form's own handlers without a browser, SDK or live host.
function openRegistration() {
  const state = [], controls = new Map(), calls = [];
  let index, pending;
  const React = {
    useEffect() {},
    useState(initial) {
      const i = index++;
      if (!(i in state)) state[i] = initial;
      return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next; }];
    },
    createElement(type, props, ...children) {
      return typeof type === 'function' ? type(props) : { props, children };
    },
  };
  const tab = createHostsTab({ React, parseTags: () => [], call: async (method, payload) => {
    calls.push([method, payload]);
    return { command: 'example', expires_at: 0 };
  } });
  function visit(node) {
    if (typeof node === 'string') return node;
    if (!node) return '';
    const id = node.props?.testId ?? node.props?.['data-testid'];
    if (id) controls.set(id, node.props);
    return node.children.flat().map(visit).join(' ');
  }
  function render() {
    index = 0; controls.clear();
    return visit(tab({ t: TEXT.en, data: { loaded: true, hosts: [] }, intent: { register: true },
      run: (_, action) => { pending = action(); }, load: async () => {} }));
  }
  const get = id => controls.get(id);
  const submit = async () => { get('register-host').onSubmit({ preventDefault() {} }); await pending; };
  return { render, get, submit, calls, controls };
}

test('new registration presents Bash first as recommended and generates a command without an SSH alias', async () => {
  const { render, get, submit, calls, controls } = openRegistration();
  const hint = render();
  assert.deepEqual([...controls.keys()].filter(id => id.startsWith('register-mode-')), ['register-mode-bash', 'register-mode-ssh']);
  assert.match(get('register-mode-bash').label, /recommended/i);
  assert.ok(hint.includes(TEXT.en.step1Hint));
  get('register-mode-bash').onClick(); render();
  assert.equal(get('register-mode-bash').pressed, true);
  get('host-name').onChange('builder'); render();
  assert.equal(get('host-bootstrap-generate').disabled, false);
  await submit();
  assert.deepEqual(calls.map(([method]) => method), ['host.bootstrap_token']);
  assert.equal(calls[0][1].name, 'builder');
  assert.ok(!('alias' in calls[0][1]));
});

test('the existing SSH registration needs no mode switch and still requires an alias', async () => {
  const { render, get, submit, calls } = openRegistration();
  render();
  assert.equal(get('register-mode-ssh').pressed, true);
  get('host-name').onChange('builder'); render();
  assert.equal(get('host-register').disabled, true);
  get('host-alias').onChange('my-server'); render();
  assert.equal(get('host-register').disabled, false);
  await submit();
  assert.deepEqual(calls, [['host.register', { name: 'builder', alias: 'my-server', tags: [] }]]);
});
