// M4 Part 1 control-plane tests: Profile `forge` schema, SSRF/secret guards, credential resolution, backup verify, and DaemonClient.forgeRequest.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { normalizeContent } from './schema.mjs';
import { collectCredentialRefs, resolveAllProfileSecrets } from './profile-helpers.mjs';
import { ProfileService } from './profile-service.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { backupState, verifyBackup } from '../cli/state.mjs';

describe('M4 Part 1: Profile forge schema & security guards', () => {
  it('normalizes valid GitHub and self-hosted GitLab forge host specs and collects credential refs', async () => {
    const normalized = normalizeContent({
      forge: {
        hosts: {
          'GitHub.com:443': {
            provider: 'github',
            token_ref: 'AGENT_STUDIO_GH_RO',
            api_route: 'host_egress',
            trusted_reviewers: ['Alice', 'coderabbitai[bot]', 'alice'],
          },
          'gitlab.internal.corp': {
            provider: 'gitlab',
            api_base: 'https://gitlab.internal.corp/',
            token_ref: 'AGENT_STUDIO_GL_RO',
            trusted_reviewers: ['bob'],
          },
        },
      },
    });
    assert.deepEqual(normalized.forge.hosts['github.com'], {
      provider: 'github',
      token_ref: 'AGENT_STUDIO_GH_RO',
      api_route: 'host_egress',
      trusted_reviewers: ['alice', 'coderabbitai[bot]'],
    });
    assert.equal(normalized.forge.hosts['gitlab.internal.corp'].api_base, 'https://gitlab.internal.corp');

    const refs = collectCredentialRefs(normalized);
    assert.deepEqual(refs.map(r => r.ref).sort(), ['AGENT_STUDIO_GH_RO', 'AGENT_STUDIO_GL_RO']);

    const secrets = await resolveAllProfileSecrets({
      async resolve(ref) { return { value: `val:${ref}` }; },
    }, normalized);
    assert.deepEqual(secrets, {
      AGENT_STUDIO_GH_RO: 'val:AGENT_STUDIO_GH_RO',
      AGENT_STUDIO_GL_RO: 'val:AGENT_STUDIO_GL_RO',
    });
  });

  it('rejects plaintext embedded credentials, loopback/metadata SSRF hosts, invalid providers, and bad logins', () => {
    assert.throws(() => normalizeContent({
      forge: { hosts: { 'github.com': { provider: 'github', api_base: 'https://user:secret@api.github.com' } } },
    }), { code: 'secret-in-plain-value' });

    assert.throws(() => normalizeContent({
      forge: { hosts: { '127.0.0.1': { provider: 'github' } } },
    }), { code: 'invalid-profile' });

    assert.throws(() => normalizeContent({
      forge: { hosts: { '10.0.0.5': { provider: 'github' } } },
    }), { code: 'invalid-profile' });

    assert.throws(() => normalizeContent({
      forge: { hosts: { '169.254.169.254': { provider: 'gitlab' } } },
    }), { code: 'invalid-profile' });

    assert.throws(() => normalizeContent({
      forge: { hosts: { 'github.com': { provider: 'github', token_ref: 'ghp_plaintext_token' } } },
    }), { code: 'invalid-credential-ref' });

    assert.throws(() => normalizeContent({
      forge: { hosts: { 'github.com': { provider: 'github', trusted_reviewers: ['bad user!'] } } },
    }), { code: 'invalid-profile' });

    // Private RFC1918 IP is allowed for self-hosted GitLab (must still pass EgressGateway rules at runtime).
    const selfHosted = normalizeContent({
      forge: { hosts: { '10.20.30.40:8443': { provider: 'gitlab', api_base: 'https://10.20.30.40:8443' } } },
    });
    assert.equal(selfHosted.forge.hosts['10.20.30.40:8443'].provider, 'gitlab');
  });

  it('passes state backupState + verifyBackup cleanly when a Profile contains forge configuration', () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-m4-backup-'));
    const backupDir = join(dir, 'backup');
    const store = new Store(dir);
    try {
      const profiles = new ProfileService({ store });
      profiles.apply(store.principal, {
        name: 'forge-prof',
        content: {
          forge: {
            hosts: {
              'github.com': { provider: 'github', token_ref: 'AGENT_STUDIO_GH_RO', trusted_reviewers: ['alice'] },
            },
          },
        },
      });
      backupState({ state: dir, out: backupDir });
      const verified = verifyBackup(backupDir);
      assert.deepEqual(verified.incompatible_profiles, []);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('M4 Part 1: DaemonClient.forgeRequest typed error propagation', () => {
  it('round-trips forge.request and maps structured forge_code RPC errors onto StudioError.code', async () => {
    const toDaemon = new PassThrough();
    const fromDaemon = new PassThrough();
    const client = new DaemonClient({ input: fromDaemon, output: toDaemon, close: () => {} });
    const seen = [];
    toDaemon.on('data', chunk => {
      for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
        const req = JSON.parse(line);
        seen.push(req);
        if (req.params.path === '/repos/org/repo/pulls/1') {
          fromDaemon.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { status: 200, etag: '"e1"', body: '{"number":1}' } })}\n`);
        } else {
          fromDaemon.write(`${JSON.stringify({
            jsonrpc: '2.0', id: req.id,
            error: { code: -32025, message: 'forge-path-not-allowed: denied', data: { forge_code: 'forge-path-not-allowed' } },
          })}\n`);
        }
      }
    });
    try {
      const ok = await client.forgeRequest({ provider: 'github', host: 'github.com', path: '/repos/org/repo/pulls/1' });
      assert.equal(ok.status, 200);
      assert.equal(ok.etag, '"e1"');
      assert.equal(seen[0].method, 'forge.request');

      await assert.rejects(
        () => client.forgeRequest({ provider: 'github', host: 'github.com', path: '/user' }),
        err => {
          assert.equal(err.code, 'forge-path-not-allowed');
          assert.equal(err.forgeCode, 'forge-path-not-allowed');
          return true;
        },
      );
    } finally {
      client.close();
    }
  });
});
