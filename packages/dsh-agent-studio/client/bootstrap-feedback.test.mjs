import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostsTab } from './hosts-tab.mjs';
import { TEXT } from './i18n.mjs';

// Exercise RegisterHost's hooks, controls, submit and clipboard handlers. Nothing
// else re-renders the form while the fake clock advances across the deadline.
function registration() {
  const slots = [], calls = [], controls = new Map();
  let cursor, pending, dirty;
  const React = {
    createElement(type, props, ...children) {
      if (typeof type === 'function') return type(props);
      const id = props?.testId ?? props?.['data-testid'];
      if (id) controls.set(id, props);
      return children.flat().join(' ');
    },
    useRef(initial) { return slots[cursor++] ??= { current: initial }; },
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = initial;
      return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; dirty = true; }];
    },
    useEffect(fn, deps) {
      const i = cursor++, old = slots[i];
      if (old && deps.every((dep, j) => Object.is(dep, old.deps[j]))) return;
      old?.cleanup?.();
      slots[i] = { deps, cleanup: fn() };
    },
  };
  const HostsTab = createHostsTab({ React, parseTags: () => [], call: async (method, args) => {
    calls.push([method, args]);
    const deadline = Date.now() + 1000;
    return { command: `example-${calls.length}`, expires_at: calls.length === 1 ? new Date(deadline).toISOString() : deadline };
  } });
  const get = id => controls.get(id);
  const intent = { register: true };
  function render(t = TEXT.en) {
    cursor = 0; controls.clear();
    const text = HostsTab({ t, data: { loaded: true, hosts: [] }, intent, busy: null,
      run: (_key, action) => { pending = action(); }, load: async () => {} });
    dirty = false;
    return text;
  }
  async function submit() {
    get('register-host').onSubmit({ preventDefault() {} });
    await pending;
  }
  render(); get('host-name').onChange('builder'); render();
  return { get, calls, render, submit, dirty: () => dirty };
}

test('#116: local expiry, automatic invalidation, stale click guard and regeneration in both languages', async t => {
  const now = Date.parse('2026-12-13T13:07:12.345Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const writes = [];
  const navigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async cmd => writes.push(cmd) } } });
  t.after(() => { if (navigator) Object.defineProperty(globalThis, 'navigator', navigator); else delete globalThis.navigator; });

  const ui = registration();
  await ui.submit();
  const text = ui.render();
  assert.ok(text.includes(new Date(now + 1000).toLocaleString()));
  assert.match(text, /local time/i);
  assert.doesNotMatch(text, /2026-12-13T/);
  assert.match(ui.render(TEXT.zh), /本地时间/);
  const copy = ui.get('bootstrap-copy').onClick;
  await copy(); ui.render();
  assert.deepEqual(writes, ['example-1']);
  assert.equal(ui.get('bootstrap-copy').label, TEXT.en.copied);
  t.mock.timers.tick(999);
  assert.equal(ui.dirty(), false);
  t.mock.timers.tick(1);
  assert.equal(ui.dirty(), true, 'deadline itself triggers the update');
  await copy(); // Before the next render, the old enabled handler must also refuse to copy.
  assert.deepEqual(writes, ['example-1']);
  assert.match(ui.render(), /command expired/i);
  assert.equal(ui.get('bootstrap-command'), undefined);
  assert.equal(ui.get('bootstrap-copy').disabled, true);
  assert.equal(ui.get('host-bootstrap-generate').label, 'Regenerate command');
  assert.doesNotMatch(ui.render(TEXT.zh), /example-1|已复制/);
  assert.match(ui.render(TEXT.zh), /已过期/);
  assert.match(ui.get('host-bootstrap-generate').label, /重新生成/);
  await ui.submit();
  assert.deepEqual(ui.calls, Array(2).fill(['host.bootstrap_token', { name: 'builder', tags: [] }]));
  assert.match(ui.render(), /example-2/);
  assert.equal(ui.get('bootstrap-expired'), undefined);
  assert.equal(ui.get('bootstrap-copy').disabled, false);
  await ui.get('bootstrap-copy').onClick();
  assert.deepEqual(writes, ['example-1', 'example-2']);
  ui.get('host-name').onChange('another'); ui.render();
  t.mock.timers.tick(1000);
  assert.equal(ui.dirty(), false, 'changing the form cancels the old deadline');
});
