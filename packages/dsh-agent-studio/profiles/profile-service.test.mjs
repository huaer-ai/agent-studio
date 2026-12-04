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

      // Override to same Registry A (case and :443 normalized) -> sends Registry A credentials strictly for registry-a.internal.
      const authA = await fx.profiles.resolveRegistryAuth(fx.store.principal, fx.hostId, 'REGISTRY-A.INTERNAL:443/team/other:v2');
      assert.deepEqual(authA, {
        server: 'registry-a.internal',
        username: 'bot-a',
        password: 'secret-a-password',
      });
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
