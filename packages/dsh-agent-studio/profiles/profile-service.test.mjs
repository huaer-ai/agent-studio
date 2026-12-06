// Regression tests for ProfileService private registry credential binding (PR #3 review P1).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostState, Store, now } from '../store.mjs';
import { ProfileService } from './profile-service.mjs';
import { normalizeContent, pluginAssetName } from './schema.mjs';

function makeFixture(secretMap = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'as-profile-test-'));
  const store = new Store(dir);
  const resolvedRefs = [];
  const credentials = () => ({
    async describe(ref) { return { configured: Object.hasOwn(secretMap, ref) }; },
    async resolve(ref) {
      resolvedRefs.push(ref);
      return Object.hasOwn(secretMap, ref) ? { value: secretMap[ref] } : undefined;
    },
  });
  const profiles = new ProfileService({ store, credentials });
  const hostId = 'host-test-1';
  const at = now();
  store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,docker_ready,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,1,?,?)`).run(hostId, store.principal, 'box-a', 'ssh', 'box-a', '[]', HostState.ready, 1, at, at);
  return {
    store,
    profiles,
    hostId,
    resolvedRefs,
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('ProfileService.resolveRegistryAuth registry host binding', () => {
  it('refuses sending Registry A credentials when workspace.create overrides image to Registry B or Docker Hub', async () => {
    const fx = makeFixture({ AGENT_STUDIO_REG_A: 'bot-a:secret-a-password' });
    try {
      const prof = fx.profiles.create(fx.store.principal, {
        name: 'reg-a-profile',
        content: {
          sandbox_spec: {
            image: 'registry-a.internal/team/sandbox:v1',
            registry_credential_ref: 'AGENT_STUDIO_REG_A',
          },
        },
      });
      await fx.profiles.assign(fx.store.principal, fx.hostId, prof.profile_id);
      fx.resolvedRefs.length = 0;

      // Override to Registry B -> MUST NOT resolve or send Registry A credentials.
      const authB = await fx.profiles.resolveRegistryAuth(fx.store.principal, fx.hostId, 'registry-b.internal/other/img:v2');
      assert.equal(authB, undefined);
      assert.deepEqual(fx.resolvedRefs, []);

      // Override to unqualified Docker Hub image -> MUST NOT send Registry A credentials.
      const authHub = await fx.profiles.resolveRegistryAuth(fx.store.principal, fx.hostId, 'ubuntu:24.04');
      assert.equal(authHub, undefined);
      assert.deepEqual(fx.resolvedRefs, []);

      // Override to same Registry A with explicit :443 -> same-origin matches, AND server preserves target's Docker CLI lookup key (:443 + case).
      const authA = await fx.profiles.resolveRegistryAuth(fx.store.principal, fx.hostId, 'REGISTRY-A.INTERNAL:443/team/other:v2');
      assert.deepEqual(authA, {
        server: 'REGISTRY-A.INTERNAL:443',
        username: 'bot-a',
        password: 'secret-a-password',
      });

      // Lowercase :443 explicit port preserves exact non-Hub lookup key `registry-a.internal:443`.
      const authAPort = await fx.profiles.resolveRegistryAuth(fx.store.principal, fx.hostId, 'registry-a.internal:443/team/other:v2');
      assert.deepEqual(authAPort, {
        server: 'registry-a.internal:443',
        username: 'bot-a',
        password: 'secret-a-password',
      });
    } finally {
      fx.cleanup();
    }
  });

  it('treats single-label uppercase domain as a private registry per Docker reference rules and refuses unparseable refs', async () => {
    const fx = makeFixture({ AGENT_STUDIO_UPPER_REG: 'bot-u:secret-u' });
    try {
      const prof = fx.profiles.create(fx.store.principal, {
        name: 'upper-reg-profile',
        content: {
          sandbox_spec: {
            image: 'MyRegistry/team/sandbox:v1',
            registry_credential_ref: 'AGENT_STUDIO_UPPER_REG',
          },
        },
      });
      await fx.profiles.assign(fx.store.principal, fx.hostId, prof.profile_id);
      fx.resolvedRefs.length = 0;

      // Docker Hub override MUST NOT match MyRegistry (and credential resolver MUST NEVER be called).
      assert.equal(await fx.profiles.resolveRegistryAuth(fx.store.principal, fx.hostId, 'ubuntu:24.04'), undefined);
      assert.equal(await fx.profiles.resolveRegistryAuth(fx.store.principal, fx.hostId, 'docker.io/library/ubuntu:24.04'), undefined);
      // Malformed/unparseable image refs MUST refuse credential resolution.
      assert.equal(await fx.profiles.resolveRegistryAuth(fx.store.principal, fx.hostId, 'https://MyRegistry/team/sandbox:v1'), undefined);
      assert.equal(await fx.profiles.resolveRegistryAuth(fx.store.principal, fx.hostId, 'MyRegistry:99999/team/sandbox:v1'), undefined);
      assert.deepEqual(fx.resolvedRefs, []);

      // Matching MyRegistry target DOES resolve credentials under the exact Docker lookup key.
      const matched = await fx.profiles.resolveRegistryAuth(fx.store.principal, fx.hostId, 'MyRegistry/other/img:v2');
      assert.deepEqual(matched, { server: 'MyRegistry', username: 'bot-u', password: 'secret-u' });
    } finally {
      fx.cleanup();
    }
  });

  it('preserves mixed-case explicit Hub domain (Docker.IO) as exact Docker CLI authKey while matching Hub origin', async () => {
    const fx = makeFixture({ AGENT_STUDIO_HUB: 'hubuser:hubpass' });
    try {
      const prof = fx.profiles.create(fx.store.principal, {
        name: 'hub-profile',
        content: {
          sandbox_spec: {
            image: 'docker.io/team/base:v1',
            registry_credential_ref: 'AGENT_STUDIO_HUB',
          },
        },
      });
      await fx.profiles.assign(fx.store.principal, fx.hostId, prof.profile_id);

      // Exact lowercase docker.io -> Hub default key registry-1.docker.io.
      const lower = await fx.profiles.resolveRegistryAuth(fx.store.principal, fx.hostId, 'docker.io/team/private:v1');
      assert.deepEqual(lower, { server: 'registry-1.docker.io', username: 'hubuser', password: 'hubpass' });

      // Mixed-case explicit Hub domains pass same-origin check AND keep verbatim lookup key per Docker CLI.
      const mixed = await fx.profiles.resolveRegistryAuth(fx.store.principal, fx.hostId, 'Docker.IO/team/private:v1');
      assert.deepEqual(mixed, { server: 'Docker.IO', username: 'hubuser', password: 'hubpass' });

      const upperIndex = await fx.profiles.resolveRegistryAuth(fx.store.principal, fx.hostId, 'INDEX.DOCKER.IO/team/private:v1');
      assert.deepEqual(upperIndex, { server: 'INDEX.DOCKER.IO', username: 'hubuser', password: 'hubpass' });
    } finally {
      fx.cleanup();
    }
  });

  it('honors explicit registry_server port binding and rejects unbound registry_credential_ref', async () => {
    const fx = makeFixture({ AGENT_STUDIO_REG_PORT: 'ci:port-pass' });
    try {
      assert.throws(
        () => fx.profiles.create(fx.store.principal, {
          name: 'unbound-reg',
          content: { sandbox_spec: { registry_credential_ref: 'AGENT_STUDIO_REG_PORT' } },
        }),
        err => err.code === 'invalid-profile',
      );

      const prof = fx.profiles.create(fx.store.principal, {
        name: 'port-bound',
        content: {
          sandbox_spec: {
            registry_server: 'https://registry-a.internal:5000/',
            registry_credential_ref: 'AGENT_STUDIO_REG_PORT',
          },
        },
      });
      await fx.profiles.assign(fx.store.principal, fx.hostId, prof.profile_id);

      const wrongPort = await fx.profiles.resolveRegistryAuth(fx.store.principal, fx.hostId, 'registry-a.internal/team/img:v1');
      assert.equal(wrongPort, undefined);

      const rightPort = await fx.profiles.resolveRegistryAuth(fx.store.principal, fx.hostId, 'registry-a.internal:5000/team/img:v1');
      assert.deepEqual(rightPort, { server: 'registry-a.internal:5000', username: 'ci', password: 'port-pass' });
    } finally {
      fx.cleanup();
    }
  });
});

describe('Profile schema plugin collision & source URL normalization (review #6203336406)', () => {
  it('rejects colliding normalized plugin names and names both entries', () => {
    assert.throws(
      () => normalizeContent({
        plugins: [
          { name: 'TeamTools', source_kind: 'github', repo: 'org/repo-a' },
          { name: 'teamtools', source_kind: 'github', repo: 'org/repo-b' },
        ],
      }),
      err => err.code === 'invalid-profile' && err.message.includes('TeamTools') && err.message.includes('teamtools'),
    );
    assert.throws(
      () => normalizeContent({
        plugins: [
          { name: 'foo/bar', source_kind: 'github', repo: 'org/repo-a' },
          { name: 'foo_bar', source_kind: 'github', repo: 'org/repo-b' },
        ],
      }),
      err => err.code === 'invalid-profile' && err.message.includes('foo/bar') && err.message.includes('foo_bar'),
    );
  });

  it('normalizes valid github/gitlab https source URLs into canonical host and repo', () => {
    const norm = normalizeContent({
      plugins: [
        { name: 'editor-tools', backend: 'opencode', source_kind: 'github', source: 'https://github.com/review-fixture/editor.git' },
        { name: 'gl-editor', backend: 'opencode', source_kind: 'gitlab', source: 'https://gitlab.corp.internal:8443/group/sub/editor/' },
      ],
    });
    assert.equal(norm.plugins[0].host, 'github.com');
    assert.equal(norm.plugins[0].repo, 'review-fixture/editor');
    assert.equal(norm.plugins[1].host, 'gitlab.corp.internal:8443');
    assert.equal(norm.plugins[1].repo, 'group/sub/editor');
  });

  it('rejects unsupported github/gitlab source URLs, conflicts, and empty git source', () => {
    for (const bad of [
      { name: 'p-ssh', source_kind: 'github', source: 'ssh://git@github.com/org/repo.git' },
      { name: 'p-http', source_kind: 'gitlab', source: 'http://gitlab.com/org/repo.git' },
      { name: 'p-scp', source_kind: 'github', source: 'git@github.com:org/repo.git' },
      { name: 'p-gh-web', source_kind: 'github', source: 'https://github.com/org/repo/tree/main' },
      { name: 'p-gl-web', source_kind: 'gitlab', source: 'https://gitlab.com/group/repo/-/tree/main' },
      { name: 'p-dot', source_kind: 'github', source: 'https://github.com/org/../repo.git' },
      { name: 'p-pct', source_kind: 'github', source: 'https://github.com/org/%2e%2e/repo.git' },
      { name: 'p-host-conflict', source_kind: 'gitlab', host: 'gitlab.a.internal', source: 'https://gitlab.b.internal/org/repo.git' },
      { name: 'p-port-conflict', source_kind: 'gitlab', host: 'gitlab.corp.internal:8443', source: 'https://gitlab.corp.internal/org/repo.git' },
      { name: 'p-repo-conflict', source_kind: 'github', repo: 'org/a', source: 'https://github.com/org/b.git' },
      { name: 'p-git-empty', source_kind: 'git' },
    ]) {
      assert.throws(
        () => normalizeContent({ plugins: [bad] }),
        err => err.code === 'invalid-profile',
        `expected invalid-profile for ${JSON.stringify(bad)}`,
      );
    }
    assert.throws(
      () => normalizeContent({ plugins: [{ name: 'p-cred', source_kind: 'github', source: 'https://user:pass@github.com/org/repo.git' }] }),
      err => err.code === 'secret-in-plain-value',
    );
  });

  it('allows distinct npm packages without checkout dir collision, normalizes :443, keeps Unicode folding aligned, and round-trips >300-char GitLab repos (review #6203550992)', () => {
    // 1. npm plugins do not materialize checkout directories -> @acme/editor & acme_editor both allowed.
    const npmNorm = normalizeContent({
      plugins: [
        { name: '@acme/editor', backend: 'opencode', source_kind: 'npm' },
        { name: 'acme_editor', backend: 'opencode', source_kind: 'npm' },
      ],
    });
    assert.deepEqual(npmNorm.plugins.map(p => p.name), ['@acme/editor', 'acme_editor']);

    // 2. Default HTTPS port :443 matches identically across explicit host and source URL; :8443 preserved.
    const p443 = normalizeContent({
      plugins: [
        { name: 'gl-443', source_kind: 'gitlab', host: 'gitlab.corp.internal:443', source: 'https://gitlab.corp.internal:443/group/sub/editor.git' },
        { name: 'gl-8443', source_kind: 'gitlab', host: 'gitlab.corp.internal:8443', source: 'https://gitlab.corp.internal:8443/group/sub/other.git' },
      ],
    });
    assert.equal(p443.plugins[0].host, 'gitlab.corp.internal');
    assert.equal(p443.plugins[1].host, 'gitlab.corp.internal:8443');
    assert.deepEqual(normalizeContent(p443), p443);

    // 3. Unicode ASCII-only folding matches Go syncer.safeAssetName identically (İdea -> dea, idea -> idea).
    assert.equal(pluginAssetName('İdea'), 'dea');
    assert.equal(pluginAssetName('idea'), 'idea');
    const uniOk = normalizeContent({
      plugins: [
        { name: 'İdea', source_kind: 'github', repo: 'org/repo-a' },
        { name: 'idea', source_kind: 'github', repo: 'org/repo-b' },
      ],
    });
    assert.equal(uniOk.plugins.length, 2);
    assert.throws(
      () => normalizeContent({
        plugins: [
          { name: 'İdea', source_kind: 'github', repo: 'org/repo-a' },
          { name: 'dea', source_kind: 'github', repo: 'org/repo-b' },
        ],
      }),
      err => err.code === 'invalid-profile' && err.message.includes('İdea') && err.message.includes('dea'),
    );

    // 4. Long (>300 char, <=512 char) multi-level GitLab source URL persists a repo that round-trips on update & export/import.
    const longRepo = Array.from({ length: 10 }, (_, i) => `group-segment-${String(i).padStart(2, '0')}-aaaaaaaaaaaaaaa`).join('/');
    assert.ok(longRepo.length > 310 && longRepo.length < 400);
    const longSource = `https://gitlab.corp.internal/${longRepo}.git`;
    assert.ok(longSource.length < 512);
    const fx = makeFixture();
    try {
      const created = fx.profiles.create(fx.store.principal, {
        name: 'long-gitlab',
        content: {
          plugins: [{ name: 'deep-gl', backend: 'opencode', source_kind: 'gitlab', source: longSource }],
        },
      });
      assert.equal(created.content.plugins[0].repo, longRepo);
      const updated = fx.profiles.update(fx.store.principal, created.profile_id, {
        content: { ...created.content, env: { FOO: 'bar' } },
      });
      assert.equal(updated.content.plugins[0].repo, longRepo);
      const exported = fx.profiles.exportDocument(fx.store.principal);
      const preview = fx.profiles.import(fx.store.principal, exported, { dryRun: true });
      assert.equal(preview.results[0].name, 'long-gitlab');
      assert.equal(preview.results[0].action, 'unchanged');

      // Re-importing into a brand-new central store MUST also succeed verbatim.
      const fx2 = makeFixture();
      try {
        const imported = fx2.profiles.import(fx2.store.principal, exported);
        assert.equal(imported.results[0].action, 'created');
        const loaded = fx2.profiles.get(fx2.store.principal, imported.results[0].profile_id);
        assert.equal(loaded.content.plugins[0].repo, longRepo);
      } finally {
        fx2.cleanup();
      }
    } finally {
      fx.cleanup();
    }
  });

  it('rejects codex bound to openai-completions and legacy sse MCP transport (review #6204583341)', () => {
    const fx = makeFixture();
    try {
      assert.throws(() => fx.profiles.create(fx.store.principal, {
        name: 'bad-codex-chat',
        content: {
          model_config: {
            providers: { chat: { api: 'openai-completions', baseURL: 'https://api.example.com/v1', models: ['m1'] } },
            backend_bindings: { codex: { provider: 'chat', model: 'm1' } },
          },
        },
      }), err => err.code === 'incompatible-backend-protocol');

      assert.throws(() => fx.profiles.create(fx.store.principal, {
        name: 'bad-codex-sse',
        content: {
          mcp_servers: { legacy: { transport: 'sse', url: 'https://mcp.example.com/sse', backends: ['codex'] } },
        },
      }), err => err.code === 'incompatible-backend-protocol');

      // Valid: sse scoped to claude-code alongside codex on openai-responses!
      const ok = fx.profiles.create(fx.store.principal, {
        name: 'valid-split-mcp',
        content: {
          model_config: {
            providers: {
              openai: { api: 'openai-responses', baseURL: 'https://models.example.com/openai', models: ['gpt-5-codex'] },
              chat: { api: 'openai-completions', baseURL: 'https://models.example.com/chat', models: ['deepseek-chat'] },
            },
            backend_bindings: {
              codex: { provider: 'openai', model: 'gpt-5-codex' },
              opencode: { provider: 'chat', model: 'deepseek-chat' },
            },
          },
          mcp_servers: {
            legacy: { transport: 'sse', url: 'https://mcp.example.com/sse', backends: ['claude-code'] },
            docs: { transport: 'http', url: 'https://mcp.example.com/docs', backends: ['codex'] },
          },
        },
      });
      assert.equal(ok.name, 'valid-split-mcp');
    } finally {
      fx.cleanup();
    }
  });
});
