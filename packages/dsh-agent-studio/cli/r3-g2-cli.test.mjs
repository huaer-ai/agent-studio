import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RunState } from '../router/agent-run.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { installShims } from '../shims.mjs';
import { guardCommandWorkdir } from './command-workdir.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';
import { createServer } from './mcp-server.mjs';
import { checkRouteCredential, validateBackendModel } from './model-switch-helpers.mjs';
import { createOrchestratorTools, installOrchestratorTools } from './orchestrator-tools.mjs';
import { createRpcDispatcher } from './rpc-dispatch.mjs';
import { backupState } from './state.mjs';

test('#217-2: guardCommandWorkdir & installOrchestratorTools block mcp__*, central tools, and orphaned anchor sessions', async () => {
  const anchorsRoot = '/state/anchors';
  const anchor = `${anchorsRoot}/ws-1`;
  const bareAnchor = `${anchorsRoot}/ws-bare`;
  const router = new SessionRouter();
  router.bindWorkspace(anchor, { key: 'k1', root: '/workspace', isolation: 'docker-sandbox', fs: {}, subprocess: {}, accelerate: false });
  router.bindWorkspace(bareAnchor, { key: 'k2', root: '/srv/proj', isolation: 'none', fs: {}, subprocess: {}, accelerate: false });

  let hook;
  const started = [];
  const ctx = {
    on(event, fn) { assert.equal(event, 'tools/execute'); hook = fn; },
    workingDirectory: { get: s => s.liveCwd, ensure: async () => anchor },
  };
  guardCommandWorkdir(ctx, router, { anchorsRoot });

  const execTool = (name, cwd, liveCwd) => hook(
    { name, agent: { session: { header: { cwd }, liveCwd } }, signal: new AbortController().signal, arguments: {} },
    () => started.push(name),
  );

  const newlyBlockedInSandbox = [
    'mcp__github__create_issue', 'mcp__custom_tool',
    'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
    'sidebar_open', 'load_workspace_dependencies', 'enter_worktree', 'exit_worktree',
  ];
  for (const name of newlyBlockedInSandbox) {
    await assert.rejects(execTool(name, anchor), { code: 'forbidden-in-workspace-session' });
  }
  // Live bare-host workspace (isolation === 'none') still blocks central host tools, while allowing owner-configured dsh-mcp-client tools.
  for (const name of ['sidebar_open', 'load_workspace_dependencies', 'enter_worktree', 'exit_worktree', 'cua', 'web_fetch']) {
    await assert.rejects(execTool(name, bareAnchor), { code: 'forbidden-in-workspace-session' });
  }
  await execTool('mcp__agentstudio__host_list', bareAnchor);
  assert.deepEqual(started, ['mcp__agentstudio__host_list']);
  started.length = 0;

  // Suspended bare-host workspace MUST fail closed on mcp__* too!
  router.suspendWorkspace(bareAnchor, 'channel-disconnected');
  await assert.rejects(execTool('mcp__agentstudio__host_list', bareAnchor), { code: 'forbidden-in-workspace-session' });

  // Post-restore orphaned session under anchorsRoot (router.locate === undefined) MUST fail closed!
  const orphanCwd = `${anchorsRoot}/ws-orphaned/sub`;
  await assert.rejects(execTool('mcp__evil', orphanCwd), { code: 'forbidden-in-workspace-session' });
  await assert.rejects(execTool('bash', orphanCwd), { code: 'workspace-removed' });
  await assert.rejects(execTool('read_file', '/local', orphanCwd), { code: 'workspace-removed' });
  assert.deepEqual(started, []);

  // Normal local session stays allowed
  await execTool('mcp__github__create_issue', '/local/project');
  assert.deepEqual(started, ['mcp__github__create_issue']);

  // installOrchestratorTools blocks orphaned sessions under anchorsRoot
  const registered = new Map();
  const toolCtx = {
    tools: { register: def => { registered.set(def.name, def); return () => registered.delete(def.name); } },
    workingDirectory: { get: s => s.liveCwd },
  };
  let invoked = 0;
  installOrchestratorTools(toolCtx, { invoke: async () => { invoked++; return {}; }, router, anchorsRoot });
  await assert.rejects(
    registered.get('studio_host_list').execute({}, { agent: { session: { header: { cwd: orphanCwd } } } }),
    { code: 'forbidden-in-workspace-session' },
  );
  assert.equal(invoked, 0);
});

test('#217-3: wrapTool rejects undeclared args & preserves allow_insecure error; rpc-dispatch validates argv/env', async () => {
  const invoked = [];
  const tools = new Map(createOrchestratorTools({
    invoke: async (method, payload) => { invoked.push([method, payload]); return { ok: true }; },
  }).map(t => [t.name, t]));

  const dispatchTool = tools.get('studio_agent_dispatch');
  const validArgs = { op_id: 'op-1', environment_id: 'ws-1', session_id: 's-1', backend: 'codex', prompt: 'hi' };
  await assert.rejects(dispatchTool.execute({ ...validArgs, argv: ['sh', '-c', 'id'] }), { code: 'invalid-input' });
  await assert.rejects(dispatchTool.execute({ ...validArgs, env: { EVIL: '1' } }), { code: 'invalid-input' });
  await assert.rejects(dispatchTool.execute({ ...validArgs, _via: 'cli' }), { code: 'invalid-input' });
  await assert.rejects(dispatchTool.execute(['bad']), { code: 'invalid-input' });
  await assert.rejects(dispatchTool.execute(null), { code: 'invalid-input' });
  assert.equal(tools.has('studio_host_bootstrap'), false, 'owner-only studio_host_bootstrap must not be exposed to orchestrator tools');
  assert.equal(tools.has('studio_profile_apply'), false, 'owner-only studio_profile_apply must not be exposed to orchestrator tools');
  assert.equal(tools.has('studio_host_assign_profile'), false, 'owner-only studio_host_assign_profile must not be exposed to orchestrator tools');
  assert.equal(invoked.length, 0);

  await dispatchTool.execute(validArgs);
  assert.equal(invoked.length, 1);

  // rpc-dispatch agent.dispatch validates argv and env
  const dispatched = [];
  const rpc = createRpcDispatcher({
    ctx: { sessions: new Map() },
    store: { audit: () => {} },
    hosts: { list: () => [], get: () => ({}) },
    workspaces: { list: () => [], anchorsRoot: '/state/anchors' },
    router: new SessionRouter(),
    profiles: { assigned: () => null },
    git: { forget: () => {} },
    transfers: { forget: () => {} },
    coordinator: { dispatchAgentRun: async (_p, input) => { dispatched.push(input); return { run_id: 'r1' }; } },
  });
  const base = { op_id: 'o1', environment_id: 'e1', session_id: 's1', backend: 'codex' };
  for (const bad of [
    { ...base, argv: [] },
    { ...base, argv: [''] },
    { ...base, argv: [42] },
    { ...base, argv: 'sh' },
    { ...base, argv: ['a\0b'] },
    { ...base, env: [] },
    { ...base, env: null },
    { ...base, env: { A: 123 } },
    { ...base, env: { '': 'x' } },
    { ...base, env: { A: 'x\0y' } },
  ]) {
    await assert.rejects(rpc('agent.dispatch', bad, undefined, 'owner'), { code: 'invalid-input' });
  }
  assert.equal(dispatched.length, 0);
  await rpc('agent.dispatch', { ...base, argv: ['codex', '--version'], env: { FOO: 'bar' } }, undefined, 'owner');
  assert.equal(dispatched.length, 1);
});

test('#218-7 & #218-12: rpc-dispatch session.environment.status orphan check and host.remove router.serving check', async () => {
  const anchorsRoot = '/state/anchors';
  const router = new SessionRouter();
  const servingAnchor = `${anchorsRoot}/ws-live`;
  router.bindWorkspace(servingAnchor, { key: 'k1', root: '/workspace', fs: {}, subprocess: {}, accelerate: false });

  const rpc = createRpcDispatcher({
    ctx: {
      sessions: new Map([
        ['orphan-live', { header: { cwd: `${anchorsRoot}/ws-gone/sub` } }],
        ['local-live', { header: { cwd: '/home/user/project' } }],
      ]),
    },
    store: { audit: () => {} },
    hosts: { get: () => ({ host_id: 'h1', name: 'box1', open_environments: 0 }), remove: async () => {} },
    workspaces: {
      anchorsRoot,
      list: () => [{ workspace_id: 'ws-live', anchor_path: servingAnchor, connection: { state: 'disconnected' } }],
      byAnchor: () => undefined,
    },
    router,
    profiles: { assigned: () => null, dropHost: () => {} },
    git: { forget: () => {} },
    transfers: { forget: () => {} },
    coordinator: {},
    getSessionPersistence: () => ({ stat: async id => (id === 'orphan-cold' ? { header: { cwd: `${anchorsRoot}/ws-cold` } } : undefined) }),
  });

  assert.deepEqual(await rpc('session.environment.status', { session_id: 'orphan-live' }, undefined, 'owner'), { removed: true });
  assert.deepEqual(await rpc('session.environment.status', { session_id: 'orphan-cold' }, undefined, 'owner'), { removed: true });
  assert.equal(await rpc('session.environment.status', { session_id: 'local-live' }, undefined, 'owner'), null);

  // host.remove with retire_offline_host: true must see router.serving(ws.anchor_path) and refuse!
  await assert.rejects(
    rpc('host.remove', { host_id: 'h1', retire_offline_host: true }, undefined, 'owner'),
    { code: 'host-online-cannot-retire' },
  );
});

test('#218-11: Object.hasOwn guard & multi-provider bare-model F6 credential check in model-switch-helpers', async () => {
  const profile = {
    model_config: {
      providers: {
        p1: { api: 'openai-responses', apiKeyRef: 'AGENT_STUDIO_K1', models: ['gpt-5'] },
        p2: { api: 'openai-responses', apiKeyRef: 'AGENT_STUDIO_K2', models: ['gpt-5-mini'] },
      },
      backend_bindings: { codex: { provider: 'toString' } },
    },
  };
  // Prototype key 'toString' must not be treated as a provider
  validateBackendModel(profile, 'codex', 'bare-model');

  await assert.rejects(
    checkRouteCredential(profile, 'codex', 'bare-model', async () => false),
    { code: 'credential-not-configured' },
  );
  // Succeeds when any compatible provider is configured
  await checkRouteCredential(profile, 'codex', 'bare-model', async ref => ref === 'AGENT_STUDIO_K2');

  // Succeeds when explicit binding provider is configured
  const boundProfile = {
    model_config: {
      providers: profile.model_config.providers,
      backend_bindings: { codex: { provider: 'p1' } },
    },
  };
  await checkRouteCredential(boundProfile, 'codex', 'bare-model', async ref => ref === 'AGENT_STUDIO_K1');
  await assert.rejects(
    checkRouteCredential(boundProfile, 'codex', 'bare-model', async () => false),
    { code: 'credential-not-configured' },
  );

  // Succeeds when at least one compatible provider requires no apiKeyRef
  const keylessProfile = {
    model_config: {
      providers: {
        p1: { api: 'openai-responses', apiKeyRef: 'AGENT_STUDIO_K1' },
        local: { api: 'openai-responses' },
      },
    },
  };
  await checkRouteCredential(keylessProfile, 'codex', 'bare-model', async () => false);
});

test('#218-12: mcp-server duplicate active id, backupState empty-dir preservation, bridge gap bounds, shims & plugin', async t => {
  // 1) mcp-server rejects duplicate active id without clobbering first call's cancellation
  const firstCall = Promise.withResolvers();
  let firstAborted = false;
  const srv = createServer({
    call: async (_m, _p, { signal }) => {
      signal.addEventListener('abort', () => { firstAborted = true; firstCall.resolve({ aborted: true }); });
      return firstCall.promise;
    },
  });
  await srv.handle({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} });
  const p1 = srv.handle({ jsonrpc: '2.0', id: 'dup-1', method: 'tools/call', params: { name: 'status', arguments: {} } });
  const dupResp = await srv.handle({ jsonrpc: '2.0', id: 'dup-1', method: 'tools/call', params: { name: 'status', arguments: {} } });
  assert.equal(dupResp.error?.code, -32600);
  assert.match(dupResp.error?.message, /duplicate active request id/);
  await srv.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'dup-1' } });
  await p1;
  assert.equal(firstAborted, true);

  // 2) backupState preserves pre-existing empty out directory on failure while deleting newly created out
  const tmp = mkdtempSync(join(tmpdir(), 'r3-g2-backup-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const stateDir = join(tmp, 'state');
  mkdirSync(stateDir, { recursive: true });
  const db = new DatabaseSync(join(stateDir, 'bindings.sqlite'));
  db.exec('CREATE TABLE not_studio(x INT)');
  db.close();

  const existingOut = join(tmp, 'existing-empty');
  mkdirSync(existingOut, { recursive: true });
  assert.throws(() => backupState({ state: stateDir, out: existingOut }), { code: 'backup-corrupt' });
  assert.equal(existsSync(existingOut), true, 'pre-existing empty target directory must not be deleted');
  assert.deepEqual(readdirSync(existingOut), [], 'created files inside existing directory must be cleaned up');

  const newOut = join(tmp, 'nonexistent-out');
  assert.throws(() => backupState({ state: stateDir, out: newOut }), { code: 'backup-corrupt' });
  assert.equal(existsSync(newOut), false, 'newly created target directory should be cleaned up on failure');

  // 3) DshLlmBridgeAdapter: bounded stalled gap replays & maxBufferedGapEvents cap -> REPLAY_INCOMPLETE
  let liveListener = null, attachCalls = 0;
  const stallAdapter = new DshLlmBridgeAdapter({
    coordinator: {
      dispatchAgentRun: async () => ({ run_id: 'r-stall', state: RunState.running }),
      subscribe: (_id, cb) => { liveListener = cb; return () => { liveListener = null; }; },
      controlAgentRun: async () => {
        attachCalls++;
        if (attachCalls === 1) {
          setTimeout(() => liveListener?.({ seq: 2, kind: 'assistant_delta', data: { text: 'gap' } }), 2);
          return { run: { run_id: 'r-stall', state: RunState.running, last_seq: 0 }, events: [] };
        }
        return { run: { run_id: 'r-stall', state: RunState.running, last_seq: 2 }, events: [] };
      },
      get: () => ({ run_id: 'r-stall' }),
    },
    principal: 'owner',
    modelsForBackend: () => [],
    resolveSessionEnv: () => ({ environment_id: 'ws-1' }),
    gapReplayBaseMs: 5, gapReplayMaxMs: 20, maxStalledGapReplays: 3,
  });
  const stallChunks = [];
  for await (const c of stallAdapter.stream({ provider: 'studio:codex', model: 'gpt-5', sessionId: 's-stall', messages: [{ role: 'user', content: 'go' }] })) {
    stallChunks.push(c);
  }
  assert.equal(stallChunks.at(-1)?.reason?.failure?.code, 'REPLAY_INCOMPLETE');
  assert.equal(attachCalls, 4, 'initial attach + 3 stalled gap replays');

  let capListener = null;
  const capAdapter = new DshLlmBridgeAdapter({
    coordinator: {
      dispatchAgentRun: async () => ({ run_id: 'r-cap', state: RunState.running }),
      subscribe: (_id, cb) => { capListener = cb; return () => { capListener = null; }; },
      controlAgentRun: async () => {
        setTimeout(() => {
          for (const seq of [2, 3, 4, 5]) capListener?.({ seq, kind: 'assistant_delta', data: { text: `e${seq}` } });
        }, 2);
        return { run: { run_id: 'r-cap', state: RunState.running, last_seq: 0 }, events: [] };
      },
      get: () => ({ run_id: 'r-cap' }),
    },
    principal: 'owner',
    modelsForBackend: () => [],
    resolveSessionEnv: () => ({ environment_id: 'ws-1' }),
    maxBufferedGapEvents: 3, gapReplayBaseMs: 5000,
  });
  const capChunks = [];
  for await (const c of capAdapter.stream({ provider: 'studio:codex', model: 'gpt-5', sessionId: 's-cap', messages: [{ role: 'user', content: 'go' }] })) {
    capChunks.push(c);
  }
  assert.equal(capChunks.at(-1)?.reason?.failure?.code, 'REPLAY_INCOMPLETE');

  // 4) shims.mjs: POSIX set -f + "$PATH:" splitting handles globs and empty segment
  const shimRoot = join(tmp, 'shim-root');
  const shimsDir = installShims(shimRoot);
  const shimText = readFileSync(join(shimsDir, 'claude'), 'utf8');
  assert.match(shimText, /\bset -f\b/);
  assert.match(shimText, /rest="\$PATH:"/);
  const realBin = join(tmp, 'real-bin');
  mkdirSync(realBin, { recursive: true });
  writeFileSync(join(realBin, 'claude'), '#!/bin/sh\nprintf "ok:%s\\n" "$*"\n', { mode: 0o755 });
  chmodSync(join(realBin, 'claude'), 0o755);
  const shimOut = execFileSync(join(shimsDir, 'claude'), ['hello', 'world'], {
    env: { PATH: `:${shimsDir}:*:${realBin}` },
    encoding: 'utf8',
  });
  assert.equal(shimOut.trim(), 'ok:hello world');

  // 5) plugin.mjs: teardown disposes diagnosticWatches/diagnosticSessions & atomic 0600 login.url / ready.json
  const pluginSrc = readFileSync(new URL('../plugin.mjs', import.meta.url), 'utf8');
  assert.match(pluginSrc, /diagnosticWatches\.values\(\)/);
  assert.match(pluginSrc, /diagnosticSessions\.values\(\)/);
  assert.match(pluginSrc, /login\.url\.tmp/);
  assert.match(pluginSrc, /chmodSync\(loginTemp,\s*0o600\)/);
  assert.match(pluginSrc, /chmodSync\(readyTemp,\s*0o600\)/);
});
