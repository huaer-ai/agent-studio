// Regression tests for ProfileService private registry credential binding (PR #3 review P1).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostState, Store, now } from '../store.mjs';
import { ProfileService } from './profile-service.mjs';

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
