// Component & state-machine tests for #179: sending next input never prematurely clears previous unconfirmed delivery notices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunsTab, transitionInputState } from './runs-tab.mjs';
import { TEXT } from './i18n.mjs';

function makeRunHarness(rpc) {
  let slots = [], index = 0;
  const calls = [];
  const React = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: init => {
      const i = index++;
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init;
      return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
    },
    useEffect() {},
    useRef: init => {
      const i = index++;
      return slots[i] ??= { current: init };
    },
  };
  let seq = 0;
  const RunsTab = createRunsTab({
    React,
    call: async (method, payload) => { calls.push([method, payload]); return rpc(method, payload); },
    requestId: () => `req-${++seq}`,
    Badge: p => p.label,
    Button: p => p,
    TextInput: p => p,
    Empty: p => p.text,
    SectionHead: p => p.title,
    Problem: p => p,
  });
  let tree = null;
  function collect(node, out = []) {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { for (const c of node) collect(c, out); return out; }
    out.push(node);
    if (typeof node.type === 'function') return collect(node.type({ ...node.props, children: node.children }), out);
    for (const c of node.children ?? []) collect(c, out);
    return out;
  }
  const render = () => {
    index = 0;
    tree = RunsTab({
      t: TEXT.zh,
      data: { runs: [{ run_id: 'r1', session_id: 's1', state: 'running' }], workspaces: [], egress: {} },
      hostName: id => id,
      run: (_k, fn) => fn(),
      busy: null,
      load: async () => {},
    });
    return collect(tree);
  };
  const allById = id => render().filter(n => (n.props?.testId ?? n.props?.['data-testid']) === id).map(n => n.props);
  const byId = id => allById(id)[0];
  const textOf = node => {
    if (typeof node === 'string') return node;
    if (!node || typeof node !== 'object') return '';
    if (Array.isArray(node)) return node.map(textOf).join(' ');
    if (typeof node.type === 'function') return textOf(node.type({ ...node.props, children: node.children }));
    return [node.props?.label, ...(node.children ?? [])].map(textOf).filter(Boolean).join(' ');
  };
  const deliveryTexts = () => render()
    .filter(n => (n.props?.testId ?? n.props?.['data-testid']) === 'run-input-delivery')
    .map(n => textOf(n));
  return { render, byId, allById, deliveryTexts, calls };
}

test('#179 state machine: B send/accept/reject/uncertain never resolves unconfirmed A; distinct notices dismiss independently', () => {
  let s = { draft: { text: '' }, unconfirmed: [] };
  s = transitionInputState(s, { type: 'edit', text: 'input A' });
  s = transitionInputState(s, { type: 'send', op_id: 'op-a', text: 'input A' });
  s = transitionInputState(s, { type: 'uncertain', op_id: 'op-a', text: 'input A', kind: 'unknown' });
  assert.equal(s.draft.delivery, 'unknown');
  assert.equal(s.unconfirmed.length, 0);

  // Editing B moves A into unconfirmed independently of B's draft.
  s = transitionInputState(s, { type: 'edit', text: 'input B' });
  assert.deepEqual(s.draft, { text: 'input B' });
  assert.deepEqual(s.unconfirmed, [{ op_id: 'op-a', preview: 'input A', kind: 'unknown' }]);

  // Sending B (in flight, before any receipt) preserves A.
  s = transitionInputState(s, { type: 'send', op_id: 'op-b', text: 'input B' });
  assert.deepEqual(s.unconfirmed, [{ op_id: 'op-a', preview: 'input A', kind: 'unknown' }]);

  // B accepted clears B's draft only; A stays unconfirmed.
  s = transitionInputState(s, { type: 'resolve', op_id: 'op-b', accepted: true });
  assert.deepEqual(s.draft, { text: '' });
  assert.deepEqual(s.unconfirmed, [{ op_id: 'op-a', preview: 'input A', kind: 'unknown' }]);

  // C rejected (accepted: false) preserves A.
  s = transitionInputState(s, { type: 'edit', text: 'input C' });
  s = transitionInputState(s, { type: 'send', op_id: 'op-c', text: 'input C' });
  s = transitionInputState(s, { type: 'resolve', op_id: 'op-c', accepted: false });
  assert.deepEqual(s.draft, { text: 'input C' });
  assert.deepEqual(s.unconfirmed, [{ op_id: 'op-a', preview: 'input A', kind: 'unknown' }]);

  // D also fails uncertain -> BOTH A and D are preserved and distinguishable; editing E keeps both in unconfirmed.
  s = transitionInputState(s, { type: 'edit', text: 'input D' });
  s = transitionInputState(s, { type: 'send', op_id: 'op-d', text: 'input D' });
  s = transitionInputState(s, { type: 'uncertain', op_id: 'op-d', text: 'input D', kind: 'unconfirmed' });
  assert.equal(s.draft.delivery, 'unconfirmed');
  assert.deepEqual(s.unconfirmed, [{ op_id: 'op-a', preview: 'input A', kind: 'unknown' }]);
  s = transitionInputState(s, { type: 'edit', text: 'input E' });
  assert.deepEqual(s.unconfirmed, [
    { op_id: 'op-a', preview: 'input A', kind: 'unknown' },
    { op_id: 'op-d', preview: 'input D', kind: 'unconfirmed' },
  ]);

  // Explicit dismiss removes only A; D stays until dismissed.
  s = transitionInputState(s, { type: 'dismiss', op_id: 'op-a' });
  assert.deepEqual(s.unconfirmed, [{ op_id: 'op-d', preview: 'input D', kind: 'unconfirmed' }]);
});

test('#179 RunRow UI: keeps A notice & logs button before B receipt, after B accept/reject, and distinguishes two unconfirmed inputs', async () => {
  const gateB = Promise.withResolvers();
  let callNum = 0;
  const ui = makeRunHarness(async (_method, payload) => {
    if (payload.command === 'attach') return { events: [{ seq: 1, kind: 'stdout', data: { text: 'log-line' } }] };
    callNum += 1;
    if (callNum === 1) throw Object.assign(new Error('unknown'), { code: 'control-result-unknown' });
    if (callNum === 2) return gateB.promise;
    if (callNum === 3) return { accepted: false };
    throw Object.assign(new Error('timeout'), { code: 'timeout' });
  });

  // 1. Send A -> control-result-unknown -> edit B moves A into unconfirmed list.
  ui.byId('run-input-text').onChange('任务A');
  await ui.byId('run-input-send').onClick();
  assert.equal(ui.allById('run-input-resend').length, 1, '#161 explicit resend button still shown for current draft A');
  ui.byId('run-input-text').onChange('任务B');
  assert.equal(ui.allById('run-input-delivery').length, 1);
  assert.match(ui.deliveryTexts()[0], /任务A/);

  // 2. Click Send B -> BEFORE B receives any receipt, A's notice & logs shortcut stay visible!
  const sendB = ui.byId('run-input-send').onClick();
  assert.equal(ui.allById('run-input-delivery').length, 1, 'A notice must remain while B is in flight');
  assert.equal(ui.allById('run-input-logs').length, 1, 'logs shortcut for A must remain while B is in flight');
  assert.match(ui.deliveryTexts()[0], /任务A/);

  // 3. B succeeds (accepted: true) -> draft clears, A notice STILL remains!
  gateB.resolve({ accepted: true });
  await sendB;
  assert.equal(ui.byId('run-input-text').value, '');
  assert.equal(ui.allById('run-input-delivery').length, 1, 'B accepted must not clear A');
  assert.match(ui.deliveryTexts()[0], /任务A/);

  // 4. Send C -> rejected (accepted: false) -> A notice STILL remains!
  ui.byId('run-input-text').onChange('任务C');
  await ui.byId('run-input-send').onClick();
  assert.equal(ui.allById('run-input-delivery').length, 1, 'C rejected must not clear A');
  assert.match(ui.deliveryTexts()[0], /任务A/);

  // 5. Send D -> uncertain (timeout) -> BOTH A and D notices render and are distinguishable!
  ui.byId('run-input-text').onChange('任务D');
  await ui.byId('run-input-send').onClick();
  assert.equal(ui.allById('run-input-delivery').length, 2, 'both A and D unconfirmed notices must be visible');
  const texts = ui.deliveryTexts();
  assert.ok(texts.some(s => s.includes('任务A')));
  assert.ok(texts.some(s => s.includes('任务D')));

  // 6. Explicit dismiss clears ONLY A, leaving D intact.
  ui.byId('run-input-dismiss').onClick();
  assert.equal(ui.allById('run-input-delivery').length, 1);
  assert.match(ui.deliveryTexts()[0], /任务D/);
});

test('#193 state machine: retry preserves prevDelivery across mid-flight edit and non-uncertain reject_error', () => {
  let s = { draft: { text: 'cmd-1' }, unconfirmed: [] };
  s = transitionInputState(s, { type: 'send', op_id: 'op-1', text: 'cmd-1' });
  s = transitionInputState(s, { type: 'uncertain', op_id: 'op-1', text: 'cmd-1', kind: 'unconfirmed' });

  // Start retry of op-1: prevDelivery must be retained while retry is in flight.
  s = transitionInputState(s, { type: 'send', op_id: 'op-1', text: 'cmd-1' });
  assert.equal(s.draft.prevDelivery, 'unconfirmed');
  assert.equal(s.draft.op_id, 'op-1');

  // If retry fails with a definitive error (e.g. daemon-offline), restore op_id and delivery warning.
  const afterFail = transitionInputState(s, { type: 'reject_error', op_id: 'op-1' });
  assert.equal(afterFail.draft.op_id, 'op-1');
  assert.equal(afterFail.draft.delivery, 'unconfirmed');

  // If user edits text while retry is in flight, promote op-1 into unconfirmed[] instead of losing it.
  const afterEdit = transitionInputState(s, { type: 'edit', text: 'cmd-2' });
  assert.deepEqual(afterEdit.draft, { text: 'cmd-2' });
  assert.deepEqual(afterEdit.unconfirmed, [{ op_id: 'op-1', preview: 'cmd-1', kind: 'unconfirmed' }]);
});

test('#193 RunRow UI: control-receipt-persist-failed -> unknown, internal -> unconfirmed, and offline retry preserves op_id', async () => {
  let step = 0;
  const ui = makeRunHarness(async (_method, payload) => {
    if (payload.command !== 'input') return { ok: true };
    step += 1;
    if (step === 1) throw Object.assign(new Error('persist failed'), { code: 'control-receipt-persist-failed' });
    if (step === 2) throw Object.assign(new Error('internal error'), { code: 'internal' });
    if (step === 3) throw Object.assign(new Error('offline'), { code: 'daemon-offline' });
    return { accepted: true };
  });

  // 1. control-receipt-persist-failed must enter 'unknown' (explicit Resend button, never dropped).
  ui.byId('run-input-text').onChange('first');
  await ui.byId('run-input-send').onClick();
  assert.equal(ui.allById('run-input-resend').length, 1);
  const firstOpId = ui.calls[0][1].op_id;
  assert.equal(ui.byId('run-input-delivery')['data-op-id'], firstOpId);

  // 2. Edit new draft -> first moves to unconfirmed; send second -> 'internal' enters 'unconfirmed' (Retry).
  ui.byId('run-input-text').onChange('second');
  await ui.byId('run-input-send').onClick();
  const secondOpId = ui.calls[1][1].op_id;
  assert.notEqual(secondOpId, firstOpId);
  assert.equal(ui.allById('run-input-resend').length, 0);
  assert.equal(ui.allById('run-input-send').length, 1);

  // 3. Retry second -> fails with daemon-offline -> op_id and unconfirmed state MUST be restored!
  await ui.byId('run-input-send').onClick();
  assert.equal(ui.calls[2][1].op_id, secondOpId, 'retry must reuse original op_id');
  const deliveries = ui.allById('run-input-delivery');
  assert.ok(deliveries.some(d => d['data-op-id'] === secondOpId), 'offline retry must restore draft op_id');

  // 4. Subsequent retry succeeds -> still reuses secondOpId, never duplicates!
  await ui.byId('run-input-send').onClick();
  assert.equal(ui.calls[3][1].op_id, secondOpId);
  assert.equal(ui.byId('run-input-text').value, '');
});
