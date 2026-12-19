// Round-5 Batch I2 (#237): Synchronous stale snapshot invalidation & refreshSeq fencing in ProfileService.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostState, Store, StudioError, now } from '../store.mjs';
import { DOCUMENT_FORMAT, ProfileService } from './profile-service.mjs';

function makeFixture(t, { onCatalogChange, onChange } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'as-r5-i2-prof-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const values = new Map();
  const gates = new Map();
  const credentials = {
    async resolve(ref) {
      const gate = gates.get(ref);
      if (gate) {
        gate.entered.resolve();
        await gate.release.promise;
      }
      return values.has(ref) ? { value: values.get(ref), source: 'test' } : undefined;
    },
    async describe(ref) { return { configured: values.has(ref), writable: true }; },
  };
  const profiles = new ProfileService({ store, credentials: () => credentials, onCatalogChange, onChange });
  const seedHost = (host_id, name = host_id) => {
    const at = now();
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,docker_ready,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,1,?,?)`,
    ).run(host_id, store.principal, name, 'ssh', name, '[]', HostState.ready, 1, at, at);
  };
  return { store, profiles, values, gates, seedHost };
}

const isCode = expected => err => err instanceof StudioError && err.code === expected;

describe('R5 Batch I2 (#237): ProfileService synchronous stale snapshot invalidation', () => {
  it('assign() deletes prior profile snapshot synchronously before awaiting refresh()', async t => {
    const catalogEvents = [];
    const { store, profiles, values, gates, seedHost } = makeFixture(t, {
      onCatalogChange: protocols => catalogEvents.push([...protocols].sort()),
    });
    seedHost('h-1', 'box-1');
    values.set('AGENT_STUDIO_TOK_A', 'secret-a');
    values.set('AGENT_STUDIO_TOK_B', 'secret-b');

    const profA = profiles.create(store.principal, {
      name: 'prof-a',
      content: {
        backends: { claude: { env: { ANTHROPIC_MODEL: 'model-a' }, credentials: { ANTHROPIC_AUTH_TOKEN: 'AGENT_STUDIO_TOK_A' } } },
        git: { hosts: ['git-a.example.com'], credentials: { token: 'AGENT_STUDIO_TOK_A' } },
        model_config: { providers: { anth: { api: 'anthropic-messages', baseURL: 'https://a.example.com', models: ['claude-a'] } } },
      },
    });
    const profB = profiles.create(store.principal, {
      name: 'prof-b',
      content: {
        backends: { claude: { env: { ANTHROPIC_MODEL: 'model-b' }, credentials: { ANTHROPIC_AUTH_TOKEN: 'AGENT_STUDIO_TOK_B' } } },
        git: { hosts: ['git-b.example.com'], credentials: { token: 'AGENT_STUDIO_TOK_B' } },
        model_config: { providers: { oai: { api: 'openai-responses', baseURL: 'https://b.example.com', models: ['gpt-b'] } } },
      },
    });

    await profiles.assign(store.principal, 'h-1', profA.profile_id);
    assert.equal(profiles.backendEnv('h-1', 'claude').ANTHROPIC_MODEL, 'model-a');
    assert.equal(profiles.gitCredentials('h-1')[0].host, 'git-a.example.com');

    // Pause async credential resolution for Profile B so we observe the window before refresh() completes.
    const gateB = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    gates.set('AGENT_STUDIO_TOK_B', gateB);
    catalogEvents.length = 0;

    const assignP = profiles.assign(store.principal, 'h-1', profB.profile_id);
    await gateB.entered.promise;

    // Synchronously invalidated: must fail closed with profile-not-ready rather than serving Profile A's secrets/env.
    assert.throws(() => profiles.backendEnv('h-1', 'claude'), isCode('profile-not-ready'));
    assert.throws(() => profiles.gitCredentials('h-1'), isCode('profile-not-ready'));
    assert.deepEqual(catalogEvents, [['anthropic-messages', 'openai-responses']]);

    gateB.release.resolve();
    gates.delete('AGENT_STUDIO_TOK_B');
    await assignP;
    assert.equal(profiles.backendEnv('h-1', 'claude').ANTHROPIC_MODEL, 'model-b');
    assert.equal(profiles.gitCredentials('h-1')[0].host, 'git-b.example.com');

    // Clearing assignment synchronously removes snapshot and emits catalog notification once.
    catalogEvents.length = 0;
    await profiles.assign(store.principal, 'h-1', null);
    assert.deepEqual(profiles.backendEnv('h-1', 'claude'), {});
    assert.deepEqual(catalogEvents, [['openai-responses']]);
  });

  it('update() synchronously invalidates bound host snapshots and fences in-flight refresh()', async t => {
    const { store, profiles, values, gates, seedHost } = makeFixture(t);
    seedHost('h-1', 'box-1');
    seedHost('h-2', 'box-2');
    values.set('AGENT_STUDIO_UPD', 'tok-v1');

    const prof = profiles.create(store.principal, {
      name: 'shared-prof',
      content: {
        backends: { claude: { env: { ANTHROPIC_MODEL: 'v1' }, credentials: { ANTHROPIC_AUTH_TOKEN: 'AGENT_STUDIO_UPD' } } },
      },
    });
    await profiles.assign(store.principal, 'h-1', prof.profile_id);
    await profiles.assign(store.principal, 'h-2', prof.profile_id);
    assert.equal(profiles.backendEnv('h-1', 'claude').ANTHROPIC_MODEL, 'v1');
    assert.equal(profiles.backendEnv('h-2', 'claude').ANTHROPIC_MODEL, 'v1');

    // Start an in-flight refresh for h-1 reading v1 while update() commits v2.
    const gate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    gates.set('AGENT_STUDIO_UPD', gate);
    const staleRefreshP = profiles.refresh('h-1');
    await gate.entered.promise;

    profiles.update(store.principal, prof.profile_id, {
      content: { backends: { claude: { env: { ANTHROPIC_MODEL: 'v2' } } } },
    });

    // Both bound hosts must fail closed immediately (no stale v1 snapshot).
    assert.throws(() => profiles.backendEnv('h-1', 'claude'), isCode('profile-not-ready'));
    assert.throws(() => profiles.backendEnv('h-2', 'claude'), isCode('profile-not-ready'));

    // Releasing the in-flight v1 refresh must NOT repopulate h-1 with stale v1 data.
    gate.release.resolve();
    gates.delete('AGENT_STUDIO_UPD');
    await staleRefreshP;
    assert.throws(() => profiles.backendEnv('h-1', 'claude'), isCode('profile-not-ready'));

    await profiles.refreshAll();
    assert.deepEqual(profiles.backendEnv('h-1', 'claude'), { ANTHROPIC_MODEL: 'v2' });
    assert.deepEqual(profiles.backendEnv('h-2', 'claude'), { ANTHROPIC_MODEL: 'v2' });
  });

  it('import() synchronously invalidates hosts bound to updated profiles while keeping unchanged profiles intact', async t => {
    const { store, profiles, seedHost } = makeFixture(t);
    seedHost('h-1', 'box-1');
    seedHost('h-2', 'box-2');

    const p1 = profiles.create(store.principal, {
      name: 'p-change',
      content: { backends: { claude: { env: { ANTHROPIC_MODEL: 'old-m' } } } },
    });
    const p2 = profiles.create(store.principal, {
      name: 'p-keep',
      content: { backends: { claude: { env: { ANTHROPIC_MODEL: 'stay-m' } } } },
    });
    await profiles.assign(store.principal, 'h-1', p1.profile_id);
    await profiles.assign(store.principal, 'h-2', p2.profile_id);

    profiles.import(store.principal, {
      format: DOCUMENT_FORMAT,
      profiles: [
        { name: 'p-change', content: { backends: { claude: { env: { ANTHROPIC_MODEL: 'new-m' } } } } },
        { name: 'p-keep', content: { backends: { claude: { env: { ANTHROPIC_MODEL: 'stay-m' } } } } },
      ],
    });

    assert.throws(() => profiles.backendEnv('h-1', 'claude'), isCode('profile-not-ready'));
    assert.deepEqual(profiles.backendEnv('h-2', 'claude'), { ANTHROPIC_MODEL: 'stay-m' });

    await profiles.refresh('h-1');
    assert.deepEqual(profiles.backendEnv('h-1', 'claude'), { ANTHROPIC_MODEL: 'new-m' });
  });

  it('refresh() deletes stale snapshot before awaiting #buildSnapshot when DB digest differs', async t => {
    const { store, profiles, values, gates, seedHost } = makeFixture(t);
    seedHost('h-oob', 'box-oob');
    values.set('AGENT_STUDIO_OOB', 'secret-oob');

    const p = profiles.create(store.principal, {
      name: 'oob',
      content: { backends: { claude: { env: { ANTHROPIC_MODEL: 'before-oob' } } } },
    });
    await profiles.assign(store.principal, 'h-oob', p.profile_id);
    assert.equal(profiles.backendEnv('h-oob', 'claude').ANTHROPIC_MODEL, 'before-oob');

    // Simulate out-of-band DB update changing content_json and digest without going through update().
    const nextContent = {
      backends: { claude: { env: { ANTHROPIC_MODEL: 'after-oob' }, credentials: { ANTHROPIC_AUTH_TOKEN: 'AGENT_STUDIO_OOB' } } },
    };
    store.db.prepare('UPDATE environment_profiles SET content_json=?,digest=? WHERE profile_id=?')
      .run(JSON.stringify(nextContent), 'f'.repeat(64), p.profile_id);

    const gate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    gates.set('AGENT_STUDIO_OOB', gate);
    const refP = profiles.refresh('h-oob');
    await gate.entered.promise;

    assert.throws(() => profiles.backendEnv('h-oob', 'claude'), isCode('profile-not-ready'));

    gate.release.resolve();
    gates.delete('AGENT_STUDIO_OOB');
    await refP;
    assert.deepEqual(profiles.backendEnv('h-oob', 'claude'), {
      ANTHROPIC_MODEL: 'after-oob',
      ANTHROPIC_AUTH_TOKEN: 'secret-oob',
    });
  });
});
