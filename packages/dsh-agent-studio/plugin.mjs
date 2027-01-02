// Agent Studio v0.5 plugin: central dsh control plane reaching registered hosts & Docker --network none sandboxes.
// Pure dsh plugin (N4: 0 lines modifying dsh core), compatible with dsh-better-sidebar & ds-harness-remote.
import { mkdirSync, chmodSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { EnvironmentKind, Store, StudioError, requireThat } from './store.mjs';
import { HostProvider } from './providers/host-provider.mjs';
import { WorkspaceProvider } from './providers/workspace-provider.mjs';
import { createWorkspaceInUseCheck } from './providers/workspace-helpers.mjs';
import { SessionRouter, routeWorkspaceFiles, routeHostSubprocess } from './router/session-router.mjs';
import { routeAgentServices, routeWorkingDirectory, routeAgentEntryPoints, routeSessionRequests, routeToolCalls } from './router/agent-routing.mjs';
import { routePresentation } from './router/presentation.mjs';
import { createActs } from './router/agent-act.mjs';
import { AgentRunCoordinator } from './router/agent-run.mjs';
import { installDshLlmBridge } from './cli/dsh-llm-bridge.mjs';
import { routeProjectMarkerProbes } from './cli/project-marker-probes.mjs';
import { guardCommandWorkdir } from './cli/command-workdir.mjs';
import { FsError } from '@deepseek-ai/dsh-fs';
import { DaemonDeployer, createSshDaemonConnector } from './hosts/daemon-deployer.mjs';
import { BootstrapService, installBootstrapRoutes } from './hosts/bootstrap-service.mjs';
import { DaemonHub } from './hosts/daemon-hub.mjs';
import { installShims } from './shims.mjs';
import { WorkspaceGit } from './git/host-git.mjs';
import { installWorkspaceChangesBridge } from './git/workspace-changes.mjs';
import { WorkspaceTransfers } from './transfer/file-transfer.mjs';
import { installSidebarBridge, SIDEBAR_API } from './sidebar/bridge.mjs';
import { createSandboxEditorGuard, resolveSidebarSession } from './sidebar/editor-guard.mjs';
import { installClientAssets } from './client/assets.mjs';
import { BACKEND_PROTOCOLS, ProfileService } from './profiles/profile-service.mjs';
import { REMOTE_PROVIDERS } from './router/remote-adapter.mjs';
import { createRpcDispatcher } from './cli/rpc-dispatch.mjs';
import { ORCHESTRATOR_TOOL_NAMES, installOrchestratorTools, validateBackendModel } from './cli/orchestrator-tools.mjs';
import { installSuperAgentLayer } from './cli/super-agent.mjs';
import { createThreeLayerRuntime } from './cli/three-layer-runtime.mjs';
import { resolveDispatchHarness } from './cli/v07-rpc.mjs';
import { AUDIT_PRUNE_INTERVAL_MS, DEFAULT_AUDIT_RETENTION_DAYS, auditRpcFailure, pruneAuditEvents, shouldSkipExternalAudit } from './cli/audit-hygiene.mjs';
import { createCoordinatorEnvResolver, createHostProfileSyncer, listCatalogModelsForBackend, mountOwnerRpc, storedSessionCwd, studioLoginUrl, workspaceFileScopes } from './cli/plugin-helpers.mjs';
import { withDshModelSyncProfiles } from './cli/dsh-model-sync-helpers.mjs';
import { createModelSyncAndCodeAgents } from './cli/code-agents-wire.mjs';
import { resolveBareHostBackendEnv } from './cli/code-agents-auth.mjs';
import { getExplicitSessionPermission, readDshPermissionPreset } from './cli/studio-ux-cockpit-rpc.mjs';
import { createWorkspaceImageStager } from './cli/dsh-llm-bridge-attachments.mjs';
import { assertSandboxBackendInstalled, createBridgeRunLifecycleHooks } from './cli/sandbox-tools-probe.mjs';
import { consumeSessionForkCarry, consumeWorkspaceHandoff } from './cli/worktree-handoff.mjs';
import { attachCheckpointRunId, createWorkspaceCheckpoint } from './git/checkpoint-ops.mjs';
import { OwnerEventHub, buildStudioEventSnapshot, createAutopilotRuntime, createNotifyRuntime, createPrReactions, createPreviewRuntime, createRunLineage, installOwnerEvents, publishMutatingRpcEvent, wireOwnerEvents } from './cli/owner-events.mjs';
import { OPS_PRUNE_INTERVAL_MS, installHealthRoutes, isVerboseErrorsEnabled } from './cli/health-routes.mjs';
import { execDaemonCommand } from './cli/fleet-ops.mjs';
import { triggerAutoPrewarmForHost } from './cli/sandbox-prewarm.mjs';
import { resolveDshHome, resolveAgentsHome } from '@deepseek-ai/dsh-home-paths';
import { applyHunks } from '@deepseek-ai/dsh-fs-patch';
import { SandboxUnavailableError } from '@deepseek-ai/dsh-sandbox';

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
  const STALE_READY_FILES = ['ready.json', 'ready.json.tmp', 'login.url', 'login.url.tmp'];
  const clearReadinessFiles = () => {
    for (const stale of STALE_READY_FILES) rmSync(join(root, stale), { force: true });
  };
  clearReadinessFiles();

  const store = new Store(root);
  const auditRetentionDays = config.auditRetentionDays ?? DEFAULT_AUDIT_RETENTION_DAYS;
  try { pruneAuditEvents(store, auditRetentionDays); }
  catch (err) { ctx.logger?.warn?.('agent-studio: startup audit prune failed: %s', err?.message ?? String(err)); }
  let disposed = false;
  const auditPruneTimer = setInterval(() => {
    if (disposed) return;
    try { pruneAuditEvents(store, auditRetentionDays); }
    catch (err) { ctx.logger?.warn?.('agent-studio: periodic audit prune failed: %s', err?.message ?? String(err)); }
  }, AUDIT_PRUNE_INTERVAL_MS);
  auditPruneTimer.unref?.();
  let credentialProvider, workspaces, daemons, daemonHub, bootstrap, profiles;
  const hosts = new HostProvider({
    store, modules, residentSearch: config.residentSearch !== false,
    getDaemon: id => daemons?.getClient(id),
    onRemove: (host_id, hostName, principal) => {
      daemons?.disconnectHost(host_id); daemonHub?.revokeHostToken(host_id);
      bootstrap?.revokeForHost?.(hostName, principal); profiles?.dropHost?.(host_id);
    },
    applyPatchHunks: applyHunks,
    sandboxUnavailable: detail => new SandboxUnavailableError('workspace-write', detail),
  });
  const router = new SessionRouter();
  profiles = new ProfileService({
    store, credentials: () => credentialProvider,
    onCatalogChange: protocols => {
      if (disposed) return;
      for (const provider of REMOTE_PROVIDERS) {
        if (BACKEND_PROTOCOLS[provider.slice('studio:'.length)].some(protocol => protocols.has(protocol))) ctx.emit('llm/models-updated', provider);
      }
    },
  });
  const syncBoundHosts = (hostIds, opts) => {
    if (disposed) return Promise.resolve({ central_saved: true, all_synced: true, synced: [], pending: [], failed: [], hosts: [] });
    return createHostProfileSyncer({
      profiles,
      daemons: {
        getClient: id => (disposed ? undefined : daemons?.getClient(id)),
        syncHostProfile: id => (disposed ? Promise.resolve({ synced: false, reason: 'daemon-not-connected' }) : daemons?.syncHostProfile(id)),
      },
      workspaces: { reconnectHost: id => (disposed ? Promise.resolve() : workspaces?.reconnectHost(id)) },
      store: { get db() { return disposed ? null : store.db; }, get principal() { return store.principal; }, audit: (...args) => { if (!disposed) store.audit(...args); } },
      logger: { warn: (...args) => { if (!disposed) ctx.logger?.warn?.(...args); } },
    })(hostIds, opts);
  };
  const onIdentityMismatch = async (host_id, generation) => {
    if (disposed) return;
    await hosts.closeHost(host_id);
    if (!disposed) hosts.emit({ type: 'generation', host_id, generation });
  };
  let dshModelSync, codeAgents, augmentSyncPayload, ensureFreshSubscription, attachCoordinator, onCredentialsMounted, disposeCodeAgents;
  const daemonDistDir = config.daemonDistDir ?? process.env.AGENT_STUDIO_DAEMON_DIST ?? new URL('../../daemon/dist', import.meta.url).pathname;
  daemons = new DaemonDeployer({
    store, profiles, distDir: daemonDistDir,
    connectFn: config.daemonConnect ?? createSshDaemonConnector({ distDir: daemonDistDir }),
    onIdentityMismatch,
    augmentSyncPayload: (host_id, payload) => (augmentSyncPayload ? augmentSyncPayload(host_id, payload) : payload),
  });
  ({ dshModelSync, codeAgents, augmentSyncPayload, ensureFreshSubscription, attachCoordinator, onCredentialsMounted, dispose: disposeCodeAgents } = createModelSyncAndCodeAgents({
    root, store, ctx, hosts, profiles, daemons, getCredentialProvider: () => credentialProvider, syncBoundHosts, isDisposed: () => disposed,
  }));

  let ownerEvents;
  // Zero-SSH primary transport: Go Host Daemons dial OUT to /agent-studio/daemon-ws (Q12); SSH stays an optional fallback.
  daemonHub = new DaemonHub({
    root, store, daemons, logger: ctx.logger,
    onHostOnline: async (host_id, client) => {
      if (disposed) return;
      const isCurrent = () => !disposed && (!client || daemons.getClient(host_id) === client);
      daemons.clearHostReconciled(host_id);
      ownerEvents?.publish({ topic: 'host', action: 'online', resource_id: host_id, detail: { host_id } });
      await syncBoundHosts([host_id], { reconnect: false });
      if (!isCurrent()) return;
      await workspaces?.reconnectSuspendedOnHost(host_id);
      if (!isCurrent()) return;
      daemons.markHostReconciled(host_id, client);
      ownerEvents?.publish({ topic: 'host', action: 'synced', resource_id: host_id, detail: { host_id } });
      void triggerAutoPrewarmForHost(store.principal, host_id, { hosts, profiles, daemons, store }, execDaemonCommand);
    },
    onHostOffline: host_id => {
      daemons.clearHostReconciled(host_id);
      if (disposed) return;
      ownerEvents?.publish({ topic: 'host', action: 'offline', resource_id: host_id, detail: { host_id } });
    },
    onIdentityMismatch,
  });

  bootstrap = new BootstrapService({
    hosts, profiles, daemons, daemonHub, distDir: daemonDistDir,
    getOrigin: () => ctx.webServer.getOrigin(), syncBoundHosts,
  });

  ctx.inject(['credentials'], scope => {
    credentialProvider = scope.credentials;
    onCredentialsMounted?.();
    scope.on('credentials/reference-updated', () => {
      if (disposed) return;
      const bound = store.db.prepare('SELECT host_id FROM host_profiles').all().map(row => row.host_id);
      void syncBoundHosts(bound, { reconnect: false })
        .catch(error => {
          if (disposed) return;
          ctx.logger.warn('agent-studio: credential refresh failed: %s', error?.message ?? String(error));
        });
    });
    scope.effect(() => () => { credentialProvider = undefined; });
  });

  const dshHome = resolveDshHome(config.dshHome);
  const centralRoots = [dshHome, resolveAgentsHome(config.agentsHome), process.env.DSH_BUNDLED_SKILL_DIR, ...(config.centralRoots ?? [])].filter(Boolean);
  let coordinator, transfers, git, workspaceChanges;
  workspaces = new WorkspaceProvider({
    store, hosts, router, registry: ctx.workspaceRegistry, anchorsRoot, dshHome, privateRoots: [root, ...centralRoots], profiles, daemons,
    getCoordinator: () => coordinator,
    onSuspend: anchor => { transfers?.forget?.(anchor); git?.forget?.(anchor); void workspaceChanges?.forgetAnchor?.(anchor); },
    retry: config.retry ?? { minMs: 1000, maxMs: 30000 }, watch: config.watch,
    inUse: createWorkspaceInUseCheck({
      sessions: ctx.sessions, agents: ctx.agents, workingDirectory: ctx.workingDirectory, workspaceRegistry: ctx.workspaceRegistry, router,
      querySessionActivity: typeof ctx.waterfall === 'function' ? sessionId => ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([])) : undefined,
      getCoordinator: () => coordinator, daemons,
    }),
  });

  coordinator = new AgentRunCoordinator({
    store,
    checkModel: (profileContent, backend, model) => validateBackendModel(profileContent, backend, model),
    resolveEnv: createCoordinatorEnvResolver({ workspaces, daemons, profiles, dshModelSync }),
  });
  attachCoordinator?.(coordinator);
  const opsPruneTimer = setInterval(() => {
    if (disposed) return;
    try { coordinator.pruneExpiredOps(); }
    catch (err) { ctx.logger?.warn?.('agent-studio: periodic agent op prune failed: %s', err?.message ?? String(err)); }
  }, OPS_PRUNE_INTERVAL_MS);
  opsPruneTimer.unref?.();
  const runLineage = createRunLineage({ coordinator, workspaces, store, daemons, ctx, getSessionPersistence: () => sessionPersistence });
  const effectiveProfiles = withDshModelSyncProfiles(profiles, dshModelSync);
  const sessionDefaults = new Map();
  const threeLayer = createThreeLayerRuntime({ ctx, router, store, workspaces, hosts, profiles: effectiveProfiles, daemons, runLineage, coordinator, sessionDefaults, getGit: () => git, dshModelSync, codeAgents, ensureFreshSubscription, deferWorkflowReconcile: true, logger: ctx.logger });
  const { projects, budgetLedger, centralBudgetPort, assistantMemory, assistantTriage, assistantTasks, playbooks, workflowEngine } = threeLayer;

  const routing = routeWorkspaceFiles(ctx.workspaceFiles, workspaceFileScopes(ctx.sessions, router));
  const spawning = routeHostSubprocess(ctx.subprocess, router);
  const acts = createActs({ router, initiator: () => ctx.agents.currentInitiator() });
  const agentServices = routeAgentServices({ fs: ctx.fs, sandbox: ctx.sandbox, sandboxPolicy: ctx.sandboxPolicy, subprocess: ctx.subprocess }, router, acts, { centralRoots });
  const markerProbes = routeProjectMarkerProbes(ctx.fs, router, acts, FsError);
  const workingDirectory = routeWorkingDirectory(ctx.workingDirectory, router, acts);
  routeToolCalls(ctx, acts);
  guardCommandWorkdir(ctx, router, { anchorsRoot: workspaces.anchorsRoot ?? anchorsRoot });
  routePresentation(ctx, router);
  workspaceChanges = installWorkspaceChangesBridge({ ctx, router, anchorsRoot });

  let terminal = { dispose() {} };
  ctx.inject(['terminalController'], scope => {
    terminal = routeAgentEntryPoints(scope.terminalController, acts);
    scope.effect(() => () => { terminal.dispose(); terminal = { dispose() {} }; });
  });

  let sessionPersistence;
  ctx.inject(['sessionPersistence'], scope => {
    sessionPersistence = scope.sessionPersistence;
    scope.effect(() => () => { sessionPersistence = undefined; });
  });

  let authConnection;
  ctx.inject(['connection:authentication'], scope => {
    authConnection = scope.connection;
    scope.effect(() => () => { authConnection = undefined; });
  });

  let skillPicker = { dispose() {} };
  ctx.inject(['sessionSkillCatalog', 'sessionPersistence'], scope => {
    skillPicker = routeSessionRequests(scope.sessionSkillCatalog, { agents: ctx.agents, persistence: scope.sessionPersistence }, acts, ['list']);
    scope.effect(() => () => { skillPicker.dispose(); skillPicker = { dispose() {} }; });
  });

  // Zero-fork real dsh-llm LlmAdapter covering external 4 Code Agent backends via Go Host Daemon (N4) + Q14/Q16 llm/stream & auxiliary triage slot.
  ctx.inject(['llm'], scope => {
    const llmHooks = threeLayer.mountLlmScope(scope, { router });
    const reg = installDshLlmBridge(scope, {
      coordinator, principal: store.principal, sessionDefaults,
      withDispatchMeta: (meta, fn) => runLineage.withDispatchMeta(meta, fn),
      // Upstream dsh-llm LlmAdapter.listModels(provider) takes no session/host context; scope catalog to profiles bound to non-removed hosts (#59).
      modelsForBackend: backend => listCatalogModelsForBackend(
        profiles, store.principal, backend,
        { hostIds: hosts.list(store.principal).map(h => h.host_id), dshModelSync, codeAgents },
      ),
      resolveSessionEnv: async sessionId => {
        const live = ctx.sessions.get(sessionId);
        let cwd = live ? (ctx.workingDirectory?.get(live) ?? live.header?.cwd) : undefined;
        if (!cwd && sessionPersistence?.stat) {
          try { cwd = await storedSessionCwd(sessionPersistence, sessionId); }
          catch (err) { ctx.logger?.debug?.('agent-studio: cold session stat unavailable for %s: %s', sessionId, err?.message ?? String(err)); }
        }
        const hit = cwd ? router.locate(cwd) : undefined;
        if (!hit) return undefined;
        const ws = workspaces.byAnchor(store.principal, hit.anchor);
        if (!ws || ws.tombstone || ws.state === 'removed') throw new StudioError('workspace-removed', 'workspace was removed');
        if (ws.state !== 'ready') {
          throw new StudioError(ws.error_code || 'workspace-unavailable', `workspace ${ws.workspace_id} is ${ws.state} (${ws.error_code || 'unavailable'})`);
        }
        await workspaceChanges?.waitReadyForTurn(sessionId);
        const hostRow = hosts.get(store.principal, ws.host_id);
        projects.assertWorkspaceHostAllowed(store.principal, ws, { workspaces, hosts });
        const dc = daemons.getClient?.(ws.host_id);
        let dInfo = dc?.sandboxInfo ?? null;
        if (!dInfo && typeof dc?.info === 'function') {
          try { dInfo = await dc.info(); if (dInfo) dc.sandboxInfo = dInfo; } catch (err) { ctx.logger?.debug?.('agent-studio: daemon info probe failed: %s', err?.message ?? String(err)); }
        }
        return {
          environment_id: ws.workspace_id, kind: ws.kind,
          permission_mode: readDshPermissionPreset(ctx, sessionId) ?? getExplicitSessionPermission(store, sessionId),
          sandbox_subscription_proxy: Boolean(dInfo?.subscription_proxy_support),
          agy_sandbox_token_support: Boolean(dInfo?.agy_sandbox_token_support),
          ensureFreshSubscription: b => ensureFreshSubscription?.(ws.host_id, b),
          subscriptionEnv: b => codeAgents?.getBareHostAuthEnv(hostRow, b),
          stageImage: transfers ? createWorkspaceImageStager({ ctx, transfers, anchorPath: ws.anchor_path }) : undefined,
          createTurnCheckpoint: git ? (({ label, signal }) => createWorkspaceCheckpoint(git.for(ws.anchor_path), store, ws.workspace_id, { label, auto: true, signal })) : undefined,
          attachCheckpointRun: (cpId, runId) => attachCheckpointRunId(store, ws.workspace_id, cpId, runId),
          consumeHandoff: () => consumeWorkspaceHandoff(store, ws.workspace_id),
          consumeForkCarry: () => consumeSessionForkCarry(store, sessionId),
          resolveHarness: b => resolveDispatchHarness(store.principal, { backend: b, environment_id: ws.workspace_id }, { workspaces, profiles, daemons }),
          checkBudget: threeLayer.createRemoteBudgetChecker(ws.workspace_id),
          ...createBridgeRunLifecycleHooks({ runLineage, principal: store.principal, environmentId: ws.workspace_id }),
          assertBackendAvailable: ws.kind === 'sandbox' && ws.container_id
            ? (b => assertSandboxBackendInstalled({ daemonClient: dc, containerId: ws.container_id, image: ws.image || ws.name, backend: b }))
            : undefined,
          backendEnv: ws.kind === 'sandbox' ? undefined : (b => {
            try { return resolveBareHostBackendEnv(effectiveProfiles.assignedForExecution(store.principal, ws.host_id)?.content, b); }
            catch (err) { void err; return null; }
          }),
        };
      },
    });
    scope.effect(() => () => { llmHooks.dispose(); reg.dispose(); });
  });

  ctx.effect(() => async () => {
    disposed = true;
    disposeCodeAgents?.(); threeLayer.dispose(); ownerEvents?.dispose(); runLineage.dispose();
    clearInterval(auditPruneTimer); clearInterval(opsPruneTimer);
    clearReadinessFiles();
    await workspaceChanges?.dispose();
    await workspaces.dispose();
    await hosts.dispose({ preserveProcesses: true });
    daemonHub.dispose(); daemons.dispose();
    terminal.dispose(); workingDirectory.dispose(); markerProbes.dispose(); agentServices.dispose();
    spawning.dispose(); routing.dispose();
    store.close();
  }, 'agent-studio: routing, connections and database');

  const started = await workspaces.reconcile();
  ctx.logger.info('agent-studio: %d workspace(s) reconnecting', started.workspaces);

  const diagnosticSessions = new Map(), diagnosticWatches = new Map();
  ctx.effect(() => async () => {
    for (const watch of diagnosticWatches.values()) watch?.controller?.abort();
    diagnosticWatches.clear();
    const sessions = [...diagnosticSessions.values()];
    diagnosticSessions.clear();
    await Promise.allSettled(sessions.map(session => session?.dispose?.()));
  }, 'agent-studio: diagnostic sessions and watches');
  git = new WorkspaceGit(router);
  transfers = new WorkspaceTransfers(router);
  ctx.effect(() => () => transfers.dispose(), 'agent-studio: running uploads');

  const admitRequest = req => {
    const conn = authConnection ?? ctx.connection;
    if (!conn) return { rejection: 403 };
    if (typeof conn.admit === 'function') {
      const verdict = conn.admit(req);
      if (verdict === null || typeof verdict !== 'object') return { rejection: 403 };
      if ('rejection' in verdict) return verdict;
      if (verdict.peer?.principal?.kind !== 'owner') return { rejection: 403 };
      return verdict;
    }
    return { rejection: 403 };
  };
  const isOwnerAdmitted = req => {
    const verdict = admitRequest(req);
    return verdict !== null && typeof verdict === 'object' && !('rejection' in verdict);
  };

  const editorGuard = createSandboxEditorGuard(store);
  const sidebarSession = (principal, sessionId) => resolveSidebarSession({
    ctx, router, workspaces, anchorsRoot: workspaces.anchorsRoot ?? anchorsRoot, sessionPersistence: () => sessionPersistence,
  }, principal, sessionId);
  ctx.effect(() => installSidebarBridge({
    webServer: ctx.webServer,
    admit: isOwnerAdmitted,
    principal: store.principal,
    session: sessionId => sidebarSession(store.principal, sessionId),
    editorGuard,
    uploads: transfers,
    anchorsRoot,
    files: anchor => transfers.for(anchor),
    git: anchor => git.for(anchor),
    credentials: current => current.workspace.kind === EnvironmentKind.sandbox
      ? profiles.gitHosts(current.workspace.host_id).map(host => ({ host }))
      : profiles.gitCredentials(current.workspace.host_id),
    original: () => ctx.webServer.prefixes?.get(SIDEBAR_API.replace(/\/$/, ''))?.handler,
  }), 'agent-studio: Sidebar bridge for host workspaces');

  const prReactions = createPrReactions({ store, workspaces, profiles: effectiveProfiles, daemons, git, coordinator, runLineage, projects, budgetLedger, dshModelSync, ensureFreshSubscription, credentials: () => credentialProvider });
  const previewRuntime = createPreviewRuntime({ store, hosts, workspaces, daemons, daemonHub, previewDomain: config.previewDomain ?? process.env.AGENT_STUDIO_PREVIEW_DOMAIN ?? '', getCentralOrigin: () => ctx.webServer?.getOrigin?.() ?? '', admit: admitRequest, logger: ctx.logger });
  const autopilotRuntime = createAutopilotRuntime({ store, hosts, workspaces, profiles: effectiveProfiles, daemons, coordinator, runLineage, projects, budgetLedger, workflowEngine, dshModelSync, ensureFreshSubscription, credentials: () => credentialProvider, getCentralOrigin: () => ctx.webServer?.getOrigin?.() ?? '', logger: ctx.logger });
  const notifyRuntime = createNotifyRuntime({ ctx, router, store, hosts, workspaces, profiles: effectiveProfiles, daemons, coordinator, runLineage, projects, budgetLedger, assistantTriage, assistantTasks, assistantMemory, workflowEngine, dshModelSync, ensureFreshSubscription, getSessionPersistence: () => sessionPersistence, credentials: () => credentialProvider, getCentralOrigin: () => ctx.webServer?.getOrigin?.() ?? '', getDesktopClientCount: () => ownerEvents?.clientCount ?? 0, admit: admitRequest, logger: ctx.logger, isDisposed: () => disposed });
  let superAgentLayer = null;
  const dispatch = createRpcDispatcher({
    ctx, store, hosts, workspaces, router, profiles, git, transfers,
    editorStatus: async (principal, sessionId) => editorGuard.status(await sidebarSession(principal, sessionId)),
    daemons, daemonHub, bootstrap, coordinator, sessionDefaults, runLineage, prReactions, previews: previewRuntime.service, autopilot: autopilotRuntime.service, notify: notifyRuntime.service, syncBoundHosts, projects, budgetLedger, assistantMemory, assistantTriage, assistantTasks, playbooks, workflowEngine, getTriageStatus: threeLayer.getTriageStatus, semanticRunner: threeLayer.semanticRunner,
    getCredentialProvider: () => credentialProvider, getSessionPersistence: () => sessionPersistence,
    getSuperAgentStatus: p => superAgentLayer?.getStatus(p), dshModelSync, codeAgents, ensureFreshSubscription,
    loadPreStepModules: () => Promise.all([import('@deepseek-ai/dsh-llm'), import('@deepseek-ai/dsh-scope')]), diagnosticSessions, diagnosticWatches,
  });

  ownerEvents = new OwnerEventHub({
    buildSnapshot: () => buildStudioEventSnapshot({ principal: store.principal, hosts, workspaces, coordinator, daemons, runLineage, prReactions, previews: previewRuntime.service, autopilot: autopilotRuntime.service, assistantTriage, assistantTasks, assistantMemory }),
    heartbeatMs: config.eventsHeartbeatMs, maxBufferSize: config.eventsMaxBufferSize, maxClients: config.eventsMaxClients,
  });
  const unhookEvents = wireOwnerEvents({ ctx, principal: store.principal, store, router, hosts, workspaces, coordinator, runLineage, daemons, prReactions, previews: previewRuntime.service, autopilot: autopilotRuntime.service, assistantTriage, assistantTasks, projects, workflowEngine, notifyRuntime, hub: ownerEvents, logger: ctx.logger, isDisposed: () => disposed });
  threeLayer.enableWorkflowReconciliation({ hub: ownerEvents });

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
      const value = await dispatch(method, input, signal, principal, via);
      if (via !== undefined && !shouldSkipExternalAudit(method, input)) store.audit(principal, 'rpc.external', String(method).slice(0, 100), via, {});
      if (!disposed) { publishMutatingRpcEvent(ownerEvents, method, input, value); notifyRuntime.onRpc?.(method, input, value); }
      return { ok: true, value };
    } catch (error) {
      const code = error instanceof StudioError ? error.code : 'internal';
      if (!error?.__governanceAudited) auditRpcFailure(store, { method, input, principal, code });
      if (!(error instanceof StudioError)) ctx.logger.error('agent-studio RPC failed (%s): %s', method, error);
      return { ok: false, error: { code: `agent-studio/${code}`, message: error instanceof StudioError ? error.message : isVerboseErrorsEnabled() ? String(error?.stack ?? error) : 'Operation failed; see the server log', details: {} } };
    }
  }

  // Layer 2 Central Orchestrator `studio_*` tools + DSH Super Agent (`preset-super-agent`) with #162 & USD guardrails (#53).
  superAgentLayer = installSuperAgentLayer(ctx, {
    installOrchestratorTools, studioToolNames: ORCHESTRATOR_TOOL_NAMES, router, acts, anchorsRoot: workspaces.anchorsRoot ?? anchorsRoot,
    store, principal: store.principal, workspaces, hosts, projects, coordinator, runLineage, budgetLedger, playbooks, workflowEngine,
    invoke: async (method, payload, signal) => {
      const tagged = payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? { ...payload, _via: 'orchestrator' } : { _via: 'orchestrator' };
      const res = await rpc(method, tagged, signal, { principal: { kind: 'owner' } });
      if (!res.ok) throw new StudioError(res.error.code.replace(/^agent-studio\//, ''), res.error.message);
      return res.value;
    },
  });

  ctx.effect(() => installHealthRoutes({ webServer: ctx.webServer, store, isDisposed: () => disposed }), 'agent-studio: /healthz & /readyz probes');
  ctx.effect(() => mountOwnerRpc(ctx, '/agent-studio-rpc', rpc), 'agent-studio: authenticated RPC');
  ctx.effect(() => {
    const disposeEvents = installOwnerEvents({ webServer: ctx.webServer, admit: admitRequest, hub: ownerEvents, ctx, root });
    return () => { unhookEvents(); disposeEvents(); };
  }, 'agent-studio: owner events SSE');
  ctx.effect(() => installClientAssets({
    webServer: ctx.webServer,
    admit: admitRequest,
  }), 'agent-studio: client assets');
  ctx.effect(() => installBootstrapRoutes({ webServer: ctx.webServer, bootstrap }), 'agent-studio: one-liner host bootstrap endpoints');
  ctx.effect(() => { const d = daemonHub.mount(ctx.webServer), p = previewRuntime.mount(ctx.webServer), a = autopilotRuntime.mount(ctx.webServer), n = notifyRuntime.mount(ctx.webServer); return () => { notifyRuntime.dispose(); n?.(); autopilotRuntime.dispose(); a?.(); previewRuntime.dispose(); p?.(); d?.(); }; }, 'agent-studio: Reverse WebSocket daemon, preview, autopilot & mobile approval');

  void ctx.loader.await().then(() => {
    if (disposed) return;
    const origin = ctx.webServer.getOrigin();
    const loginFile = join(root, 'login.url');
    const loginTemp = join(root, 'login.url.tmp');
    writeFileSync(loginTemp, `${studioLoginUrl(ctx, origin)}\n`, { mode: 0o600 });
    chmodSync(loginTemp, 0o600);
    renameSync(loginTemp, loginFile);
    const readyTemp = join(root, 'ready.json.tmp');
    writeFileSync(readyTemp, JSON.stringify({ pid: process.pid, origin, login_file: loginFile, root, shims }, null, 2), { mode: 0o600 });
    chmodSync(readyTemp, 0o600);
    renameSync(readyTemp, join(root, 'ready.json'));
  }).catch(error => {
    if (disposed) return;
    ctx.logger.error('agent-studio readiness failed: %s', error);
    process.exitCode = 1;
  });
}
