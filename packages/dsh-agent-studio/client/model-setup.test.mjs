import assert from 'node:assert/strict';
import test from 'node:test';
import { modelSetupHint } from './model-setup.mjs';
import { TEXT } from './i18n.mjs';

const workspace = { host_id: 'edge', dsh_workspace_id: 'd1' };
const specs = { api: 'openai-responses', models: [{ id: 'gpt' }], apiKeyRef: 'AGENT_STUDIO_MODEL' };

test('#119: an unrelated session does not receive a Studio setup action', async () => {
  const requests = [];
  const call = async method => { requests.push(method); return [workspace]; };
  assert.equal(await modelSetupHint(call, undefined), null);
  assert.equal(await modelSetupHint(call, 'local'), null);
  assert.deepEqual(requests, ['workspace.list']);
});

test('a Studio remote model chosen on a plain local workspace is explained before the first send', async () => {
  const call = async method => { assert.equal(method, 'workspace.list'); return [workspace]; };
  assert.equal(await modelSetupHint(call, 'local', 'studio:claude-code'), 'notRemoteWorkspace');
  assert.equal(await modelSetupHint(call, 'local', 'anthropic'), null, 'native dsh models are never nagged');
  for (const lang of ['en', 'zh']) { assert.ok(TEXT[lang].notRemoteWorkspace); assert.ok(TEXT[lang].addRemoteWorkspace); }
});

test('#119: model menu guidance follows the exact host, catalog protocol, example endpoint and model credentials', async () => {
  let profile_id = null, provider = specs;
  const check = { credentials: [{ ref: 'AGENT_STUDIO_MODEL', configured: false }] };
  const call = async (method, payload) => {
    if (method === 'workspace.list') return [{ host_id: 'other', dsh_workspace_id: 'd2' }, workspace];
    if (method === 'host.get') { assert.deepEqual(payload, { host_id: 'edge' }); return { profile_id }; }
    assert.deepEqual(payload, { profile_id: 'p1' });
    if (method === 'profile.get') return { content: { model_config: { providers: { provider } } } };
    assert.equal(method, 'profile.check'); return check;
  };
  const hint = async (expected, selection = 'studio:codex') => {
    assert.equal(await modelSetupHint(call, 'd1', selection), expected);
    if (expected) for (const lang of ['en', 'zh']) assert.ok(TEXT[lang][expected]);
  };
  await hint('noModelProfile');
  profile_id = 'p1';
  await hint('noModelCatalog', 'studio:claude-code');
  provider = { ...specs, models: [] }; await hint('noModelCatalog');
  provider = { ...specs, baseURL: 'https://models.example.com/some' }; await hint('sampleEndpoint');
  provider = specs; await hint('modelCredentials');
  check.credentials[0].configured = true;
  check.credentials.push({ ref: 'AGENT_STUDIO_GIT', configured: false });
  await hint(null); await hint(null, 'studio:opencode');
});
