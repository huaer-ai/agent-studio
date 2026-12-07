// Regression tests for Profile sync RPC visibility (#15) and selective profile.import reconnect (#16).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostState, Store, StudioError, now } from '../store.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { createRpcDispatcher } from './rpc-dispatch.mjs';

function makeHarness({ daemonBehavior = () => ({ synced: true, digest: 'd1' }) } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-studio-profile-sync-'));
  const store = new Store(root);
  const principal = store.principal;
  const creds = new Map();
  const credentialProvider = {
    async describe(ref) { return { configured: creds.has(ref), writable: true }; },
    async resolve(ref) { return creds.has(ref) ? { value: creds.get(ref) } : undefined; },
    async set(ref, value) { creds.set(ref, value); },
    async unset(ref) { creds.delete(ref); },
  };
  const profiles = new ProfileService({ store, credentials: () => credentialProvider });

  const hostRows = new Map();
  const insertHost = (id, name, { reverseWs = true, daemonSha = null } = {}) => {
    const ts = now();
    const toolsJson = reverseWs ? JSON.stringify({ reverse_ws: true }) : '{}';
    store.db.prepare(
      'INSERT INTO hosts(host_id,principal_id,name,alias,transport,tags_json,state,generation,daemon_sha256,tools_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(id, principal, name, name, 'ssh', '[]', HostState.ready, 1, daemonSha, toolsJson, ts, ts);
    hostRows.set(id, { host_id: id, name, state: HostState.ready, transport: reverseWs ? 'daemon' : 'ssh' });
  };

  const reconnectCalls = [];
  const syncCalls = [];
  const connectedDaemons = new Set();
  const hosts = {
    get(_p, id) {
      const row = hostRows.get(id);
      if (!row) throw new StudioError('host-not-found');
      return row;
    },
    list() { return [...hostRows.values()]; },
  };
  const workspaces = {
    async reconnectHost(host_id) { reconnectCalls.push(host_id); },
    list() { return []; },
  };
  const daemons = {
    getClient(host_id) { return connectedDaemons.has(host_id) ? { host_id } : undefined; },
    async syncHostProfile(host_id) {
      syncCalls.push(host_id);
      return daemonBehavior(host_id);
    },
  };
  const dispatch = createRpcDispatcher({
    ctx: { logger: { warn() {}, error() {} } },
    store,
    hosts,
    workspaces,
    profiles,
    daemons,
    getCredentialProvider: () => credentialProvider,
  });

  return {
    root, store, principal, profiles, insertHost, dispatch, reconnectCalls, syncCalls, creds, connectedDaemons,
    cleanup() { store.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

test('#15: host.profile, profile.apply/update, credential.set surface synced/pending/failed per host without rolling back central state and support retry', async () => {
  const modeByHost = new Map([
    ['h-ok', 'ok'],
    ['h-off', 'offline'],
    ['h-bad', 'reject'],
  ]);
  const h = makeHarness({
    daemonBehavior: async host_id => {
      const mode = modeByHost.get(host_id);
      if (mode === 'offline') return { synced: false, reason: 'daemon-not-connected' };
      if (mode === 'reject') throw new StudioError('daemon-rpc-error', 'invalid egress rule on host');
      return { synced: true, digest: `digest-${host_id}` };
    },
  });
  try {
    h.insertHost('h-ok', 'host-ok');
    h.insertHost('h-off', 'host-off');
    h.insertHost('h-bad', 'host-bad');

    const p1 = await h.dispatch('profile.create', {
      name: 'shared',
      content: { backends: { claude: { env: { ANTHROPIC_MODEL: 'm1' }, credentials: { ANTHROPIC_AUTH_TOKEN: 'AGENT_STUDIO_TOK' } } } },
    }, undefined, h.principal);

    // 1. Bind each host via host.profile: central binding commits even when host is offline or rejects.
    const rOk = await h.dispatch('host.profile', { host_id: 'h-ok', profile_id: p1.profile_id }, undefined, h.principal);
    assert.equal(rOk.profile_id, p1.profile_id);
    assert.equal(rOk.host_sync.central_saved, true);
    assert.equal(rOk.host_sync.all_synced, true);
    assert.deepEqual(rOk.host_sync.synced, ['h-ok']);

    const rOff = await h.dispatch('host.profile', { host_id: 'h-off', profile_id: p1.profile_id }, undefined, h.principal);
    assert.equal(rOff.profile_id, p1.profile_id, 'central assignment persisted');
    assert.equal(rOff.host_sync.all_synced, false);
    assert.deepEqual(rOff.host_sync.pending, ['h-off']);
    assert.equal(rOff.host_sync.hosts[0].reason, 'daemon-not-connected');
    assert.equal(rOff.host_sync.hosts[0].retry_method, 'daemon.sync_profile');

    const rBad = await h.dispatch('host.profile', { host_id: 'h-bad', profile_id: p1.profile_id }, undefined, h.principal);
    assert.equal(rBad.profile_id, p1.profile_id, 'central assignment not rolled back');
    assert.equal(rBad.host_sync.all_synced, false);
    assert.deepEqual(rBad.host_sync.failed, ['h-bad']);
    assert.equal(rBad.host_sync.hosts[0].code, 'daemon-rpc-error');
    assert.match(rBad.host_sync.hosts[0].message, /invalid egress rule/);
    assert.equal(h.profiles.assigned('h-bad'), p1.profile_id, 'DB assignment stays committed');

    // 2. profile.update across all 3 bound hosts reports all three states simultaneously without rolling back h-ok or DB.
    h.reconnectCalls.length = 0;
    const upd = await h.dispatch('profile.update', {
      profile_id: p1.profile_id,
      content: { backends: { claude: { env: { ANTHROPIC_MODEL: 'm2' }, credentials: { ANTHROPIC_AUTH_TOKEN: 'AGENT_STUDIO_TOK' } } } },
    }, undefined, h.principal);
    assert.equal(upd.content.backends.claude.env.ANTHROPIC_MODEL, 'm2', 'central profile updated');
    assert.equal(upd.host_sync.central_saved, true);
    assert.equal(upd.host_sync.all_synced, false);
    assert.deepEqual(upd.host_sync.synced, ['h-ok']);
    assert.deepEqual(upd.host_sync.pending, ['h-off']);
    assert.deepEqual(upd.host_sync.failed, ['h-bad']);
    assert.ok(h.reconnectCalls.includes('h-ok'), 'succeeded host still reconnected');
    assert.ok(!h.reconnectCalls.includes('h-bad'), 'rejected host was not bounced onto stale config');

    // 3. credential.set surfaces partial sync failure without rolling back central credential.
    const cred = await h.dispatch('credential.set', { ref: 'AGENT_STUDIO_TOK', value: 'sk-test-secret-123' }, undefined, h.principal);
    assert.equal(cred.configured, true);
    assert.equal(h.creds.get('AGENT_STUDIO_TOK'), 'sk-test-secret-123');
    assert.equal(cred.host_sync.central_saved, true);
    assert.deepEqual(cred.host_sync.synced, ['h-ok']);
    assert.deepEqual(cred.host_sync.pending, ['h-off']);
    assert.deepEqual(cred.host_sync.failed, ['h-bad']);

    // 4. Retry failed/pending hosts via daemon.sync_profile after recovery.
    modeByHost.set('h-bad', 'ok');
    modeByHost.set('h-off', 'ok');
    const retryBad = await h.dispatch('daemon.sync_profile', { host_id: 'h-bad', reconnect: true }, undefined, h.principal);
    assert.equal(retryBad.synced, true);
    assert.equal(retryBad.status, 'synced');
    assert.ok(h.reconnectCalls.includes('h-bad'));

    const retryOff = await h.dispatch('daemon.sync_profile', { host_id: 'h-off' }, undefined, h.principal);
    assert.equal(retryOff.synced, true);
    assert.equal(retryOff.status, 'synced');

    // 5. Once all hosts are healthy, credential.set keeps clean legacy shape { ref, configured } for compatibility.
    const credAllOk = await h.dispatch('credential.set', { ref: 'AGENT_STUDIO_TOK', value: 'sk-test-secret-456' }, undefined, h.principal);
    assert.deepEqual(credAllOk, { ref: 'AGENT_STUDIO_TOK', configured: true });
  } finally {
    h.cleanup();
  }
});

test('#16: profile.import triggers zero reconnects for unchanged or newly created unbound profiles, and reconnects ONLY hosts bound to updated profiles once', async () => {
  const h = makeHarness();
  try {
    h.insertHost('h-a', 'host-a');
    h.insertHost('h-b', 'host-b');

    const profA = await h.dispatch('profile.create', {
      name: 'prof-a',
      content: { backends: { claude: { env: { ANTHROPIC_MODEL: 'a-v1' } } } },
    }, undefined, h.principal);
    const profB = await h.dispatch('profile.create', {
      name: 'prof-b',
      content: { backends: { claude: { env: { ANTHROPIC_MODEL: 'b-v1' } } } },
    }, undefined, h.principal);

    await h.dispatch('host.profile', { host_id: 'h-a', profile_id: profA.profile_id }, undefined, h.principal);
    await h.dispatch('host.profile', { host_id: 'h-b', profile_id: profB.profile_id }, undefined, h.principal);
    h.reconnectCalls.length = 0;
    h.syncCalls.length = 0;

    // 1. Unchanged import + newly created unbound profile => ZERO reconnects and ZERO daemon syncs.
    const resNoop = await h.dispatch('profile.import', {
      document: {
        format: 'agent-studio-profiles/1',
        profiles: [
          { name: 'prof-a', content: { backends: { claude: { env: { ANTHROPIC_MODEL: 'a-v1' } } } } },
          { name: 'prof-b', content: { backends: { claude: { env: { ANTHROPIC_MODEL: 'b-v1' } } } } },
          { name: 'prof-new-unbound', content: { backends: { claude: { env: { ANTHROPIC_MODEL: 'new-v1' } } } } },
        ],
      },
    }, undefined, h.principal);
    assert.deepEqual(resNoop.results.map(r => r.action), ['unchanged', 'unchanged', 'created']);
    assert.deepEqual(h.reconnectCalls, [], 'no host must reconnect when no bound profile changed');
    assert.deepEqual(h.syncCalls, [], 'no host must sync when no bound profile changed');
    assert.equal(resNoop.host_sync.all_synced, true);
    assert.deepEqual(resNoop.host_sync.hosts, []);

    // 2. Update ONLY prof-a (while prof-b is unchanged and prof-new-unbound is also updated but unbound).
    const resUpdateA = await h.dispatch('profile.import', {
      document: {
        format: 'agent-studio-profiles/1',
        profiles: [
          { name: 'prof-a', content: { backends: { claude: { env: { ANTHROPIC_MODEL: 'a-v2' } } } } },
          { name: 'prof-b', content: { backends: { claude: { env: { ANTHROPIC_MODEL: 'b-v1' } } } } },
          { name: 'prof-new-unbound', content: { backends: { claude: { env: { ANTHROPIC_MODEL: 'new-v2' } } } } },
        ],
      },
    }, undefined, h.principal);
    assert.deepEqual(resUpdateA.results.map(r => r.action), ['updated', 'unchanged', 'updated']);
    assert.deepEqual(h.reconnectCalls, ['h-a'], 'ONLY h-a (bound to updated prof-a) reconnects once; h-b untouched');
    assert.deepEqual(h.syncCalls, ['h-a']);
    assert.deepEqual(resUpdateA.host_sync.synced, ['h-a']);
  } finally {
    h.cleanup();
  }
});

test('#15 (SSH-only host compatibility): pure SSH host without deployed daemon syncs via profiles.refresh and preserves credential.set shape', async () => {
  const h = makeHarness({
    daemonBehavior: async () => ({ synced: false, reason: 'daemon-not-connected' }),
  });
  try {
    h.insertHost('h-ssh', 'ssh-only', { reverseWs: false, daemonSha: null });
    const p1 = await h.dispatch('profile.create', {
      name: 'ssh-prof',
      content: { backends: { claude: { env: { ANTHROPIC_MODEL: 'm1' }, credentials: { ANTHROPIC_AUTH_TOKEN: 'AGENT_STUDIO_TOK' } } } },
    }, undefined, h.principal);

    const assigned = await h.dispatch('host.profile', { host_id: 'h-ssh', profile_id: p1.profile_id }, undefined, h.principal);
    assert.equal(assigned.host_sync.all_synced, true);
    assert.deepEqual(assigned.host_sync.synced, ['h-ssh']);
    assert.deepEqual(h.syncCalls, [], 'SSH-only host with no daemon should not wait on daemon-not-connected');

    const stored = await h.dispatch('credential.set', { ref: 'AGENT_STUDIO_TOK', value: 'sk-ssh-secret' }, undefined, h.principal);
    assert.deepEqual(stored, { ref: 'AGENT_STUDIO_TOK', configured: true });

    // Explicit daemon.sync_profile still probes daemon and reports pending when disconnected.
    const explicit = await h.dispatch('daemon.sync_profile', { host_id: 'h-ssh' }, undefined, h.principal);
    assert.equal(explicit.synced, false);
    assert.equal(explicit.status, 'pending');
    assert.equal(explicit.reason, 'daemon-not-connected');
  } finally {
    h.cleanup();
  }
});
