// Regression tests for Round-4 Batch H3 (#230): ProfileService.refresh() catalog notification on unassigned host
// and schema.mjs checkPlainHeaders / normalizeGit hardening.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostState, Store, StudioError, now } from '../store.mjs';
import { ProfileService } from './profile-service.mjs';
import { LIMITS, normalizeContent } from './schema.mjs';

function makeFixture(t, { onCatalogChange } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'as-r4-h3-prof-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const profiles = new ProfileService({ store, credentials: () => undefined, onCatalogChange });
  const at = now();
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,docker_ready,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,1,?,?)`,
  ).run('host-1', store.principal, 'box-1', 'ssh', 'box-1', '[]', HostState.ready, 1, at, at);
  return { store, profiles };
}

describe('R4 Batch H3 (#230): ProfileService.refresh() emits onCatalogChange when dropping unassigned host', () => {
  it('notifies catalog protocols once when refresh() observes a previously bound host is now unassigned', async t => {
    const events = [];
    const { store, profiles } = makeFixture(t, { onCatalogChange: protocols => events.push([...protocols].sort()) });

    const prof = profiles.create(store.principal, {
      name: 'multi-proto',
      content: {
        model_config: {
          providers: {
            anth: { api: 'anthropic-messages', baseURL: 'https://models.example.com/anth', models: ['claude-sonnet-4'] },
            oai: { api: 'openai-responses', baseURL: 'https://models.example.com/oai', models: ['gpt-5'] },
          },
        },
      },
    });
    await profiles.assign(store.principal, 'host-1', prof.profile_id);
    events.length = 0;

    // Simulate out-of-band unbinding in SQLite (e.g., host removal or rollback), then refresh().
    store.db.prepare('DELETE FROM host_profiles WHERE host_id=?').run('host-1');
    await profiles.refresh('host-1');
    assert.deepEqual(events, [['anthropic-messages', 'openai-responses']]);

    // Subsequent refresh() on already-dropped host must not emit a duplicate notification.
    await profiles.refresh('host-1');
    assert.deepEqual(events, [['anthropic-messages', 'openai-responses']]);

    // Normal assign(..., null) still notifies exactly once (no double emission from internal refresh()).
    await profiles.assign(store.principal, 'host-1', prof.profile_id);
    events.length = 0;
    await profiles.assign(store.principal, 'host-1', null);
    assert.deepEqual(events, [['anthropic-messages', 'openai-responses']]);
  });
});

describe('R4 Batch H3 (#230): schema.mjs checkPlainHeaders & normalizeGit hardening', () => {
  it('enforces LIMITS.variables count and rejects case-insensitive duplicate headers on providers and MCP servers', () => {
    const maxHeaders = Object.fromEntries(Array.from({ length: LIMITS.variables }, (_, i) => [`X-Custom-${i}`, `val-${i}`]));
    assert.doesNotThrow(() => normalizeContent({
      model_config: { providers: { p: { api: 'anthropic-messages', baseURL: 'https://api.example.com', headers: maxHeaders } } },
      mcp_servers: { m: { transport: 'http', url: 'https://mcp.example.com', headers: maxHeaders } },
    }));

    const tooManyHeaders = { ...maxHeaders, 'X-Overflow': '1' };
    assert.throws(() => normalizeContent({
      model_config: { providers: { p: { api: 'anthropic-messages', baseURL: 'https://api.example.com', headers: tooManyHeaders } } },
    }), err => err instanceof StudioError && err.code === 'invalid-profile');
    assert.throws(() => normalizeContent({
      mcp_servers: { m: { transport: 'http', url: 'https://mcp.example.com', headers: tooManyHeaders } },
    }), err => err instanceof StudioError && err.code === 'invalid-profile');

    const dupHeaders = { 'X-Tenant': 'acme', 'x-tenant': 'other' };
    assert.throws(() => normalizeContent({
      model_config: { providers: { p: { api: 'anthropic-messages', baseURL: 'https://api.example.com', headers: dupHeaders } } },
    }), err => err instanceof StudioError && err.code === 'invalid-profile');
    assert.throws(() => normalizeContent({
      mcp_servers: { m: { transport: 'http', url: 'https://mcp.example.com', headers: dupHeaders } },
    }), err => err instanceof StudioError && err.code === 'invalid-profile');
  });

  it('validates & canonicalizes git.hosts ports and rejects canonical duplicates', () => {
    const norm = normalizeContent({
      git: { hosts: ['github.com:443', 'git.example.com:8443'], credentials: { token: 'AGENT_STUDIO_GIT_TOKEN' } },
    });
    assert.deepEqual(norm.git.hosts, ['git.example.com:8443', 'github.com']);

    for (const badHosts of [
      ['github.com:0'],
      ['github.com:65536'],
      ['github.com:99999'],
      ['GitHub.com'],
      ['github.com', 'github.com:443'],
      ['git.example.com:08443', 'git.example.com:8443'],
    ]) {
      assert.throws(
        () => normalizeContent({ git: { hosts: badHosts, credentials: { token: 'AGENT_STUDIO_GIT_TOKEN' } } }),
        err => err instanceof StudioError && err.code === 'invalid-profile',
        `expected invalid-profile for git.hosts=${JSON.stringify(badHosts)}`,
      );
    }
  });
});
