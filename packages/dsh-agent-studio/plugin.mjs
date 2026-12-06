// Agent Studio v0.5 plugin: central dsh control plane reaching registered hosts & Docker --network none sandboxes.
// Pure dsh plugin (N4: 0 lines modifying dsh core), compatible with dsh-better-sidebar & ds-harness-remote.
import { mkdirSync, chmodSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { EnvironmentKind, EnvironmentState, Store, StudioError, requireThat } from './store.mjs';
import { HostProvider } from './providers/host-provider.mjs';
import { WorkspaceProvider } from './providers/workspace-provider.mjs';
import { createWorkspaceInUseCheck } from './providers/workspace-helpers.mjs';
import { SessionRouter, routeWorkspaceFiles, routeHostSubprocess } from './router/session-router.mjs';
import { routeAgentServices, routeWorkingDirectory, routeAgentEntryPoints, routeSessionRequests, routeToolCalls } from './router/agent-routing.mjs';
import { routePresentation } from './router/presentation.mjs';
import { createActs } from './router/agent-act.mjs';
import { AgentRunCoordinator } from './router/agent-run.mjs';
import { installDshLlmBridge } from './cli/dsh-llm-bridge.mjs';
import { DaemonDeployer, createSshDaemonConnector } from './hosts/daemon-deployer.mjs';
import { BootstrapService, installBootstrapRoutes } from './hosts/bootstrap-service.mjs';
import { DaemonHub } from './hosts/daemon-hub.mjs';
import { installShims } from './shims.mjs';
import { WorkspaceGit } from './git/host-git.mjs';
import { WorkspaceTransfers } from './transfer/file-transfer.mjs';
import { installSidebarBridge, SIDEBAR_API } from './sidebar/bridge.mjs';
import { installClientAssets } from './client/assets.mjs';
import { ProfileService, BACKEND_PROTOCOLS } from './profiles/profile-service.mjs';
import { createRpcDispatcher } from './cli/rpc-dispatch.mjs';
import { installOrchestratorTools, validateBackendModel } from './cli/orchestrator-tools.mjs';
import { resolveDshHome, resolveAgentsHome } from '@deepseek-ai/dsh-home-paths';
import { applyHunks } from '@deepseek-ai/dsh-fs-patch';

export const name = 'agent-studio';
export const inject = [
  'connection', 'webServer', 'typertGateway', 'workspaceFiles', 'subprocess', 'workspaceRegistry',
  'sessions', 'agents', 'fs', 'sandbox', 'sandboxPolicy', 'workingDirectory',
];

function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

export async function apply(ctx, config = {}) {
  const root = config.root ?? process.env.AGENT_STUDIO_ROOT;
  const modules = config.modules ?? process.env.AGENT_STUDIO_SSH_MODULES;
  requireThat(typeof root === 'string' && root.startsWith('/'), 'studio-root-required', 'set config.root or AGENT_STUDIO_ROOT to an absolute directory');
  if (modules !== undefined) {
    requireThat(typeof modules === 'string' && modules.startsWith('/'), 'ssh-modules-required', 'set config.modules or AGENT_STUDIO_SSH_MODULES to an absolute path when using SSH fallback');
  }
  privateDirectory(root);
  const anchorsRoot = join(root, 'anchors');
  privateDirectory(anchorsRoot);
  const shims = installShims(root);
  for (const stale of ['ready.json', 'login.url']) rmSync(join(root, stale), { force: true });

  const store = new Store(root);
  const hosts = new HostProvider({
    store, modules, residentSearch: config.residentSearch !== false,
    getDaemon: id => daemons?.getClient(id),
    applyPatchHunks: applyHunks,
  });
  const router = new SessionRouter();
  let credentialProvider;
  let workspaces;
  let daemons;

  async function syncBoundHosts(hostIds, { reconnect = false } = {}) {
    await Promise.allSettled(hostIds.map(async host_id => {
      await profiles.refresh(host_id);
      await daemons?.syncHostProfile(host_id);
      if (reconnect) await workspaces?.reconnectHost(host_id);
    }));
  }

  const profiles = new ProfileService({
    store,
    credentials: () => credentialProvider,
  });

  const daemonDistDir = config.daemonDistDir ?? process.env.AGENT_STUDIO_DAEMON_DIST ?? new URL('../../daemon/dist', import.meta.url).pathname;
  daemons = new DaemonDeployer({
    store,
    profiles,
    distDir: daemonDistDir,
    connectFn: config.daemonConnect ?? createSshDaemonConnector({ distDir: daemonDistDir }),
  });

  // Zero-SSH primary transport: Go Host Daemons dial OUT to /agent-studio/daemon-ws (Q12); SSH stays an optional fallback.
  const daemonHub = new DaemonHub({
    root, store, daemons, logger: ctx.logger,
    onHostOnline: async host_id => {
      await syncBoundHosts([host_id], { reconnect: false });
      await workspaces?.reconnectSuspendedOnHost(host_id);
    },
    onIdentityMismatch: async (host_id, generation) => {
      await hosts.closeHost(host_id);
      hosts.emit({ type: 'generation', host_id, generation });
    },
  });

  const bootstrap = new BootstrapService({
    hosts,
    profiles,
    daemons,
    daemonHub,
    distDir: daemonDistDir,
    getOrigin: () => ctx.webServer.getOrigin(),
    syncBoundHosts,
  });

  ctx.inject(['credentials'], scope => {
    credentialProvider = scope.credentials;
    scope.on('credentials/reference-updated', () => {
      const bound = store.db.prepare('SELECT host_id FROM host_profiles').all().map(row => row.host_id);
      void syncBoundHosts(bound, { reconnect: false })
        .catch(error => ctx.logger.warn('agent-studio: credential refresh failed: %s', error?.message ?? String(error)));
    });
    scope.effect(() => () => { credentialProvider = undefined; });
  });

  let coordinator;
  workspaces = new WorkspaceProvider({
    store, hosts, router, registry: ctx.workspaceRegistry, anchorsRoot, profiles, daemons,
    getCoordinator: () => coordinator,
    retry: config.retry ?? { minMs: 1000, maxMs: 30000 }, watch: config.watch,
    inUse: createWorkspaceInUseCheck({
      sessions: ctx.sessions,
      agents: ctx.agents,
      workingDirectory: ctx.workingDirectory,
      workspaceRegistry: ctx.workspaceRegistry,
      router,
      querySessionActivity: typeof ctx.waterfall === 'function'
        ? sessionId => ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
        : undefined,
      getCoordinator: () => coordinator,
      daemons,
    }),
  });

  coordinator = new AgentRunCoordinator({
    store,
    checkModel: (profileContent, backend, model) => validateBackendModel(profileContent, backend, model),
    resolveEnv: async (principal, environment_id) => {
      const ws = workspaces.get(principal, environment_id);
      const daemon = daemons.getClient(ws.host_id) ?? await daemons.ensureConnected(ws.host_id);
      const fresh = workspaces.get(principal, environment_id);
      const pid = profiles.assigned(fresh.host_id);
      return {
        workspace: fresh,
        daemon,
        workdir: fresh.kind === 'sandbox' ? '/workspace' : fresh.remote_root,
        container_id: fresh.container_id ?? undefined,
        profileContent: pid ? profiles.get(principal, pid).content : undefined,
      };
    },
  });

  const routing = routeWorkspaceFiles(ctx.workspaceFiles, router);
  const spawning = routeHostSubprocess(ctx.subprocess, router);
  const acts = createActs({ router, initiator: () => ctx.agents.currentInitiator() });
  const centralRoots = [resolveDshHome(config.dshHome), resolveAgentsHome(config.agentsHome), process.env.DSH_BUNDLED_SKILL_DIR, ...(config.centralRoots ?? [])].filter(Boolean);
  const agentServices = routeAgentServices({ fs: ctx.fs, sandbox: ctx.sandbox, sandboxPolicy: ctx.sandboxPolicy, subprocess: ctx.subprocess }, router, acts, { centralRoots });
  const workingDirectory = routeWorkingDirectory(ctx.workingDirectory, router, acts);
  routeToolCalls(ctx, acts);
  routePresentation(ctx, router);

  let terminal = { dispose() {} };
  ctx.inject(['terminalController'], scope => {
    terminal = routeAgentEntryPoints(scope.terminalController, acts);
    scope.effect(() => () => { terminal.dispose(); terminal = { dispose() {} }; });
  });

  let skillPicker = { dispose() {} };
  ctx.inject(['sessionSkillCatalog', 'sessionPersistence'], scope => {
    skillPicker = routeSessionRequests(scope.sessionSkillCatalog, { agents: ctx.agents, persistence: scope.sessionPersistence }, acts, ['list']);
    scope.effect(() => () => { skillPicker.dispose(); skillPicker = { dispose() {} }; });
  });

  const sessionDefaults = new Map();

  // Zero-fork real dsh-llm LlmAdapter covering external 4 Code Agent backends via Go Host Daemon (N4).
  ctx.inject(['llm'], scope => {
    const reg = installDshLlmBridge(scope, {
      coordinator,
      principal: store.principal,
      sessionDefaults,
      modelsForBackend: backend => {
        const allowed = BACKEND_PROTOCOLS[backend] ?? [];
        const items = [];
        for (const prof of profiles.list(store.principal)) {
          for (const [route, spec] of Object.entries(prof.content?.model_config?.providers ?? {})) {
            if (!allowed.includes(spec.api)) continue;
            for (const m of spec.models ?? []) {
              const id = typeof m === 'string' ? m : m?.id;
              if (id) items.push({
                id: `${route}/${id}`,
                name: `${route}/${id}`,
                ...(typeof m === 'object' && m?.contextWindow ? { contextWindow: m.contextWindow } : {}),
                ...(typeof m === 'object' && m?.reasoningEfforts ? { reasoningEfforts: m.reasoningEfforts } : {}),
              });
            }
          }
        }
        return items;
      },
      resolveSessionEnv: sessionId => {
        const live = ctx.sessions.get(sessionId);
        const cwd = live ? (ctx.workingDirectory?.get(live) ?? live.header?.cwd) : undefined;
        const hit = cwd ? router.locate(cwd) : undefined;
        const ws = hit ? workspaces.list(store.principal).find(w => w.anchor_path === hit.anchor) : undefined;
        return ws ? { environment_id: ws.workspace_id } : undefined;
      },
    });
    scope.effect(() => () => reg.dispose());
  });

  ctx.effect(() => async () => {
    terminal.dispose(); workingDirectory.dispose(); agentServices.dispose();
    spawning.dispose(); routing.dispose(); daemonHub.dispose(); daemons.dispose();
    await workspaces.dispose(); await hosts.dispose(); store.close();
  }, 'agent-studio: routing, connections and database');

  const started = await workspaces.reconcile();
  ctx.logger.info('agent-studio: %d workspace(s) reconnecting', started.workspaces);

  const diagnosticSessions = new Map(), diagnosticWatches = new Map();
  const git = new WorkspaceGit(router);
  const transfers = new WorkspaceTransfers(router);
  ctx.effect(() => () => transfers.dispose(), 'agent-studio: running uploads');

  ctx.effect(() => installSidebarBridge({
    webServer: ctx.webServer,
    admit: req => {
      const connection = ctx.connection;
      if (typeof connection.requestRejection === 'function') return connection.requestRejection(req) === undefined;
      const verdict = connection.admit(req);
      return !(verdict !== null && typeof verdict === 'object' && 'rejection' in verdict);
    },
    session: sessionId => {
      const live = ctx.sessions.get(sessionId);
      const cwd = live === undefined ? undefined : (ctx.workingDirectory?.get(live) ?? live.header?.cwd);
      const hit = cwd ? router.locate(cwd) : undefined;
      if (hit === undefined) return undefined;
      const workspace = workspaces.list(store.principal, { include_failed: true }).find(entry => entry.anchor_path === hit.anchor)
        ?? { anchor_path: hit.anchor, host_id: null, state: EnvironmentState.removed };
      return { sessionId, cwd, anchor: hit.anchor, workspace };
    },
    files: anchor => transfers.for(anchor),
    git: anchor => git.for(anchor),
    credentials: current => current.workspace.kind === EnvironmentKind.sandbox
      ? profiles.gitHosts(current.workspace.host_id).map(host => ({ host }))
      : profiles.gitCredentials(current.workspace.host_id),
    original: () => ctx.webServer.prefixes?.get(SIDEBAR_API.replace(/\/$/, ''))?.handler,
  }), 'agent-studio: Sidebar bridge for host workspaces');

  const dispatch = createRpcDispatcher({
    ctx, store, hosts, workspaces, router, profiles, git, transfers,
    daemons, daemonHub, bootstrap, coordinator, sessionDefaults, syncBoundHosts,
    getCredentialProvider: () => credentialProvider,
    loadPreStepModules: () => Promise.all([import('@deepseek-ai/dsh-llm'), import('@deepseek-ai/dsh-scope')]),
    diagnosticSessions, diagnosticWatches,
  });

  const READ_ONLY = /^status$|\.(?:list|get|check|describe|browse|status|log|branches|diff|download|chunk|select|export|info|inspect)$/;
  const ORIGINS = new Set(['cli', 'mcp', 'orchestrator']);
  const principalOf = peer => { requireThat(peer?.principal?.kind === 'owner', 'unauthorized'); return store.principal; };

  async function rpc(method, input, signal, peer) {
    let principal;
    try {
      principal = principalOf(peer);
      requireThat(!signal?.aborted, 'cancelled');
      let via;
      if (input !== null && typeof input === 'object' && !Array.isArray(input) && Object.hasOwn(input, '_via')) {
        via = input._via;
        requireThat(ORIGINS.has(via), 'invalid-input', '_via');
        input = Object.fromEntries(Object.entries(input).filter(([key]) => key !== '_via'));
      }
      const value = await dispatch(method, input, signal, principal);
      if (via !== undefined && !READ_ONLY.test(String(method))) store.audit(principal, 'rpc.external', String(method).slice(0, 100), via, {});
      return { ok: true, value };
    } catch (error) {
      const code = error instanceof StudioError ? error.code : 'internal';
      store.audit(principal ?? 'unauthenticated', 'rpc.denied', String(method).slice(0, 100), 'denied', { code });
      if (!(error instanceof StudioError)) ctx.logger.error('agent-studio RPC failed (%s): %s', method, error);
      return { ok: false, error: { code: `agent-studio/${code}`, message: error instanceof StudioError ? error.message : process.env.AGENT_STUDIO_DIAGNOSTICS === '1' ? String(error?.stack ?? error) : 'Operation failed; see the server log', details: {} } };
    }
  }

  // Layer 2 Central Orchestrator `studio_*` tools (only mounted when ctx.tools exists; zero collision with ds-harness-remote).
  ctx.inject(['tools'], scope => {
    const installed = installOrchestratorTools(scope, {
      invoke: async (method, payload, signal) => {
        const res = await rpc(method, payload, signal, { principal: { kind: 'owner' } });
        if (!res.ok) throw new StudioError(res.error.code.replace(/^agent-studio\//, ''), res.error.message);
        return res.value;
      },
    });
    scope.effect(() => () => installed.dispose());
  });

  ctx.effect(() => ctx.connection.rpc.handle('/agent-studio-rpc', rpc), 'agent-studio: authenticated RPC');
  ctx.effect(() => installClientAssets({ webServer: ctx.webServer, admit: req => ctx.connection.admit(req) }), 'agent-studio: client assets');
  ctx.effect(() => installBootstrapRoutes({ webServer: ctx.webServer, bootstrap }), 'agent-studio: one-liner host bootstrap endpoints');
  ctx.effect(() => daemonHub.mount(ctx.webServer), 'agent-studio: Reverse WebSocket daemon hub');

  void ctx.loader.await().then(() => {
    const origin = ctx.webServer.getOrigin();
    const loginFile = join(root, 'login.url');
    writeFileSync(loginFile, `${ctx.connection.authenticatedUrl(`${origin}/`)}\n`, { mode: 0o600 });
    chmodSync(loginFile, 0o600);
    const readyTemp = join(root, 'ready.json.tmp');
    writeFileSync(readyTemp, JSON.stringify({ pid: process.pid, origin, login_file: loginFile, root, shims }, null, 2), { mode: 0o600 });
    renameSync(readyTemp, join(root, 'ready.json'));
  }).catch(error => { ctx.logger.error('agent-studio readiness failed: %s', error); process.exitCode = 1; });
}
