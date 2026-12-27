// Regression tests for R4 Wave 1 PR 1: Day-0 Quick Setup DSH probe, Profile Builder focus/list drafts,
// M8 Harness interactive chat bridge (`studio:harness`), Preview screenshot image block attachment,
// M7 scheduled Telegram polling + answerCallbackQuery, NotifyTab config preservation, and UX P1 fixes.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dispatchStudioUxRpc } from './studio-ux-rpc.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';
import { HARNESS_PROVIDER_ID, resolveProviderAndModel } from './dsh-llm-bridge-format.mjs';
import { listCatalogModelsForBackend } from './plugin-helpers.mjs';
import { handleSessionPolicySet } from './studio-ux-cockpit-rpc.mjs';
import { createQuickSetupCard } from '../client/quick-setup-card.mjs';
import { createVisualProfileBuilder } from '../client/profile-builder.mjs';
import { createPreviewFeedbackPanel } from '../client/preview-feedback.mjs';
import { createNotifyTab } from '../client/notify-tab.mjs';
import { createCockpitLiveRunStrip } from '../client/cockpit-run-strip.mjs';

function makeMiniReact() {
  const states = [], refs = [];
  let si = 0, ri = 0;
  const effects = [];
  const React = {
    Fragment: Symbol('F'),
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } }),
    useState: init => {
      const idx = si++;
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
      return [states[idx], v => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
    },
    useRef: init => {
      const idx = ri++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx];
    },
    useEffect: fn => { effects.push(fn); },
    useCallback: fn => fn,
  };
  const render = (Comp, props) => {
    si = 0; ri = 0; effects.length = 0;
    const expand = node => {
      if (Array.isArray(node)) return node.flatMap(expand);
      if (!node || typeof node !== 'object') return [];
      if (typeof node.type === 'function') return expand(node.type(node.props));
      return [node, ...expand(node.props?.children ?? [])];
    };
    const nodes = expand(Comp(props));
    return {
      nodes,
      effects: [...effects],
      byId: id => nodes.find(n => n?.props?.['data-testid'] === id),
    };
  };
  return { React, render };
}

describe('R4 Wave 1 PR 1: Day-0 UX, M8 interactive harness & M7 Telegram polling', () => {
  it('Quick Model Setup probes in DSH mode via api_key/dsh_api_key_env without calling credential.set on non-AGENT_STUDIO refs', async () => {
    const calls = [];
    const seenAuth = [];
    const fakeCreds = {
      async resolve(ref) { return ref === 'ANTHROPIC_API_KEY' ? { value: 'sk-ant-dsh-stored' } : undefined; },
    };
    const fakeFetch = async (url, opts) => {
      seenAuth.push({ url, headers: opts.headers });
      return { ok: true, status: 200, async text() { return JSON.stringify({ data: [{ id: 'claude-sonnet-4-6' }] }); } };
    };
    const probeRes = await dispatchStudioUxRpc('profile.test_provider', {
      api: 'anthropic-messages', baseURL: 'https://api.anthropic.com', route: 'anthropic', dsh_api_key_env: 'ANTHROPIC_API_KEY',
    }, null, 'owner', { getCredentialProvider: () => fakeCreds, fetchImpl: fakeFetch });
    assert.equal(probeRes.ok, true);
    assert.equal(probeRes.credential_configured, true);
    assert.equal(seenAuth[0].headers['x-api-key'], 'sk-ant-dsh-stored');

    const { React, render } = makeMiniReact();
    const Button = p => React.createElement('button', { ...p, 'data-testid': p.testId }, p.label);
    const Problem = p => React.createElement('div', { 'data-testid': p.testId }, String(p.error?.message ?? p.error));
    const call = async (method, payload) => {
      calls.push([method, payload]);
      if (method === 'dsh.models.list') return { dsh_settings_writable: true, providers: [{ route: 'anthropic', apiKeyEnv: 'ANTHROPIC_API_KEY', configured: true }] };
      if (method === 'profile.test_provider') return { ok: true, status: 200, latency_ms: 10, discovered_models: ['claude-sonnet-4-6'] };
      return {};
    };
    const Card = createQuickSetupCard({ React, call, Button, Problem });
    let r = render(Card, { t: {}, defaultTargetMode: 'dsh' });
    for (const fx of r.effects) fx();
    await new Promise(res => setTimeout(res, 10));
    r = render(Card, { t: {}, defaultTargetMode: 'dsh' });
    r.byId('quick-api-key').props.onChange({ target: { value: 'sk-ant-inline-test' } });
    r = render(Card, { t: {}, defaultTargetMode: 'dsh' });
    await r.byId('quick-test-btn').props.onClick();
    assert.equal(calls.some(([m]) => m === 'credential.set'), false, 'DSH mode probe must not call credential.set with non-AGENT_STUDIO ref');
    const probeCall = calls.find(([m]) => m === 'profile.test_provider');
    assert.ok(probeCall, 'profile.test_provider called');
    assert.equal(probeCall[1].dsh_api_key_env, 'ANTHROPIC_API_KEY');
    assert.equal(probeCall[1].api_key, 'sk-ant-inline-test');
  });

  it('VisualProfileBuilder uses stable egress row keys and preserves raw comma/space drafts while typing', () => {
    const { React, render } = makeMiniReact();
    const Button = p => React.createElement('button', { ...p, 'data-testid': p.testId }, p.label);
    const Builder = createVisualProfileBuilder({ React, call: async () => ({}), Button });
    let json = JSON.stringify({
      model_config: { providers: { anthropic: { api: 'anthropic-messages', baseURL: 'https://api.anthropic.com', models: ['claude-sonnet-4-6'] } } },
      egress_rules: [{ match: 'api.anthropic.com', action: 'direct' }],
    });
    const mount = () => render(Builder, { t: {}, jsonText: json, onChangeJson: next => { json = next; } });
    let r = mount();
    const modelsInput = r.nodes.find(n => n.type === 'input' && n.props.value === 'claude-sonnet-4-6');
    assert.ok(modelsInput);
    modelsInput.props.onChange({ target: { value: 'claude-sonnet-4-6, ' } });
    r = mount();
    const modelsAfterComma = r.nodes.find(n => n.type === 'input' && n.props.value === 'claude-sonnet-4-6, ');
    assert.ok(modelsAfterComma, 'trailing comma and space must survive onChange while typing');
    modelsAfterComma.props.onBlur();
    r = mount();
    assert.ok(r.nodes.find(n => n.type === 'input' && n.props.value === 'claude-sonnet-4-6'), 'blur normalizes list value');

    r.byId('visual-tab-egress').props.onClick();
    r = mount();
    const egressRow = r.nodes.find(n => n.type === 'div' && n.props.className === 'as-list-row' && n.props.children?.some?.(c => c?.props?.value === 'api.anthropic.com'));
    assert.ok(egressRow);
    assert.equal(egressRow.props.key, 0, 'egress row key must not depend on mutable rule.match');
  });

  it('M8 harness routes cleanly through studio:harness in DshLlmBridgeAdapter and handleSessionPolicySet', async () => {
    assert.deepEqual(resolveProviderAndModel(HARNESS_PROVIDER_ID, 'grok-build::xai/grok-3'), { backend: 'harness:grok-build', model: 'xai/grok-3' });
    assert.deepEqual(resolveProviderAndModel(HARNESS_PROVIDER_ID, 'muse-code::default'), { backend: 'harness:muse-code', model: '' });

    const dispatched = [];
    const coordinator = {
      activeForSession: () => null,
      list: () => [],
      dispatchAgentRun: async (_p, params) => { dispatched.push(params); return { run_id: 'r-h1', state: 'completed', last_seq: 1 }; },
      controlAgentRun: async () => ({ run: { state: 'completed', exit_code: 0, last_seq: 1 }, events: [{ seq: 1, kind: 'exited', data: { state: 'completed', exit_code: 0 } }] }),
      get: () => ({ run_id: 'r-h1', state: 'completed', exit_code: 0 }),
      subscribe: () => () => {},
    };
    const bridge = new DshLlmBridgeAdapter({
      coordinator, principal: 'owner',
      modelsForBackend: async () => [{ id: 'grok-build::xai/grok-3', name: 'grok-build: xai/grok-3' }],
      resolveSessionEnv: async () => ({ environment_id: 'ws-1' }),
    });
    for await (const _ of bridge.stream({ provider: HARNESS_PROVIDER_ID, model: 'grok-build::xai/grok-3', sessionId: 's-h1', messages: [{ role: 'user', content: 'hi' }] })) { /* drain */ }
    assert.equal(dispatched[0].backend, 'harness:grok-build');
    assert.equal(dispatched[0].model, 'xai/grok-3');

    const emptyProfiles = { list: () => [{ profile_id: 'p1', content: { model_config: { providers: {} } } }] };
    assert.deepEqual(listCatalogModelsForBackend(emptyProfiles, 'owner', 'harness:*'), [], 'no harnesses declared -> empty catalog (no routableProviders pollution)');
    const withHarness = { list: () => [{ profile_id: 'p1', content: { harnesses: { 'grok-build': { protocol: 'cli_jsonl' } }, model_config: { providers: { xai: { api: 'openai-completions', models: ['grok-3'] } } } } }] };
    const listed = listCatalogModelsForBackend(withHarness, 'owner', 'harness:*').map(m => m.id);
    assert.ok(listed.includes('grok-build::default') && listed.includes('grok-build::xai/grok-3'));

    const sessionDefaults = new Map();
    const policyRes = await handleSessionPolicySet('owner', {
      session_id: 's-h2', backend: 'harness:grok-build', model: 'grok-build::xai/grok-3',
    }, { coordinator, store: { audit() {} }, sessionDefaults, profileForSession: async () => ({ backends: {} }) });
    assert.deepEqual(policyRes.dsh_select_model, { provider: 'studio:harness', model: 'grok-build::xai/grok-3' });
  });

  it('PreviewFeedbackPanel attaches real base64 PNG image block on Send to Agent', async () => {
    const { React, render } = makeMiniReact();
    const Button = p => React.createElement('button', { ...p, 'data-testid': p.testId }, p.label);
    const Problem = p => React.createElement('div', { 'data-testid': p.testId }, String(p.error));
    const sent = [];
    const call = async method => {
      if (method === 'preview.inspect') return { ok: true, http_status: 200, latency_ms: 5, title: 'App' };
      if (method === 'preview.screenshot') return { available: true, data_url: 'data:image/png;base64,iVBORw0KGgo=', mime_type: 'image/png', bytes: 1200, width: 1280, height: 800 };
      return {};
    };
    const Panel = createPreviewFeedbackPanel({ React, call, Button, Problem });
    const props = { t: {}, preview: { preview_id: 'pv-1', target_port: 3000 }, path: '/', viewport: 'desktop', onSendPrompt: async (text, mode, extra) => { sent.push({ text, mode, extra }); return { ok: true }; } };
    let r = render(Panel, props);
    r.byId('preview-snapshot-btn').props.onClick();
    await new Promise(res => setTimeout(res, 15));
    r = render(Panel, props);
    const form = r.nodes.find(n => n.type === 'form');
    await form.props.onSubmit({ preventDefault() {} });
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].extra, [{ type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=', name: 'preview-3000.png' }]);
  });

  it('NotifyTab preserves CLI config fields and enables saving Telegram polling without signing secret', async () => {
    const { React, render } = makeMiniReact();
    const Button = p => React.createElement('button', { ...p, 'data-testid': p.testId }, p.label);
    const Field = p => React.createElement('div', null, p.children);
    const TextInput = p => React.createElement('input', { value: p.value, onChange: e => p.onChange(e.target.value), 'data-testid': p.testId });
    const submitted = [];
    const call = async (m, p) => {
      if (m === 'notify.channel.list') return [{
        channel_id: 'nch-1', name: 'my-tg', kind: 'telegram', state: 'enabled',
        config: { chat_id: '555', telegram_polling: true, default_backend: 'codex', reply_via_webhook: false },
        secret_ref: 'AGENT_STUDIO_TG_BOT', callback_mode: 'interactive_callback', allowed_user_ids: ['555'], push_delay_sec: 5,
      }];
      if (m === 'notify.push.list') return [];
      if (m === 'notify.vapid_public_key') return { public_key: 'pub' };
      if (m === 'notify.channel.update') submitted.push(p);
      return {};
    };
    const Tab = createNotifyTab({ React, call, Badge: () => null, Button, Field, TextInput, Problem: () => null, Empty: () => null, SectionHead: () => null });
    let r = render(Tab, { t: {}, busy: null, run: async (_k, fn) => fn() });
    for (const fx of r.effects) fx();
    await new Promise(res => setTimeout(res, 10));
    r = render(Tab, { t: {}, busy: null, run: async (_k, fn) => fn() });
    r.byId('notify-channel-edit-nch-1').props.onClick();
    r = render(Tab, { t: {}, busy: null, run: async (_k, fn) => fn() });
    assert.equal(r.byId('notify-channel-save').props.disabled, false, 'Telegram polling channel must be savable without signing secret');
    await r.byId('notify-channel-form').props.onSubmit({ preventDefault() {} });
    assert.equal(submitted[0].config.telegram_polling, true);
    assert.equal(submitted[0].config.default_backend, 'codex');
    assert.equal(submitted[0].config.reply_via_webhook, false);
  });

  it('CockpitLiveRunStrip blocks bare Y approval and preserves stable op_id on retry', async () => {
    const dispatched = [];
    let failOnce = true;
    const listeners = [];
    const prevAdd = globalThis.addEventListener, prevRem = globalThis.removeEventListener;
    globalThis.addEventListener = (ev, fn) => { if (ev === 'keydown') listeners.push(fn); };
    globalThis.removeEventListener = () => {};
    try {
      const { React, render } = makeMiniReact();
      const Button = p => React.createElement('button', { ...p, 'data-testid': p.testId }, p.label);
      const Strip = createCockpitLiveRunStrip({
        React, Button,
        call: async (_m, p) => { dispatched.push(p); if (failOnce) { failOnce = false; throw new Error('timeout'); } return {}; },
      });
      const r = render(Strip, { t: {}, sessionRuns: [{ run_id: 'r1', state: 'running', pending_approval_id: 'ap1', pending_approval: { tool_name: 'bash', command: 'echo ok', summary: 'echo ok' } }] });
      for (const fx of r.effects) fx();
      listeners[0]({ key: 'y', altKey: false, target: { tagName: 'BODY' }, preventDefault() {} });
      assert.equal(dispatched.length, 0, 'bare y must NOT trigger approval');
      await r.byId('cockpit-approve-allow-r1').props.onClick();
      await r.byId('cockpit-approve-allow-r1').props.onClick();
      assert.equal(dispatched.length, 2);
      assert.equal(dispatched[0].op_id, dispatched[1].op_id, 'retry after failure must reuse same op_id (I11)');
    } finally {
      globalThis.addEventListener = prevAdd;
      globalThis.removeEventListener = prevRem;
    }
  });
});
