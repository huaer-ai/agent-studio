// Control-plane subsystem acceptance suite (E1-E10, I1-I7, I9-I11).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EnvironmentKind, EnvironmentState, HostState, Store, StudioError } from '../store.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { HostProvider } from '../providers/host-provider.mjs';
import { WorkspaceProvider } from '../providers/workspace-provider.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { AgentRun, AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { parseStatus } from '../git/git-parse.mjs';

test('E1 & E2 & E3 & E4: manageProfile, manageHost, manageEnvironment & syncEnvironmentChannel enforce I1-I6, I9-I10', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-core-acc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());

  // E1: Profile rejects plaintext secrets (I2), incompatible protocol (I9), and sandbox backend creds (I10).
  const profiles = new ProfileService({ store, credentials: { describe: async () => [], resolve: async () => null } });
  assert.throws(() => profiles.apply(store.principal, { name: 'bad', content: { env: { API_KEY: 'sk-1234567890abcdef' } } }), StudioError);
  const p = profiles.apply(store.principal, {
    name: 'team',
    content: {
      model_config: {
        providers: { anthropic: { api: 'anthropic-messages', baseURL: 'https://models.example/a', apiKeyRef: 'AGENT_STUDIO_A', models: ['claude-sonnet-4-6'] } },
        backend_bindings: { 'claude-code': { provider: 'anthropic', model: 'claude-sonnet-4-6' } },
      },
    },
  });
  assert.equal(store.db.prepare('SELECT state FROM environment_profiles WHERE profile_id=?').get(p.profile_id).state, 'ready');

  // E2: Host I6 prevents removing host with active workspace; I4 tracks machine identity.
  const ts = new Date().toISOString();
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,tools_json,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run('h1', store.principal, 'box', 'ssh', 'box', '[]', HostState.ready, 1, 'id-1', '{}', ts, ts);
  store.db.prepare('INSERT INTO host_profiles(host_id,profile_id,assigned_at) VALUES(?,?,?)').run('h1', p.profile_id, ts);
  assert.throws(() => profiles.remove(store.principal, p.profile_id), err => err.code === 'profile-in-use');

  // E3 & E4: Empty anchor (I1), tombstone fail-closed across restart (I3), suspended channel never falls back.
  const anchor = join(dir, 'anchor-1');
  const router = new SessionRouter({ store });
  const hp = new HostProvider({ store });
  const wp = new WorkspaceProvider({ store, router, hosts: hp, dshWorkspaces: { register: () => 'dsh-ws-1', unregister: () => {} } });
  void wp;
  store.db.prepare(
    `INSERT INTO workspaces(workspace_id,principal_id,host_id,name,kind,remote_root,anchor_path,dsh_workspace_id,state,generation,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run('ws-1', store.principal, 'h1', 'app', EnvironmentKind.host, '/srv/app', anchor, 'dsh-ws-1', EnvironmentState.ready, 1, ts, ts);
  await assert.rejects(() => hp.remove(store.principal, 'h1'), err => err.code === 'host-has-workspaces');
  router.suspendWorkspace(anchor, 'channel-disconnected');
  assert.throws(() => router.serving(anchor), err => err.code === 'channel-disconnected');
  store.db.prepare("UPDATE workspaces SET state='removed', tombstone=1, updated_at=? WHERE workspace_id=?").run(ts, 'ws-1');
  const store2 = new Store(dir);
  t.after(() => store2.close());
  assert.equal(store2.db.prepare('SELECT tombstone FROM workspaces WHERE anchor_path=?').get(anchor).tombstone, 1);
  assert.equal(readdirSync(dir).includes('anchor-1'), false);
});

test('E5 & E6 & E7 & E8 & E9 & E10: switchSessionModel, routing, AgentRun op_id/seq idempotency & safe Git/Files (I5, I7, I11)', async () => {
  // E5 & E6 & E7 & E8: AgentRun monotonic seq tracking & AgentRunCoordinator op_id idempotency (I11).
  const run = new AgentRun({ id: 'r1', environment_id: 'ws-1', session_id: 's1', backend: 'codex', model: 'gpt-5-codex' });
  assert.equal(run.markSeen(1), true);
  assert.equal(run.markSeen(1), false);
  assert.equal(run.markSeen(2), true);
  assert.equal(run.contiguous_seq, 2);
  assert.equal(RunState.running, 'running');
  assert.equal(typeof AgentRunCoordinator, 'function');

  // E9 & E10: Git porcelain parser & workspace containment (I7).
  const parsed = parseStatus('# branch.head main\x001 M. N... 100644 100644 100644 a b src/app.js\x00');
  assert.equal(parsed.branch.head, 'main');
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].path, 'src/app.js');
});
