import test from 'node:test';
import assert from 'node:assert/strict';
import { createHostProfileSyncer } from './plugin-helpers.mjs';

test('#48: first-time unreachable git plugin marks host sync failed with retryable metadata (F8/E10)', async () => {
  const audited = [];
  const syncHosts = createHostProfileSyncer({
    store: {
      principal: { kind: 'owner', id: 'o1' },
      audit: (...args) => audited.push(args),
    },
    daemons: {
      getClient: () => ({}),
      syncHostProfile: async () => ({
        synced: true,
        digest: 'd-fail',
        plugins_synced: 1,
        plugins_projected: 0,
        warnings: ['plugin never-fetched sync warning: clone failed'],
        plugin_failures: [{ name: 'never-fetched', reason: 'fetch-failed', reused_cache: false, error: 'git clone failed' }],
      }),
    },
  });

  const report = await syncHosts(['host-1'], { reconnect: true });
  assert.equal(report.all_synced, false);
  assert.deepEqual(report.synced, []);
  assert.deepEqual(report.failed, ['host-1']);
  assert.equal(report.hosts[0].status, 'failed');
  assert.equal(report.hosts[0].code, 'plugin-fetch-failed');
  assert.deepEqual(report.hosts[0].failed_plugins, ['never-fetched']);
  assert.equal(report.hosts[0].retryable, true);
  assert.equal(report.hosts[0].retry_method, 'daemon.sync_profile');
  assert.equal(audited.length, 1);
});

test('#48: verified cache reuse on refresh keeps host synced and preserves visible warnings', async () => {
  const syncHosts = createHostProfileSyncer({
    daemons: {
      getClient: () => ({}),
      syncHostProfile: async () => ({
        synced: true,
        digest: 'd-cache',
        plugins_synced: 1,
        plugins_projected: 1,
        warnings: ['plugin cached-plug refresh warning (reusing verified cached checkout): offline'],
        plugin_failures: [{ name: 'cached-plug', reason: 'cache-reused', reused_cache: true, error: 'offline' }],
      }),
    },
  });

  const report = await syncHosts(['host-2']);
  assert.equal(report.all_synced, true);
  assert.deepEqual(report.synced, ['host-2']);
  assert.equal(report.hosts[0].status, 'synced');
  assert.equal(report.hosts[0].warnings?.length, 1);
});
