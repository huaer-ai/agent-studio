// Unit & bundling tests for Phase B · M6 Autopilot tab & Phase C · M7 Mobile/IM Notify tab.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { installClientAssets } from './assets.mjs';
import { createAutopilotTab } from './autopilot-tab.mjs';
import { createNotifyTab } from './notify-tab.mjs';
import { TEXT } from './i18n.mjs';
import { AUTOMATION_TEXT } from './automation-text.mjs';

function makeHarness() {
  const slotsById = new Map();
  let curId = 'root', idx = 0, pending = [];
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState: init => {
      const slots = slotsById.get(curId); const i = idx++;
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init;
      return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
    },
    useCallback: (fn, deps) => {
      const slots = slotsById.get(curId); const i = idx++;
      const prev = slots[i];
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, j) => !Object.is(d, prev.deps[j]))) slots[i] = { fn, deps };
      return slots[i].fn;
    },
    useRef: init => { const slots = slotsById.get(curId); const i = idx++; return slots[i] ??= { current: init }; },
    useEffect: (fn, deps) => {
      const slots = slotsById.get(curId); const i = idx++;
      const prev = slots[i];
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, j) => !Object.is(d, prev.deps[j]))) {
        pending.push({ id: curId, slot: i, fn, deps, prevCleanup: prev?.cleanup });
      }
    },
  };
  const collect = (node, path = 'r', out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { node.forEach((c, i) => collect(c, `${path}.${i}`, out)); return out; }
    out.push(node);
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name || 'anon'}:${node.props?.key ?? ''}`;
      if (!slotsById.has(key)) slotsById.set(key, []);
      const pId = curId, pIdx = idx; curId = key; idx = 0;
      const rendered = node.type({ ...node.props, children: node.children });
      curId = pId; idx = pIdx;
      return collect(rendered, key, out);
    }
    (node.children ?? []).forEach((c, i) => collect(c, `${path}.${i}`, out));
    return out;
  };
  const render = el => {
    const nodes = collect(el);
    const fx = pending; pending = [];
    for (const e of fx) {
      e.prevCleanup?.();
      slotsById.get(e.id)[e.slot] = { deps: e.deps, cleanup: e.fn() };
    }
    return nodes;
  };
  const byId = (nodes, id) => nodes.find(n => (n.props?.testId ?? n.props?.['data-testid']) === id);
  const allById = (nodes, id) => nodes.filter(n => (n.props?.testId ?? n.props?.['data-testid']) === id);
  const deps = call => ({
    React, call,
    Badge: p => ({ type: 'span', props: p, children: [p.label] }),
    Button: p => ({ type: 'button', props: p, children: [p.label] }),
    Field: p => ({ type: 'div', props: p, children: p.children ?? [] }),
    TextInput: p => ({ type: 'input', props: p, children: [] }),
    Problem: p => ({ type: 'div', props: p, children: [] }),
    Empty: p => ({ type: 'div', props: p, children: [p.text] }),
    SectionHead: p => ({ type: 'div', props: p, children: p.children ?? [] }),
  });
  return { React, render, byId, allById, deps };
}

test('M6/M7 i18n EN and ZH automation keys match 1-to-1 and 5-asset bundle compiles cleanly', () => {
  assert.deepEqual(Object.keys(AUTOMATION_TEXT.en).sort(), Object.keys(AUTOMATION_TEXT.zh).sort());
  for (const key of Object.keys(AUTOMATION_TEXT.en)) {
    assert.ok(key in TEXT.en && key in TEXT.zh, `missing key ${key} in TEXT`);
  }
  const handlers = [];
  installClientAssets({
    webServer: { register(h) { handlers.push(h); return () => {}; } },
    admit: () => ({ peer: {} }),
  });
  assert.equal(handlers.length, 5, 'exact 5-asset HTTP surface preserved');
  for (const h of handlers) {
    if (!h.path.endsWith('.mjs')) continue;
    let body = '';
    h.handler({ method: 'GET' }, { setHeader() {}, end(s) { body = String(s); } });
    assert.ok(body.length > 0);
    if (h.path.endsWith('profiles-tab.mjs')) {
      assert.match(body, /createAutopilotTab/);
      assert.match(body, /createNotifyTab/);
    }
    if (typeof vm.SourceTextModule === 'function') {
      new vm.SourceTextModule(body, { identifier: h.path });
    }
  }
});

test('AutopilotTab lists rules/runs, triggers/pauses rules, releases held runs, and creates new Cron rules', async () => {
  const calls = [];
  const rules = [{
    rule_id: 'apr-1', name: 'nightly-verify', trigger_kind: 'webhook', webhook_provider: 'github',
    template_kind: 'coder_verifier', state: 'enabled', consecutive_failures: 1,
  }];
  const runs = [{
    ap_run_id: 'aprun-1', rule_id: 'apr-1', trigger_kind: 'webhook', trigger_key: 'delivery:d1',
    state: 'awaiting_human', verdict: null, error_code: 'webhook-sender-untrusted',
  }];
  const call = async (method, payload) => {
    calls.push([method, payload]);
    if (method === 'autopilot.list') return rules;
    if (method === 'autopilot.runs') return runs;
    if (method === 'autopilot.trigger') return { ap_run_id: payload.ap_run_id ?? 'aprun-2' };
    return { ok: true };
  };
  const { React, render, byId, allById, deps } = makeHarness();
  const AutopilotTab = createAutopilotTab(deps(call));
  const run = async (_name, fn) => fn();
  const props = { t: TEXT.en, data: { workspaces: [{ workspace_id: 'ws-1', name: 'api', remote_root: '/srv/api', state: 'ready' }] }, run, busy: null };

  render(React.createElement(AutopilotTab, props));
  await new Promise(r => setImmediate(r));
  let nodes = render(React.createElement(AutopilotTab, props));

  assert.equal(allById(nodes, 'autopilot-rule-row').length, 1);
  assert.equal(allById(nodes, 'autopilot-run-row').length, 1);

  // Trigger rule, toggle pause, and release awaiting_human run.
  await byId(nodes, 'autopilot-trigger-apr-1').props.onClick();
  await byId(nodes, 'autopilot-toggle-apr-1').props.onClick();
  await byId(nodes, 'autopilot-release-aprun-1').props.onClick();
  assert.ok(calls.some(([m, p]) => m === 'autopilot.trigger' && p.rule_id === 'apr-1'));
  assert.ok(calls.some(([m, p]) => m === 'autopilot.pause' && p.rule_id === 'apr-1'));
  assert.ok(calls.some(([m, p]) => m === 'autopilot.trigger' && p.ap_run_id === 'aprun-1'));

  // Open create form, enter name, prompt, target workspace & submit Cron rule.
  byId(nodes, 'autopilot-new').props.onClick();
  nodes = render(React.createElement(AutopilotTab, props));
  byId(nodes, 'autopilot-name').props.onChange('hourly-audit');
  byId(nodes, 'autopilot-target-env').props.onChange({ target: { value: 'ws-1' } });
  byId(nodes, 'autopilot-coder-prompt').props.onChange('Run full audit suite');
  byId(nodes, 'autopilot-verifier-prompt').props.onChange('Verify clean diff read-only');
  nodes = render(React.createElement(AutopilotTab, props));
  await byId(nodes, 'autopilot-form').props.onSubmit({ preventDefault() {} });
  const created = calls.find(([m]) => m === 'autopilot.create');
  assert.ok(created);
  assert.equal(created[1].name, 'hourly-audit');
  assert.equal(created[1].trigger_kind, 'cron');
  assert.equal(created[1].approval_on_timeout, 'deny');
  assert.equal(created[1].template.prompt, 'Run full audit suite');
  assert.equal(created[1].template.coder_backend, 'claude-code');
  assert.equal(created[1].template.verifier_backend, 'codex');
  assert.equal(created[1].template.verifier_prompt, 'Verify clean diff read-only');

  // Verify webhook provider select uses backend enum value `generic_signed` (not `generic`).
  byId(nodes, 'autopilot-new').props.onClick();
  nodes = render(React.createElement(AutopilotTab, props));
  byId(nodes, 'autopilot-trigger-kind').props.onChange({ target: { value: 'webhook' } });
  nodes = render(React.createElement(AutopilotTab, props));
  const whOpts = byId(nodes, 'autopilot-webhook-provider').children.map(o => o.props?.value);
  assert.ok(whOpts.includes('generic_signed'), 'webhook provider must emit generic_signed');
  assert.equal(whOpts.includes('generic'), false);
});

test('NotifyTab renders Mobile PWA link, lists/tests push devices, and creates Mode 7B IM channel', async () => {
  const calls = [];
  const subs = [{ sub_id: 'sub-1', label: 'iPhone Safari', endpoint: 'https://web.push.apple.com/abc', state: 'active' }];
  const channels = [{ channel_id: 'ch-1', name: 'owner-feishu', kind: 'feishu', callback_mode: 'interactive_callback', state: 'enabled' }];
  const call = async (method, payload) => {
    calls.push([method, payload]);
    if (method === 'notify.push.list') return subs;
    if (method === 'notify.channel.list') return channels;
    if (method === 'notify.vapid_public_key') return { public_key: 'BEl62iUYgUivxIkv69yViEuiBIa' };
    return { ok: true };
  };
  const { React, render, byId, allById, deps } = makeHarness();
  const NotifyTab = createNotifyTab(deps(call));
  const run = async (_name, fn) => fn();
  const props = { t: TEXT.zh, run, busy: null };

  render(React.createElement(NotifyTab, props));
  await new Promise(r => setImmediate(r));
  let nodes = render(React.createElement(NotifyTab, props));

  assert.equal(byId(nodes, 'notify-open-pwa').props.href, '/agent-studio-mobile/');
  assert.equal(allById(nodes, 'notify-push-row').length, 1);
  assert.equal(allById(nodes, 'notify-channel-row').length, 1);

  await byId(nodes, 'notify-push-test-sub-1').props.onClick();
  await byId(nodes, 'notify-channel-test-ch-1').props.onClick();
  assert.ok(calls.some(([m, p]) => m === 'notify.push.test' && p.sub_id === 'sub-1'));
  assert.ok(calls.some(([m, p]) => m === 'notify.channel.test' && p.channel_id === 'ch-1'));

  // Create Mode 7B Feishu channel: disabled until signing_secret_ref + allowed_user_ids are filled.
  byId(nodes, 'notify-new-channel').props.onClick();
  nodes = render(React.createElement(NotifyTab, props));
  byId(nodes, 'notify-channel-name').props.onChange('ops-feishu');
  byId(nodes, 'notify-callback-mode').props.onChange({ target: { value: 'interactive_callback' } });
  nodes = render(React.createElement(NotifyTab, props));
  assert.equal(byId(nodes, 'notify-channel-save').props.disabled, true, 'Mode 7B requires signing ref & allowlist');

  byId(nodes, 'notify-signing-ref').props.onChange('AGENT_STUDIO_FEISHU_SIGN');
  byId(nodes, 'notify-allowed-users').props.onChange('ou_owner, ou_backup');
  nodes = render(React.createElement(NotifyTab, props));
  assert.equal(byId(nodes, 'notify-channel-save').props.disabled, false);
  await byId(nodes, 'notify-channel-form').props.onSubmit({ preventDefault() {} });

  const created = calls.find(([m]) => m === 'notify.channel.create');
  assert.ok(created);
  assert.equal(created[1].callback_mode, 'interactive_callback');
  assert.equal(created[1].signing_secret_ref, 'AGENT_STUDIO_FEISHU_SIGN');
  assert.deepEqual(created[1].allowed_user_ids, ['ou_owner', 'ou_backup']);
  assert.equal(created[1].high_risk_require_pwa, true);
});
