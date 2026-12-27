// Real behavioral Extensions subsystem acceptance suite (E20-E31, I12-I17, QA-P0-8).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, Store, now } from '../../dsh-agent-studio/ext-sdk.mjs';
import { PrReactionService, consumeAutoRoundBudget } from '../forge/pr-reactions.mjs';
import { stripUnsafeText, redactForgeSecrets, findProtectedPathChanges } from '../forge/forge-sanitize.mjs';
import { PreviewService, PreviewIsolationMode } from '../preview/preview-service.mjs';
import { AutopilotService } from '../automation/autopilot-service.mjs';
import { parseVerifierVerdict } from '../automation/verifier-runner.mjs';
import { NotifyService } from '../notify/notify-service.mjs';
import { validatePushEndpoint, buildMinimalPushPayload } from '../notify/webpush-crypto.mjs';
import { assessApprovalRisk } from '../notify/im-adapters.mjs';

function seedHostAndWorkspace(store, { hostId = 'h1', wsId = 'ws-1' } = {}) {
  const ts = now();
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,docker_ready,tools_json,created_at,updated_at)
     VALUES(?,'owner','box','ssh','box','[]',?,1,1,'{}',?,?)`,
  ).run(hostId, HostState.ready, ts, ts);
  store.db.prepare(
    `INSERT INTO workspaces(workspace_id,principal_id,host_id,name,kind,remote_root,anchor_path,dsh_workspace_id,state,generation,created_at,updated_at)
     VALUES(?,'owner',?,'app',?,'/repo','/tmp/a','dsh-1',?,1,?,?)`,
  ).run(wsId, hostId, EnvironmentKind.sandbox, EnvironmentState.ready, ts, ts);
}

test('E20, E21, E22, E23: real PrReactionService enforces sanitization, protected paths & cumulative budget across unbind/rebind (I12, I13)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-ext-acc-pr-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());
  seedHostAndWorkspace(store);

  const clean = redactForgeSecrets(stripUnsafeText('\x1b[31m<!-- hide --> token ghp_123456789012345678901234567890123456\x1b[0m'));
  assert.doesNotMatch(clean, /ghp_|hide/);
  assert.deepEqual(findProtectedPathChanges(['.github/workflows/ci.yml', 'daemon/kernel.yaml', 'src/app.mjs']), ['.github/workflows/ci.yml', 'daemon/kernel.yaml']);

  const adapter = {
    async fetchPullRequestSnapshot() {
      return { head_sha: 'a'.repeat(40), branch: 'feat', closed: false, ci_state: 'failing', review_state: 'none', mergeable_state: 'clean', etag: '"e1"', failed_checks: [], feedback: [] };
    },
  };
  const svc = new PrReactionService({
    store,
    workspaces: { get: () => ({ workspace_id: 'ws-1', host_id: 'h1', state: EnvironmentState.ready, connection: { state: ChannelState.connected } }) },
    profiles: {}, daemons: {}, git: {}, coordinator: {},
    adapterFactory: () => adapter,
  });
  const b1 = await svc.bind('owner', { environment_id: 'ws-1', provider: 'github', host: 'github.com', repo: 'org/repo', pr_number: 7, policy: { max_auto_rounds: 2 } });
  assert.equal(consumeAutoRoundBudget(store.db, b1.binding_id, 2), true);
  await svc.control('owner', b1.binding_id, { command: 'unbind' });
  const b2 = await svc.bind('owner', { environment_id: 'ws-1', provider: 'github', host: 'github.com', repo: 'org/repo', pr_number: 7, policy: { max_auto_rounds: 2 } });
  assert.equal(b2.auto_rounds_used, 1, 'cumulative budget must carry over across unbind + rebind (I13)');
  svc.stop();
});

test('E24-E25: real PreviewService hard-blocks port 18080 and revokes sessions on workspace suspend (I14)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-ext-acc-pv-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());
  seedHostAndWorkspace(store);

  const workspaces = {
    get: () => ({ workspace_id: 'ws-1', host_id: 'h1', name: 'app', kind: EnvironmentKind.sandbox, state: EnvironmentState.ready, connection: { state: ChannelState.connected } }),
  };
  const svc = new PreviewService({
    store, workspaces,
    wsHub: { ensureHostChannel: async () => ({}), closeHost: () => {} },
    daemons: {
      getClient: () => ({
        closed: false,
        previewChannelOpen: async () => ({}),
        previewStatus: async () => ({ env_bridges: { 'ws-1': true } }),
        previewCloseEnv: async () => ({}),
      }),
    },
    previewDomain: '', getCentralOrigin: () => 'https://studio.example.com',
  });
  t.after(() => svc.dispose());
  await assert.rejects(() => svc.open('owner', { environment_id: 'ws-1', port: 18080 }), err => err?.code === 'preview-port-forbidden');
  const opened = await svc.open('owner', { environment_id: 'ws-1', port: 3000 });
  assert.equal(opened.mode, PreviewIsolationMode.cspSandbox);
  assert.equal(svc.list('owner').length, 1);
  svc.revokeEnvironment('ws-1', 'workspace-suspended');
  assert.equal(svc.list('owner').length, 0);
});

test('E26, E27, E28, E29: real AutopilotService enforces >=5m cron floor, forbids auto_allow & fails closed on bad verifier verdict (I15, I16)', t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-ext-acc-ap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());
  seedHostAndWorkspace(store);

  const svc = new AutopilotService({
    store,
    hosts: { get: () => ({ host_id: 'h1', state: HostState.ready, docker_ready: true }) },
    workspaces: { get: () => ({ workspace_id: 'ws-1', host_id: 'h1', state: EnvironmentState.ready }) },
    profiles: {}, daemons: {}, coordinator: {}, credentials: null,
  });
  assert.throws(() => svc.createRule('owner', {
    name: 'too-fast', trigger_kind: 'cron', schedule_expr: '* * * * *', target_host_id: 'h1', target_repo_root: '/repo',
    template_kind: 'verifier_only', template: { prompt: 'x', image: 'img:v1' },
  }));
  assert.throws(() => svc.createRule('owner', {
    name: 'unsafe-approval', trigger_kind: 'manual', target_host_id: 'h1', target_repo_root: '/repo',
    approval_on_timeout: 'auto_allow', template_kind: 'verifier_only', template: { prompt: 'x', image: 'img:v1' },
  }));
  const rule = svc.createRule('owner', {
    name: 'safe-cron', trigger_kind: 'cron', schedule_expr: '*/5 * * * *', target_host_id: 'h1', target_repo_root: '/repo',
    template_kind: 'verifier_only', template: { prompt: 'x', image: 'img:v1' },
  });
  assert.equal(rule.state, 'enabled');
  assert.equal(parseVerifierVerdict('unstructured text').verdict, 'needs_human');
  assert.equal(parseVerifierVerdict('<verifier_verdict>{"verdict":"pass","summary":"ok"}</verifier_verdict>').verdict, 'pass');
  svc.stop();
});

test('E30-E31: real NotifyService enforces WebPush SSRF guard, minimal payload & #162 high-risk approval gate (I17)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-ext-acc-nt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());

  await assert.rejects(() => validatePushEndpoint('http://169.254.169.254/latest'));
  await assert.rejects(() => validatePushEndpoint('https://127.0.0.1/push'));
  assert.equal(await validatePushEndpoint('https://fcm.googleapis.com/fcm/send/abc', { lookup: async () => [{ address: '142.250.1.1', family: 4 }] }), 'https://fcm.googleapis.com/fcm/send/abc');

  const min = buildMinimalPushPayload({ run_id: 'r1', approval_id: 'a1', workspace_name: 'api', host_name: 'h1', tool_name: 'bash', command: 'SECRET=xyz' });
  assert.doesNotMatch(JSON.stringify(min), /SECRET/);
  assert.equal(assessApprovalRisk({ toolName: 'bash', command: 'git push --force origin main' }).highRisk, true);
  assert.equal(assessApprovalRisk({ toolName: 'bash', command: 'npm test' }).highRisk, false);

  const svc = new NotifyService({ store, coordinator: {}, credentials: null, getCentralOrigin: () => 'https://studio.example.com' });
  const pub = svc.getVapidPublicKey();
  assert.ok(typeof pub?.public_key === 'string' && pub.public_key.length > 40);
  svc.dispose();
});
