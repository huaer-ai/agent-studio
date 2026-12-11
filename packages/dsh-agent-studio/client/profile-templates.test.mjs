import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { validateBackendModel } from '../cli/orchestrator-tools.mjs';
import { createCoordinatorEnvResolver, listCatalogModelsForBackend } from '../cli/plugin-helpers.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { HostState, Store, now } from '../store.mjs';
import { profileEditorText, TEMPLATES } from './profiles-tab.mjs';

// Use real profile writes, normalization, snapshots and dispatch preflight; no host or provider RPC.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-panel-template-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const { principal } = store;
  const host = 'test-host', at = now();
  store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,docker_ready,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,1,?,?)`).run(host, principal, 'box', 'ssh', 'box', '[]', HostState.ready, 1, at, at);
  const configured = new Set(), resolved = [];
  const profiles = new ProfileService({ store, credentials: () => ({
    describe: ref => ({ configured: configured.has(ref) }),
    resolve: ref => { resolved.push(ref); return configured.has(ref) ? { value: 'test-only-value' } : undefined; },
  }) });
  const resolveEnv = createCoordinatorEnvResolver({ profiles, daemons: { getClient: () => ({}) },
    workspaces: { get: () => ({ host_id: host, kind: 'sandbox', connection: { state: 'connected' } }) } });
  return { profiles, principal, host, configured, resolved,
    dispatchContent: async () => (await resolveEnv(principal, 'test-workspace', { purpose: 'dispatch' })).profileContent };
}

const claude = { backend: 'claude-code', route: 'anthropic', ref: 'AGENT_STUDIO_CLAUDE_TOKEN' };
const codex = { backend: 'codex', route: 'openai', ref: 'AGENT_STUDIO_CODEX_KEY' };
for (const [name, expected] of Object.entries({ claude: [claude], codex: [codex], both: [claude, codex] })) {
  test(`${name} template exposes routable defaults without resolving provider keys into backend env`, async t => {
    const { profiles, principal, host, configured, resolved, dispatchContent } = fixture(t);
    const { profile_id } = profiles.create(principal, { name, content: TEMPLATES[name] });
    const pending = await profiles.check(principal, profile_id);
    assert.equal(pending.ready, false);
    assert.deepEqual(pending.credentials.map(c => [c.backend, c.variable, c.ref]), expected.map(e => [`model:${e.route}`, 'apiKeyRef', e.ref]));
    for (const { ref } of expected) configured.add(ref);
    assert.equal((await profiles.check(principal, profile_id)).ready, true);
    await profiles.assign(principal, host, profile_id);
    const content = await dispatchContent();
    assert.deepEqual(content.backends, {});
    assert.deepEqual(Object.keys(content.model_config.backend_bindings), expected.map(e => e.backend));
    for (const { backend, route } of expected) {
      const binding = content.model_config.backend_bindings[backend];
      assert.equal(binding.provider, route);
      const listed = listCatalogModelsForBackend(profiles, principal, backend).map(m => m.id);
      assert.ok(listed.includes(`${route}/${binding.model}`), 'the default is selectable for this backend');
      for (const model of listed) validateBackendModel(content, backend, model);
      assert.deepEqual(profiles.backendEnv(host, backend), {});
    }
    assert.deepEqual(resolved, [], 'no provider keys resolved while preparing backend env');
  });
}

test('editing a normalized Claude template preserves legacy panel edits and rejects unsafe changes atomically', async t => {
  const { profiles, principal, host, dispatchContent } = fixture(t);
  const { profile_id, digest, content } = profiles.create(principal, { name: 'team-endpoint', content: TEMPLATES.claude });
  await profiles.assign(principal, host, profile_id);
  const edit = JSON.parse(profileEditorText(content));
  assert.deepEqual(content.backends, {}, 'formatting must not mutate the canonical profile');
  assert.equal(profiles.update(principal, profile_id, { content: edit }).digest, digest, 'empty env does not change the profile');

  edit.backends.claude.env.ANTHROPIC_MODEL = 'panel-model';
  const updated = profiles.update(principal, profile_id, { content: edit });
  assert.notEqual(updated.digest, digest);
  const execution = await dispatchContent();
  assert.equal(execution.backends.claude.env.ANTHROPIC_MODEL, 'panel-model');
  assert.deepEqual(execution.model_config, content.model_config);
  assert.deepEqual(JSON.parse(profileEditorText(updated.content)), updated.content, 'reopening preserves the saved override');

  edit.backends.claude.env.PATH = '/tmp/evil';
  assert.throws(() => profiles.update(principal, profile_id, { content: edit }), { code: 'invalid-profile-variable' });
  assert.equal(profiles.get(principal, profile_id).digest, updated.digest);
});
