// Round 7 Governance Clear-Out regression tests (Q18: KC-01, KC-02, KC-05/KC-09, KC-06, KC-10).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURRENT_SCHEMA_VERSION, EnvironmentKind, EnvironmentState, HostState, Store, now } from '../store.mjs';
import { HostProvider } from '../providers/host-provider.mjs';
import { WorkspaceProvider } from '../providers/workspace-provider.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { backupState, verifyBackup } from './state.mjs';
import { installProfile } from './install-profile.mjs';
import { createSandboxPipelineTool } from './sandbox-pipeline-tool.mjs';
import { createSandboxReviewLoopTool } from './sandbox-review-loop.mjs';
import {
  NotifyService, PlaybookRegistry, PrBindingState, PrReactionService, PushSubscriptionState, WorkflowEngine,
} from './extensions-port.mjs';

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));

function walkMjs(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'acceptance' || ent.name === 'test-fixtures') continue;
    const p = join(dir, ent.name);
    if (ent.isDirectory()) walkMjs(p, out);
    else if (ent.name.endsWith('.mjs') && !ent.name.endsWith('.test.mjs')) out.push(p);
  }
  return out;
}

test('KC-01 & KC-02: single extensions-port boundary, zero store->extensions/assistant imports, zero cross-system SQL', () => {
  const prodFiles = walkMjs(PKG_ROOT);
  const directExtImports = [];
  for (const file of prodFiles) {
    const rel = relative(PKG_ROOT, file);
    if (rel === 'cli/extensions-port.mjs') continue;
    const src = readFileSync(file, 'utf8');
    if (/from\s+['"][^'"]*agent-studio-(?:extensions|assistant)|import\s*\([^)]*agent-studio-(?:extensions|assistant)/.test(src)) directExtImports.push(rel);
  }
  assert.deepEqual(directExtImports, [], `production control_plane files must import extensions/assistant only via cli/extensions-port.mjs: ${directExtImports.join(', ')}`);

  const storeMigSrc = readFileSync(join(PKG_ROOT, 'store-migrations.mjs'), 'utf8');
  assert.doesNotMatch(storeMigSrc, /from\s+['"][^'"]*agent-studio-(?:extensions|assistant)/);

  const wpSrc = readFileSync(join(PKG_ROOT, 'providers/workspace-provider.mjs'), 'utf8');
  assert.doesNotMatch(wpSrc, /UPDATE\s+pr_bindings/i);

  const fleetSrc = readFileSync(join(PKG_ROOT, 'cli/fleet-ops.mjs'), 'utf8');
  assert.doesNotMatch(fleetSrc, /UPDATE\s+workspaces\s+SET/i);
});

test('KC-05 & KC-09 & Q19: Schema v21 includes all 10 L1/L2/L3 tables (incl. studio_assistant_tasks), hosts.transport=daemon, and backup/verify validation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-r7-v21-'));
  const backupDir = join(dir, 'backup');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'state'));
  t.after(() => store.close());
  assert.equal(CURRENT_SCHEMA_VERSION, 21);
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 21);

  const hosts = new HostProvider({ store });
  const h = await hosts.registerBootstrapped(store.principal, {
    name: 'daemon-box', alias: 'daemon-box', identity: 'a'.repeat(64), docker_ready: true, tokenHash: 'b'.repeat(64),
  });
  assert.equal(h.transport, 'daemon');
  const rawTransport = store.db.prepare('SELECT transport FROM hosts WHERE host_id=?').get(h.host_id).transport;
  assert.equal(rawTransport, 'daemon');

  const backed = backupState({ state: join(dir, 'state'), out: backupDir });
  assert.equal(backed.schema_version, 21);
  assert.equal(backed.rows.studio_projects, 0);
  assert.equal(backed.rows.studio_assistant_tasks, 0);
  assert.equal(backed.rows.studio_workflow_runs, 0);
  const verified = verifyBackup(backupDir);
  assert.equal(verified.manifest.schema_version, 21);

  // Drop one L2 table from a tampered backup snapshot -> verifyBackup must fail closed on Schema v21.
  const tamperedDir = join(dir, 'tampered');
  backupState({ state: join(dir, 'state'), out: tamperedDir });
  const { DatabaseSync } = await import('node:sqlite');
  const { createHash } = await import('node:crypto');
  const tDb = new DatabaseSync(join(tamperedDir, 'bindings.sqlite'));
  tDb.exec('DROP TABLE studio_workflow_stages;');
  tDb.close();
  const manifest = JSON.parse(readFileSync(join(tamperedDir, 'manifest.json'), 'utf8'));
  manifest.sha256 = createHash('sha256').update(readFileSync(join(tamperedDir, 'bindings.sqlite'))).digest('hex');
  writeFileSync(join(tamperedDir, 'manifest.json'), JSON.stringify(manifest));
  assert.throws(() => verifyBackup(tamperedDir), err => err?.code === 'backup-corrupt' && /studio_workflow_stages/.test(err.message));

  // Drop Schema v21 studio_assistant_tasks table -> verifyBackup must fail closed (Q19).
  const tamperedTasksDir = join(dir, 'tampered-tasks');
  backupState({ state: join(dir, 'state'), out: tamperedTasksDir });
  const tDb2 = new DatabaseSync(join(tamperedTasksDir, 'bindings.sqlite'));
  tDb2.exec('DROP TABLE studio_assistant_tasks;');
  tDb2.close();
  const manifest2 = JSON.parse(readFileSync(join(tamperedTasksDir, 'manifest.json'), 'utf8'));
  manifest2.sha256 = createHash('sha256').update(readFileSync(join(tamperedTasksDir, 'bindings.sqlite'))).digest('hex');
  writeFileSync(join(tamperedTasksDir, 'manifest.json'), JSON.stringify(manifest2));
  assert.throws(() => verifyBackup(tamperedTasksDir), err => err?.code === 'backup-corrupt' && /studio_assistant_tasks/.test(err.message));
});

test('KC-02: PushSubscription re-subscribe replaces revoked row with fresh sub_id & PR cascade works via lifecycle_events', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-r7-kc02-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());

  const notify = new NotifyService({
    store,
    endpointValidator: async url => url,
    getCentralOrigin: () => 'https://studio.example.com',
  });
  t.after(() => notify.dispose());
  const sub1 = await notify.subscribePush(store.principal, {
    endpoint: 'https://push.example.com/dev/1', p256dh: 'p256-a', auth_secret: 'auth-a', label: 'Phone',
  });
  notify.unsubscribePush(store.principal, sub1.sub_id);
  const sub2 = await notify.subscribePush(store.principal, {
    endpoint: 'https://push.example.com/dev/1', p256dh: 'p256-b', auth_secret: 'auth-b', label: 'Phone',
  });
  assert.notEqual(sub2.sub_id, sub1.sub_id, 'revoked subscription must be replaced with a new sub_id, never mutated revoked->active');
  assert.equal(sub2.state, PushSubscriptionState.active);

  // Lifecycle event cascade: WorkspaceProvider.remove emits removed -> PrReactionService closes binding via listener.
  const ts = now();
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,tools_json,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run('h1', store.principal, 'box', 'daemon', 'box', '[]', HostState.ready, 1, 'c'.repeat(64), '{"reverse_ws":true}', ts, ts);
  const anchorsRoot = join(dir, 'anchors');
  const wp = new WorkspaceProvider({
    store, hosts: { environments: new Map(), onEvent: () => () => {} },
    router: new SessionRouter(), registry: { list: () => [], async delete() {} }, anchorsRoot,
  });
  t.after(() => wp.dispose());
  store.db.prepare(
    `INSERT INTO workspaces(workspace_id,principal_id,host_id,name,kind,remote_root,anchor_path,dsh_workspace_id,state,generation,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run('ws-pr', store.principal, 'h1', 'app', EnvironmentKind.host, '/srv/app', join(anchorsRoot, 'ws-pr'), 'dsh-pr', EnvironmentState.ready, 1, ts, ts);
  const prSvc = new PrReactionService({
    store, workspaces: wp, profiles: {}, daemons: {}, git: {}, coordinator: {},
    adapterFactory: () => ({
      fetchPullRequestSnapshot: async () => ({
        head_sha: 'd'.repeat(40), branch: 'feat', closed: false, ci_state: 'passing', review_state: 'none', mergeable_state: 'clean', etag: '"e"', failed_checks: [], feedback: [],
      }),
    }),
  });
  t.after(() => prSvc.stop());
  const binding = await prSvc.bind(store.principal, { environment_id: 'ws-pr', provider: 'github', host: 'github.com', repo: 'org/repo', pr_number: 42 });
  await wp.remove(store.principal, 'ws-pr', { force: true });
  const closed = prSvc.get(store.principal, binding.binding_id);
  assert.equal(closed.state, PrBindingState.closed);
  assert.equal(closed.error_code, 'workspace-removed');
});

test('KC-06: studio_sandbox_pipeline & studio_sandbox_review_loop converge onto durable Layer 2 WorkflowEngine', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-r7-kc06-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());
  const playbooks = new PlaybookRegistry({ store });
  const dispatched = [];
  const workflowEngine = new WorkflowEngine({
    store, playbooks,
    dispatchStageAgent: async ({ stageId, opId }) => {
      dispatched.push({ stageId, opId });
      return { run_id: `run-${stageId}`, state: 'completed', output: 'done', summary: 'implemented' };
    },
    runStageVerifier: async ({ stageId, opId }) => {
      dispatched.push({ stageId, opId, ro: true });
      return { verdict: 'pass', summary: 'verified :ro' };
    },
  });
  t.after(() => workflowEngine.dispose());

  const workspaces = { list: () => [{ workspace_id: 'ws-wf', name: 'demo-app' }] };
  const common = {
    ctx: {}, limits: { maxConcurrentRuns: 4, hardCostUsd: 10 }, router: { isAnchor: () => false },
    acts: new Map(), anchorsRoot: join(dir, 'anchors'), store, principal: store.principal, workspaces, playbooks, workflowEngine,
  };
  const pipeTool = createSandboxPipelineTool(common);
  const pipeRes = await pipeTool.execute({
    detached: true,
    op_id: 'op-pipe-1',
    environment_id: 'demo-app',
    goal: 'Build and verify feature X',
    stages: [{ name: 'build', tasks: [{ label: 'impl', workspace: 'demo-app', backend: 'claude-code', prompt: 'Implement X', verify: true }] }],
  }, { agent: { id: 'sa-1' } });
  assert.equal(pipeRes.mode, 'detached_workflow');
  assert.ok(pipeRes.workflow_run_id.startsWith('wfr-'));
  assert.equal(pipeRes.environment_id, 'ws-wf');
  assert.equal(pipeRes.stages.length, 2);

  // Replay with same op_id returns identical workflow_run_id idempotently.
  const pipeReplay = await pipeTool.execute({
    detached: true, op_id: 'op-pipe-1', environment_id: 'demo-app', goal: 'Build and verify feature X',
    stages: [{ name: 'build', tasks: [{ label: 'impl', workspace: 'demo-app', backend: 'claude-code', prompt: 'Implement X', verify: true }] }],
  }, { agent: { id: 'sa-1' } });
  assert.equal(pipeReplay.workflow_run_id, pipeRes.workflow_run_id);
  assert.equal(pipeReplay.idempotent_replay, true);

  const revTool = createSandboxReviewLoopTool(common);
  const revRes = await revTool.execute({
    detached: true, op_id: 'op-rev-1', workspace: 'ws-wf', max_rounds: 2,
    coder: { prompt: 'Fix parser bug', backend: 'claude-code' },
    reviewer: { prompt: 'Check edge cases', backend: 'codex' },
  }, { agent: { id: 'sa-1' } });
  assert.equal(revRes.mode, 'detached_workflow');
  assert.ok(revRes.workflow_run_id.startsWith('wfr-'));
  assert.deepEqual(revRes.stages.map(s => s.kind), ['agent', 'verify_ro']);
});

test('KC-10: installProfile excludes *.test.mjs, panel-browser.mjs, acceptance & test-fixtures from production profile', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-r7-kc10-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const repo = join(dir, 'repo');
  const sdk = join(repo, 'sdk');
  const put = (p, v) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v)); };
  put(join(repo, 'scripts/ci/deps.lock.json'), { sdk: { version: '1.2.3' } });
  put(join(repo, 'scripts/ci/locks/sdk/package-lock.json'), { packages: {
    'node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-host-authentication-token': { version: '1.2.3' },
    'node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session-data-persisted': { version: '1.2.3' },
  } });
  put(join(repo, 'scripts/ci/locks/ssh/package-lock.json'), { packages: {} });
  put(join(repo, '.deps/ssh/node_modules/@deepseek-ai/dsh-sandbox-ssh/package.json'), { name: '@deepseek-ai/dsh-sandbox-ssh', version: '1.2.3' });
  put(join(sdk, 'node_modules/@deepseek-ai/dsh-api-workspace-files/package.json'), { name: '@deepseek-ai/dsh-api-workspace-files', version: '1.2.3' });
  put(join(sdk, 'package.json'), { name: '@deepseek-ai/dsh', version: '1.2.3' });
  put(join(sdk, 'lib/bin.js'), '');
  for (const dep of ['dsh-base', 'dsh-web-app', 'dsh-host-authentication-token', 'dsh-session-data-persisted']) {
    put(join(sdk, 'node_modules/@deepseek-ai', dep, 'package.json'), { name: `@deepseek-ai/${dep}`, version: '1.2.3' });
  }
  for (const n of ['ws', 'yaml']) mkdirSync(join(sdk, 'node_modules', n), { recursive: true });

  const studioSrc = join(repo, 'packages/dsh-agent-studio');
  const extSrc = join(repo, 'packages/agent-studio-extensions');
  const astSrc = join(repo, 'packages/agent-studio-assistant');
  put(join(studioSrc, 'package.json'), { name: 'agent-studio-dsh' });
  put(join(studioSrc, 'plugin.mjs'), 'export const name = "agent-studio";\n');
  mkdirSync(join(studioSrc, 'cli'), { recursive: true });
  writeFileSync(join(studioSrc, 'cli/agent-studio.mjs'), '#!/usr/bin/env node\n', { mode: 0o755 });
  put(join(studioSrc, 'cli/sample.test.mjs'), 'test file');
  put(join(studioSrc, 'client/panel-browser.mjs'), 'browser harness');
  put(join(studioSrc, 'acceptance/core-acceptance.test.mjs'), 'acc');
  put(join(studioSrc, 'sidebar/test-fixtures/fixture.tsx'), 'fixture');
  put(join(studioSrc, 'ext-test-sdk.mjs'), 'test sdk');
  put(join(extSrc, 'package.json'), { name: 'agent-studio-extensions', type: 'module' });
  put(join(extSrc, 'index.mjs'), 'export const ok = true;\n');
  put(join(extSrc, 'acceptance/extensions-acceptance.test.mjs'), 'ext acc');
  put(join(astSrc, 'package.json'), { name: 'agent-studio-assistant', type: 'module' });
  put(join(astSrc, 'index.mjs'), 'export const ok = true;\n');
  put(join(astSrc, 'acceptance/assistant-acceptance.test.mjs'), 'ast acc');

  const profileDir = join(home, '.dsh/profiles/agent-studio');
  installProfile({ home, repo, sdk });
  assert.equal(existsSync(join(profileDir, 'studio/plugin.mjs')), true);
  assert.equal(existsSync(join(profileDir, 'studio/cli/sample.test.mjs')), false);
  assert.equal(existsSync(join(profileDir, 'studio/client/panel-browser.mjs')), false);
  assert.equal(existsSync(join(profileDir, 'studio/acceptance')), false);
  assert.equal(existsSync(join(profileDir, 'studio/sidebar/test-fixtures')), false);
  assert.equal(existsSync(join(profileDir, 'studio/ext-test-sdk.mjs')), false);
  assert.equal(existsSync(join(profileDir, 'agent-studio-extensions/index.mjs')), true);
  assert.equal(existsSync(join(profileDir, 'agent-studio-extensions/acceptance')), false);
  assert.equal(existsSync(join(profileDir, 'agent-studio-assistant/index.mjs')), true);
  assert.equal(existsSync(join(profileDir, 'agent-studio-assistant/acceptance')), false);
});
