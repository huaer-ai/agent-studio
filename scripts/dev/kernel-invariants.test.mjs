// Step 1 kernel invariant & schema regression tests (offline, zero SSH/dsh needed):
// - Extended single-version Profile schema (5 backends, egress_rules, model_config protocol check,
//   skills, mcp_servers, plugins incl. GitHub/GitLab/self-hosted GitLab, sandbox_spec)
// - ProfileService.refresh() async generation fence
// - HostProvider.remove() direct I6 enforcement (creating/failed/ready workspaces)
// - HostProvider.openEnvironment() inflight concurrency lock
// - WorkspaceProvider cross-restart persistent tombstone (Q2=B, I3), failed cleanup (Q3=B), permanent retry stop
// - Client modular static asset server (client/assets.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EnvironmentState, HostState, Store, StudioError } from '../../packages/dsh-agent-studio/store.mjs';
import { ProfileService, normalizeContent } from '../../packages/dsh-agent-studio/profiles/profile-service.mjs';
import { HostProvider } from '../../packages/dsh-agent-studio/providers/host-provider.mjs';
import { WorkspaceProvider } from '../../packages/dsh-agent-studio/providers/workspace-provider.mjs';
import { SessionRouter } from '../../packages/dsh-agent-studio/router/session-router.mjs';
import { accelerateFs } from '../../packages/dsh-agent-studio/router/fs-accelerator.mjs';
import { withPollingWatch } from '../../packages/dsh-agent-studio/router/fs-watch.mjs';
import { AgentRunCoordinator, RunState } from '../../packages/dsh-agent-studio/router/agent-run.mjs';
import { RemoteBackendAdapter } from '../../packages/dsh-agent-studio/router/remote-adapter.mjs';
import { installClientAssets } from '../../packages/dsh-agent-studio/client/assets.mjs';
import { WorkspaceTransfers } from '../../packages/dsh-agent-studio/transfer/file-transfer.mjs';
import { WorkspaceGit } from '../../packages/dsh-agent-studio/git/host-git.mjs';

const code = expected => error => error instanceof StudioError && error.code === expected;

function makeStore() {
  const root = mkdtempSync(join(tmpdir(), 'agent-studio-kernel-'));
  const store = new Store(root);
  const insertHost = (host_id, name = host_id, state = HostState.ready) => {
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,tools_json,created_at,updated_at)
       VALUES(?,?,?,'ssh',?,'[]',?,1,'{}','t','t')`,
    ).run(host_id, store.principal, name, name, state);
    return host_id;
  };
  return { root, store, principal: store.principal, insertHost, close: () => { store.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('extended Profile schema: 5 backends, egress_rules, model_config protocol check, mcp_servers, GitHub/GitLab plugins, sandbox_spec (E9)', async () => {
  const f = makeStore();
  try {
    const full = {
      backends: {
        dsh: { env: { REGION: 'cn' } },
        claude: { env: { ANTHROPIC_MODEL: 'claude-sonnet-4-6' }, credentials: { ANTHROPIC_AUTH_TOKEN: 'AGENT_STUDIO_CLAUDE' } },
        'claude-code': { env: { ANTHROPIC_BASE_URL: 'https://llm.internal/anthropic' } },
        codex: { env: { OPENAI_BASE_URL: 'https://llm.internal/openai' } },
        agy: { env: { AGY_MODE: 'default' } },
        opencode: { env: { OPENCODE_THEME: 'dark' } },
      },
      egress_rules: [
        { match: '*.internal.corp', action: 'direct' },
        { match: 'github.com', action: 'upstream_proxy', upstream: 'http://corp-proxy:3128', credential_ref: 'AGENT_STUDIO_PROXY_CRED' },
        { match: 'api.anthropic.com', action: 'llm_gateway' },
        { match: '*', action: 'deny' },
      ],
      model_config: {
        providers: {
          anthropic_corp: { api: 'anthropic-messages', baseURL: 'https://llm.corp/v1', apiKeyRef: 'AGENT_STUDIO_MODEL_ANTHROPIC', defaultContextWindow: 200000 },
          openai_corp: { api: 'openai-responses', baseURL: 'https://openai.corp/v1', apiKeyRef: 'AGENT_STUDIO_MODEL_OPENAI' },
        },
        backend_bindings: {
          'claude-code': { provider: 'anthropic_corp', model: 'claude-sonnet-4-6' },
          codex: { provider: 'openai_corp', model: 'gpt-5-codex' },
          agy: { provider: 'openai_corp', model: 'gpt-5' },
          opencode: { provider: 'anthropic_corp', model: 'claude-sonnet-4-6' },
        },
      },
      skills: ['github:team/skills/review', 'gitlab:gitlab.corp.internal/platform/skills'],
      mcp_servers: {
        docs: { transport: 'http', url: 'https://mcp.corp/docs', credentials: { AUTHORIZATION: 'AGENT_STUDIO_MCP_DOCS' } },
        local_tool: { transport: 'stdio', command: 'npx', args: ['-y', '@corp/mcp-tool'] },
      },
      plugins: [
        { name: 'github-ops', backend: 'claude-code', source_kind: 'github', host: 'github.com', repo: 'anthropics/claude-plugins', ref: 'v1.2.0', credential_ref: 'AGENT_STUDIO_GITHUB_PLUGIN' },
        { name: 'gitlab-ops', backend: 'opencode', source_kind: 'gitlab', host: 'gitlab.com', repo: 'team/opencode-gitlab', ref: 'main', credential_ref: 'AGENT_STUDIO_GITLAB_PLUGIN' },
        { name: 'self-hosted-gl', backend: 'claude-code', source_kind: 'gitlab', host: 'gitlab.corp.internal:8443', repo: 'group/subgroup/repo-plugin', ref: 'v2.0', credential_ref: 'AGENT_STUDIO_CORP_GL' },
        { name: 'npm-plugin', backend: 'opencode', source_kind: 'npm', source: '@corp/opencode-helper@2.0.0' },
      ],
      sandbox_spec: { image: 'ghcr.io/org/agent-sandbox:latest', cpus: 4, memory_mb: 4096, pids_limit: 512, registry_credential_ref: 'AGENT_STUDIO_REGISTRY_TOKEN' },
      secrets: ['AGENT_STUDIO_BIZ_SECRET'],
    };

    const normalized = normalizeContent(full);
    assert.equal(normalized.plugins.length, 4);
    assert.equal(normalized.plugins[2].host, 'gitlab.corp.internal:8443');

    // Incompatible backend/protocol pair is rejected immediately.
    assert.throws(() => normalizeContent({
      model_config: {
        providers: { p: { api: 'openai-responses', baseURL: 'https://openai.corp/v1' } },
        backend_bindings: { 'claude-code': { provider: 'p', model: 'gpt-5' } },
      },
    }), code('incompatible-backend-protocol'));
    assert.throws(() => normalizeContent({
      model_config: {
        providers: { p: { api: 'anthropic-messages', baseURL: 'https://anth.corp/v1' } },
        backend_bindings: { codex: { provider: 'p', model: 'claude' } },
      },
    }), code('incompatible-backend-protocol'));

    // Invalid GitHub/GitLab plugin definitions are rejected (missing repo, bad host, plaintext secret).
    assert.throws(() => normalizeContent({ plugins: [{ name: 'bad-gl', source_kind: 'gitlab' }] }), code('invalid-profile'));
    assert.throws(() => normalizeContent({ plugins: [{ name: 'bad-host', source_kind: 'gitlab', host: 'https://gitlab.com', repo: 'a/b' }] }), code('invalid-profile'));
    assert.throws(() => normalizeContent({ plugins: [{ name: 'bad-cred', source_kind: 'github', repo: 'a/b', credential_ref: 'ghp_12345678901234567890123456' }] }), code('invalid-credential-ref'));

    // ProfileService.check() tracks ALL credential refs across every section.
    const service = new ProfileService({ store: f.store, credentials: () => undefined });
    const created = service.create(f.principal, { name: 'enterprise', content: full });
    const checked = await service.check(f.principal, created.profile_id);
    const refs = new Set(checked.credentials.map(entry => entry.ref));
    for (const expected of [
      'AGENT_STUDIO_CLAUDE', 'AGENT_STUDIO_PROXY_CRED', 'AGENT_STUDIO_MODEL_ANTHROPIC', 'AGENT_STUDIO_MODEL_OPENAI',
      'AGENT_STUDIO_MCP_DOCS', 'AGENT_STUDIO_GITHUB_PLUGIN', 'AGENT_STUDIO_GITLAB_PLUGIN', 'AGENT_STUDIO_CORP_GL',
      'AGENT_STUDIO_REGISTRY_TOKEN', 'AGENT_STUDIO_BIZ_SECRET',
    ]) {
      assert.ok(refs.has(expected), `missing credential ref in check(): ${expected}`);
    }
  } finally { f.close(); }
});

test('ProfileService.refresh() generation fence drops stale async credential resolutions', async () => {
  const f = makeStore();
  try {
    const hostId = f.insertHost('h1');
    let releaseFirst;
    let callCount = 0;
    const credentials = {
      async resolve() {
        callCount += 1;
        if (callCount === 1) {
          await new Promise(resolve => { releaseFirst = resolve; });
          return { value: 'STALE_SECRET', source: 'test' };
        }
        return { value: 'FRESH_SECRET', source: 'test' };
      },
      async describe() { return { configured: true, writable: true }; },
    };
    const service = new ProfileService({ store: f.store, credentials: () => credentials });
    const profile = service.create(f.principal, { name: 'race', content: { backends: { claude: { credentials: { TOKEN: 'AGENT_STUDIO_TOKEN' } } } } });
    f.store.db.prepare('INSERT INTO host_profiles VALUES(?,?,?)').run(hostId, profile.profile_id, 't');

    const slowFirst = service.refresh(hostId);
    const fastSecond = service.refresh(hostId);
    await fastSecond;
    assert.equal(service.backendEnv(hostId, 'claude').TOKEN, 'FRESH_SECRET');
    releaseFirst();
    await slowFirst;
    assert.equal(service.backendEnv(hostId, 'claude').TOKEN, 'FRESH_SECRET', 'stale resolution must not clobber newer snapshot');
  } finally { f.close(); }
});

test('HostProvider enforces I6 directly in remove() for creating/failed/ready workspaces and locks openEnvironment() (E3)', async () => {
  const f = makeStore();
  try {
    const hostId = f.insertHost('h1');
    let openCalls = 0;
    let resolveOpen;
    const provider = new HostProvider({
      store: f.store,
      modules: '/unused',
      open: () => {
        openCalls += 1;
        return new Promise(resolve => {
          resolveOpen = () => resolve({
            fs: {}, subprocess: {}, sandbox: {},
            lost: new Promise(() => {}),
            close: async () => {},
          });
        });
      },
    });

    // Even a creating or failed workspace must block HostProvider.remove() directly (I6).
    for (const wsState of [EnvironmentState.creating, EnvironmentState.failed, EnvironmentState.ready]) {
      f.store.db.prepare('DELETE FROM workspaces').run();
      f.store.db.prepare(
        `INSERT INTO workspaces(workspace_id,principal_id,name,host_id,remote_root,anchor_path,state,created_at,updated_at)
         VALUES('w1',?,'w','h1','/srv/w','/tmp/a',?,'t','t')`,
      ).run(f.principal, wsState);
      await assert.rejects(provider.remove(f.principal, hostId), code('host-has-workspaces'), `state=${wsState} must block remove`);
    }
    f.store.db.prepare('UPDATE workspaces SET state=?,tombstone=1 WHERE workspace_id=?').run(EnvironmentState.removed, 'w1');

    // Concurrent openEnvironment() for the same key rejects the second call immediately while the first is in flight (no TOCTOU leak).
    const firstOpen = provider.openEnvironment(f.principal, { host_id: hostId, root: '/srv/w', key: 'ws:w1' });
    await assert.rejects(provider.openEnvironment(f.principal, { host_id: hostId, root: '/srv/w', key: 'ws:w1' }), code('environment-already-open'));
    resolveOpen();
    const envA = await firstOpen;
    assert.equal(openCalls, 1, 'only ONE connection was opened');
    assert.equal(envA.key, 'ws:w1');

    await provider.remove(f.principal, hostId);
    assert.equal(f.store.db.prepare('SELECT state FROM hosts WHERE host_id=?').get(hostId).state, HostState.removed);
  } finally { f.close(); }
});

test('WorkspaceProvider: cross-restart tombstone (Q2=B, I3, E8), failed cleanup (Q3=B, E12), and permanent error retry stop', async () => {
  const f = makeStore();
  const anchorsRoot = join(f.root, 'anchors');
  mkdirSync(anchorsRoot, { recursive: true, mode: 0o700 });
  try {
    const hostId = f.insertHost('h1');
    const registry = {
      map: new Map(),
      async register(spec) { const id = `dsh-${spec.name}`; this.map.set(id, { id, sessions: [] }); return { id }; },
      get(id) { return this.map.get(id); },
      async listSessions(id) { return this.map.get(id)?.sessions ?? []; },
      async unregister(id) { this.map.delete(id); },
    };
    let scheduledTimers = 0;
    const timers = {
      set(fn, ms) { scheduledTimers += 1; return setTimeout(fn, ms); },
      clear(timer) { clearTimeout(timer); },
    };
    const fakeHosts = {
      environments: new Map(),
      onEvent() { return () => {}; },
      get(principal, id) { return { host_id: id, state: HostState.ready, generation: 1, name: id }; },
      async openEnvironment() { throw new StudioError('ssh-auth-failed', 'permission denied'); },
      async closeEnvironment() {},
    };
    const router1 = new SessionRouter();
    const wp1 = new WorkspaceProvider({ store: f.store, hosts: fakeHosts, router: router1, registry, anchorsRoot, timers });

    // Insert a stuck failed workspace (Q3=B) and verify remove() cleans it & frees the root.
    const failedAnchor = join(anchorsRoot, 'ws-failed');
    mkdirSync(failedAnchor, { recursive: true });
    f.store.db.prepare(
      `INSERT INTO workspaces(workspace_id,principal_id,name,host_id,remote_root,anchor_path,state,created_at,updated_at)
       VALUES('ws-failed',?,'broken',?,'/srv/app',?,?,'t','t')`,
    ).run(f.principal, hostId, failedAnchor, EnvironmentState.failed);
    await wp1.remove(f.principal, 'ws-failed');
    const deadRow = f.store.db.prepare('SELECT state,tombstone FROM workspaces WHERE workspace_id=?').get('ws-failed');
    assert.deepEqual({ state: deadRow.state, tombstone: deadRow.tombstone }, { state: EnvironmentState.removed, tombstone: 1 });
    assert.throws(() => router1.forCwd(failedAnchor), code('workspace-removed'), 'removed workspace fails closed immediately');
    assert.throws(() => router1.serving(failedAnchor), code('workspace-removed'));

    // Fresh process restart: reconcile() MUST restore persistent tombstones into the brand-new router (Q2=B, I3).
    const router2 = new SessionRouter();
    const wp2 = new WorkspaceProvider({ store: f.store, hosts: fakeHosts, router: router2, registry, anchorsRoot, timers });
    const readyAnchor = join(anchorsRoot, 'ws-ready');
    mkdirSync(readyAnchor, { recursive: true });
    f.store.db.prepare(
      `INSERT INTO workspaces(workspace_id,principal_id,name,host_id,remote_root,anchor_path,state,created_at,updated_at)
       VALUES('ws-ready',?,'live',?,'/srv/app',?,?,'t','t')`,
    ).run(f.principal, hostId, readyAnchor, EnvironmentState.ready);

    const reconciled = await wp2.reconcile();
    await reconciled.settled;
    assert.equal(reconciled.tombstones, 1);
    assert.throws(() => router2.forCwd(failedAnchor), code('workspace-removed'), 'tombstone restored after restart');
    assert.equal(wp2.get(f.principal, 'ws-ready').connection.code, 'ssh-auth-failed');
    assert.equal(scheduledTimers, 0, 'permanent error ssh-auth-failed must NOT schedule infinite retry timers');
    await wp2.dispose();
  } finally { f.close(); }
});

test('installClientAssets serves all 5 panel assets with admission check and method guard', () => {
  const routes = new Map();
  const webServer = {
    register(entry) {
      routes.set(entry.path, entry.handler);
      return () => routes.delete(entry.path);
    },
  };
  let admitted = true;
  const dispose = installClientAssets({ webServer, admit: () => admitted });
  assert.equal(routes.size, 5);
  const invoke = (path, method = 'GET') => {
    const res = { statusCode: 0, headers: {}, body: null, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b; } };
    routes.get(path)({ method }, res);
    return res;
  };
  const css = invoke('/agent-studio-assets/styles.css');
  assert.equal(css.statusCode, 200);
  assert.match(css.headers['content-type'], /text\/css/);
  assert.ok(css.body.length > 100);
  const js = invoke('/agent-studio-assets/i18n.mjs');
  assert.equal(js.statusCode, 200);
  assert.match(js.headers['content-type'], /text\/javascript/);
  assert.equal(invoke('/agent-studio-assets/i18n.mjs', 'POST').statusCode, 405);
  admitted = false;
  assert.equal(invoke('/agent-studio-assets/i18n.mjs').statusCode, 403);
  dispose();
  assert.equal(routes.size, 0);
});

test('WorkspaceTransfers and WorkspaceGit refresh handles after same-generation workspace reconnect', () => {
  const router = new SessionRouter();
  const transfers = new WorkspaceTransfers(router);
  const git = new WorkspaceGit(router);
  const anchor = '/tmp/anchor-reconnect';
  const fs1 = { id: 'fs1' }, sub1 = { spawn: () => 'sub1' };
  const fs2 = { id: 'fs2' }, sub2 = { spawn: () => 'sub2' };

  router.bindWorkspace(anchor, { key: 'ws:1#1', root: '/srv/app', fs: fs1, raw: fs1, subprocess: sub1, node: '/usr/bin/node', local: true });
  const t1 = transfers.for(anchor);
  const g1 = git.for(anchor);
  assert.equal(t1.fs, fs1);
  assert.equal(transfers.for(anchor), t1, 'cached while same binding lives');
  assert.equal(git.for(anchor), g1);

  // Reconnect on the SAME host generation keeps key="ws:1#1" but replaces fs/subprocess handles.
  router.bindWorkspace(anchor, { key: 'ws:1#1', root: '/srv/app', fs: fs2, raw: fs2, subprocess: sub2, node: '/usr/bin/node', local: true });
  const t2 = transfers.for(anchor);
  const g2 = git.for(anchor);
  assert.notEqual(t2, t1, 'transfer handle must refresh on reconnect');
  assert.equal(t2.fs, fs2);
  assert.notEqual(g2, g1, 'git service must refresh on reconnect');
});

test('#55 kernel: accelerateFs evicts non-directory refreshes and SessionRouter disposes polling watches on suspend/rebind', async () => {
  let now = 0;
  let dirState = { type: 'directory', version: 'd1' };
  const base = {
    async stat() { return dirState; },
    async lstat() { return dirState; },
    async resolve(p) { return { targetKey: p }; },
  };
  const acc = accelerateFs(base, { clock: () => now, directoryTtlMs: 100, maxStaleMs: 5000 });
  assert.equal((await acc.stat({ targetKey: '/d' })).type, 'directory');
  dirState = { type: 'file', size: 3, version: 'f1' };
  now = 200;
  await acc.stat({ targetKey: '/d' }); // triggers background refresh
  await new Promise(r => setImmediate(r));
  assert.equal((await acc.stat({ targetKey: '/d' })).type, 'file', 'non-directory refresh must evict directories cache');

  const timers = [];
  const watched = withPollingWatch(base, {
    intervalMs: 1000,
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; },
    clearTimer: t => { if (t) t.cleared = true; },
  });
  await watched.watch({ targetKey: '/d' }, () => {}, new AbortController().signal);
  assert.equal(timers.filter(t => !t.cleared).length, 1);
  watched.dispose();
  assert.equal(timers.filter(t => !t.cleared).length, 0, 'dispose() clears all active polling timers');

  const router = new SessionRouter();
  const rTimers = [];
  const sub = { spawn() {} };
  const bind = key => router.bindWorkspace('/tmp/anchor-watch-55', {
    key, root: '/srv/app', fs: base, subprocess: sub,
    watch: {
      intervalMs: 1000,
      setTimer: (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; rTimers.push(t); return t; },
      clearTimer: t => { if (t) t.cleared = true; },
    },
  });
  const e1 = bind('ws:1');
  await e1.fs.watch({ targetKey: '/srv/app' }, () => {}, new AbortController().signal);
  assert.equal(rTimers.filter(t => !t.cleared).length, 1);
  bind('ws:2');
  assert.equal(rTimers.filter(t => !t.cleared).length, 0, 'rebinding workspace disposes old polling watchers');
});

test('#59 kernel: RemoteBackendAdapter deduplicates seq/preserves delta/replays tool_call/wakes on abort, and coordinator supports pre-send lease reclaim & GC', async () => {
  const f = makeStore();
  try {
    let listener = null;
    const coord = {
      async dispatchAgentRun() { return { run_id: 'r-59', state: RunState.running }; },
      subscribe(_id, fn) { listener = fn; return () => { listener = null; }; },
      get() { return { run_id: 'r-59', native_session_id: 'ns-59' }; },
      async controlAgentRun(_p, req) {
        if (req.command === 'attach') {
          listener?.({ seq: 1, kind: 'assistant_delta', data: { delta: 'Hel' } });
          listener?.({ seq: 2, kind: 'tool_call', data: { id: 'tc1', name: 'read', args: { p: 'a' } } });
          return {
            run: { run_id: 'r-59', state: RunState.running, native_session_id: 'ns-59' },
            events: [
              { seq: 1, kind: 'assistant_delta', data: { delta: 'Hel' } },
              { seq: 2, kind: 'tool_call', data: { id: 'tc1', name: 'read', args: { p: 'a' } } },
            ],
          };
        }
        return { interrupted: true };
      },
    };
    const adapter = new RemoteBackendAdapter({
      coordinator: coord, principal: f.principal,
      modelsForBackend: async () => [],
      resolveSessionEnv: async () => ({ environment_id: 'ws-59' }),
    });
    const ac = new AbortController();
    const got = [];
    for await (const chunk of adapter.stream({ provider: 'studio:codex', model: 'm', sessionId: 's', messages: [{ role: 'user', content: 'hi' }], signal: ac.signal })) {
      got.push(chunk);
      if (chunk.type === 'tool-call') {
        listener?.({ seq: 3, kind: 'assistant_delta', data: { delta: 'lo' } });
        ac.abort();
      }
    }
    assert.deepEqual(got.filter(c => c.type === 'text-delta').map(c => c.text), ['Hel', 'lo']);
    assert.equal(got.filter(c => c.type === 'tool-call').length, 1);
    assert.equal(got.at(-1).type, 'finish');

    // Coordinator pre-send input lease reclaim + workspace GC (#59).
    let nowMs = 10_000;
    let sendCalls = 0;
    const daemon = {
      onEvent() {},
      async startAgent(p) { return { run_id: p.run_id, state: RunState.running, last_seq: 1 }; },
      async attachAgent(id) { return { run_id: id, state: RunState.running, last_seq: 1, truncated: false, events: [] }; },
      async sendInput() { sendCalls += 1; return { accepted: true }; },
    };
    const realCoord = new AgentRunCoordinator({ store: f.store, resolveEnv: async () => ({ daemon, workdir: f.root }), interruptLeaseMs: 1000, clock: () => nowMs });
    const run = await realCoord.dispatchAgentRun(f.principal, { op_id: 'op-gc-1', environment_id: 'ws-gc', session_id: 's-gc', backend: 'codex', prompt: 'hi' });
    // Seed an expired pre-send input claim (crashed before sendInput) -> reclaimable!
    const preKey = `agent_control_op:${f.principal}:op-presend`;
    const fp = JSON.stringify({ run_id: run.run_id, command: 'input', text: 'go', eof: false });
    f.store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(preKey, JSON.stringify({
      op_id: 'op-presend', claim_id: 'old-c', principal_id: f.principal, run_id: run.run_id, command: 'input',
      fp, status: 'pending', pre_send: true, lease_expires_at: 5000,
    }));
    const sentRes = await realCoord.controlAgentRun(f.principal, { op_id: 'op-presend', run_id: run.run_id, command: 'input', text: 'go' });
    assert.equal(sentRes.accepted, true);
    assert.equal(sendCalls, 1);

    const pruned = realCoord.pruneWorkspace('ws-gc');
    assert.equal(pruned.runsRemoved, 1);
    assert.ok(pruned.opsRemoved >= 2);
    assert.equal(realCoord.list(f.principal, { environment_id: 'ws-gc' }).length, 0);
  } finally { f.close(); }
});
