import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { DOCUMENT_FORMAT, ProfileService } from './profile-service.mjs';
import { listCatalogModelsForBackend } from '../cli/plugin-helpers.mjs';

const anthropic = 'anthropic-messages', openai = 'openai-responses';
const profile = (api, model) => ({ model_config: { providers: { route: {
  api, baseURL: 'https://example.test', models: [model],
} } } });

test('catalog notifications publish committed create/apply/update/import/remove, not dry runs, unrelated edits or failed writes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-profile-catalog-'));
  const store = new Store(dir), p = store.principal;
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const events = [];
  const profiles = new ProfileService({ store, onCatalogChange(protocols) {
    assert.equal(store.db.isTransaction, false, 'after commit, not while other clients still see the old catalog');
    events.push({ protocols: [...protocols].sort(), listed: listCatalogModelsForBackend(profiles, p, 'opencode').map(m => m.id).sort() });
  } });
  const seen = (protocols, ...models) => assert.deepEqual(events.splice(0), [{ protocols, listed: models.map(m => `route/${m}`) }]);
  const a = profile(anthropic, 'a'), b = profile(openai, 'b');
  const { profile_id: id } = profiles.apply(p, { name: 'first', content: a });
  seen([anthropic], 'a');
  profiles.apply(p, { name: 'first', content: a });
  profiles.update(p, id, { name: 'renamed', content: { ...a, backends: { codex: { env: { LANG: 'en_US' } } } } });
  assert.throws(() => profiles.create(p, { name: 'renamed', content: b }), { code: 'profile-exists' });
  assert.deepEqual(events, []);
  profiles.apply(p, { name: 'renamed', content: b });
  seen([anthropic, openai], 'b');
  const doc = { format: DOCUMENT_FORMAT, profiles: [{ name: 'renamed', content: a }, { name: 'second', content: profile(anthropic, 'a2') }] };
  profiles.import(p, doc, { dryRun: true });
  assert.throws(() => profiles.import(p, { ...doc, profiles: [doc.profiles[0], doc.profiles[0]] }), { code: 'duplicate-profile-name' });
  assert.deepEqual(events, []);
  profiles.import(p, doc); seen([anthropic, openai], 'a', 'a2');
  profiles.import(p, doc); assert.deepEqual(events, []);
  profiles.remove(p, id); seen([anthropic], 'a2');
});
