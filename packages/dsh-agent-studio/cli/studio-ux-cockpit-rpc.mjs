// v1.1 Session Cockpit Status (live workspace Git diff fallback + model catalog),
// Session Runtime Policy (`session.policy.set`), and Host Health Diagnostics (`host.diagnose`).
// Zero plaintext secrets in responses (I1, I2); interactive permission_mode never relaxes Autopilot/PR/#162 guards.
import { ChannelState, EnvironmentState, StudioError, fields, requireThat, text } from '../store.mjs';
import { switchSessionModel } from './orchestrator-tools.mjs';
import { storedSessionCwd } from './plugin-helpers.mjs';
import { isUnderAnchorsRoot } from './rpc-validators.mjs';
import { computeWorkspaceDiffSummary } from './run-journal.mjs';
import { collectSessionRuns } from './cockpit-session-runs.mjs';
import { markSessionForkCarry } from './worktree-handoff.mjs';
import { recordExplicitSessionDefault } from './session-defaults.mjs';
import { computeSessionContextMeter, isSessionPinned } from './session-search.mjs';
import { adaptDefaultPolicyForSandbox, assertSandboxBackendInstalled, probeSandboxTools, projectAgentsForSandbox } from './sandbox-tools-probe.mjs';
import { buildSuperAgentFleetOverview, isSuperAgentSession, resolveEffectiveSuperAgent } from './super-agent-cockpit.mjs';
import { deriveProviderFromPolicy, readWorkspaceModelMemory, saveWorkspaceModelMemory } from './workspace-model-memory.mjs';

export const SESSION_PERMISSION_MODES = Object.freeze(['read_only', 'auto_edit', 'full_access']);
const PERMISSION_SET = new Set(SESSION_PERMISSION_MODES);
const DIFF_CACHE_TTL_MS = 8000;
const MAX_POLICY_ENTRIES = 512;

// Per-control-plane runtime caches (weakly scoped to store/coordinator when available, fallback to module Maps).
const permissionStoreByOwner = new WeakMap();
const diffCacheByOwner = new WeakMap();

function mapFor(weakMap, owner) {
  const key = owner && typeof owner === 'object' ? owner : globalThis;
  let m = weakMap.get(key);
  if (!m) { m = new Map(); weakMap.set(key, m); }
  return m;
}
function setBounded(map, key, val, limit = MAX_POLICY_ENTRIES) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > limit) map.delete(map.keys().next().value);
}

export function readDshPermissionPreset(ctx, sessionId) {
  const permSvc = ctx?.get?.('permissionPresets') ?? ctx?.permissionPresets;
  const liveSess = ctx?.sessions?.get?.(sessionId);
  if (!permSvc || typeof permSvc.current !== 'function' || !liveSess) return null;
  try {
    const cur = permSvc.current(liveSess);
    return cur === 'read-only' ? 'read_only' : (cur === 'danger-full-access' ? 'full_access' : (cur === 'workspace-write' ? 'auto_edit' : null));
  } catch (err) { void err; return null; }
}

export function getSessionPermission(owner, sessionId) {
  const rec = mapFor(permissionStoreByOwner, owner).get(sessionId);
  return rec?.mode ?? 'auto_edit';
}

export function getExplicitSessionPermission(owner, sessionId) {
  const rec = mapFor(permissionStoreByOwner, owner).get(sessionId);
  return rec?.mode ?? null;
}

export function setSessionPermission(owner, sessionId, mode) {
  requireThat(typeof mode === 'string' && PERMISSION_SET.has(mode), 'invalid-input', `permission_mode must be one of ${SESSION_PERMISSION_MODES.join(', ')}`);
  const rec = { mode, updated_at: new Date().toISOString() };
  setBounded(mapFor(permissionStoreByOwner, owner), sessionId, rec);
  return rec;
}

async function cachedLiveWorkspaceDiff(ws, anchorPath, { git, store, signal, refresh = false }) {
  const targetAnchor = ws?.anchor_path ?? anchorPath;
  if (!git || !targetAnchor || !ws?.workspace_id) return null;
  const cache = mapFor(diffCacheByOwner, store);
  const nowMs = Date.now();
  const prev = cache.get(ws.workspace_id);
  if (!refresh && prev && nowMs - prev.at < DIFF_CACHE_TTL_MS) return prev.summary;
  try {
    const summary = await computeWorkspaceDiffSummary(git.for(targetAnchor), { signal });
    setBounded(cache, ws.workspace_id, { at: nowMs, summary }, 256);
    return summary;
  } catch (err) {
    // Non-git directories or transient probe errors degrade cleanly to null without breaking cockpit polling.
    const fallback = err?.code === 'not-a-git-repo' ? null : (prev?.summary ?? null);
    setBounded(cache, ws.workspace_id, { at: nowMs, summary: fallback }, 256);
    return fallback;
  }
}

function normalizeModelIds(models) {
  if (!Array.isArray(models)) return [];
  return models
    .map(m => (typeof m === 'string' ? m : (m && typeof m === 'object' ? m.id : '')))
    .filter(id => typeof id === 'string' && id.trim().length > 0);
}

export async function handleSessionCockpitStatus(principal, input, signal, {
  ctx, router, hosts, workspaces, profiles, daemons, coordinator, runLineage, previews, prReactions,
  git, store, sessionDefaults, getSessionPersistence, dshModelSync, codeAgents, getSuperAgentStatus,
}) {
  fields(input, ['session_id', 'refresh_diff'], ['session_id']);
  const sessionId = text(input.session_id, 'session_id');
  const cwd = ctx?.sessions?.get?.(sessionId)?.header?.cwd ?? await storedSessionCwd(getSessionPersistence?.(), sessionId, { signal });
  const hit = cwd && router?.locate?.(cwd);
  if (!hit) {
    if (isUnderAnchorsRoot(workspaces?.anchorsRoot, cwd)) return { removed: true };
    const { activeRun, latestRun, sessionRuns } = collectSessionRuns(principal, sessionId, coordinator, runLineage, { store });
    const { isSuper, residentPlain } = await resolveEffectiveSuperAgent(ctx, getSessionPersistence?.(), sessionId, cwd, { store, principal, signal });
    if (isSuper || residentPlain || sessionRuns.length > 0) {
      const fleet = buildSuperAgentFleetOverview(principal, { hosts, workspaces, getSuperAgentStatus, store });
      return {
        central_orchestrator: true, is_super_agent: isSuper,
        ...(residentPlain ? { resident_plain_session: true } : {}),
        session_id: sessionId, active_run: activeRun ?? null, latest_run: latestRun ?? null, session_runs: sessionRuns, fleet,
      };
    }
    return null;
  }
  const ws = workspaces.byAnchor(principal, hit.anchor);
  if (!ws || ws.tombstone || ws.state === EnvironmentState.removed) return { removed: true };
  const host = hosts.get(principal, ws.host_id);
  const connected = ws.state === EnvironmentState.ready && !ws.error_code && ws.connection?.state === ChannelState.connected;
  const profileId = profiles.assigned(ws.host_id);
  let profileSummary = null;
  let needsModelSetup = !profileId;
  let setupReason = profileId ? null : 'noModelProfile';
  if (profileId) {
    const prof = profiles.get(principal, profileId);
    const check = await profiles.check(principal, profileId);
    const provEntries = Object.entries(prof.content?.model_config?.providers ?? {});
    const missingCreds = (check.credentials ?? []).filter(c => !c.configured).map(c => c.ref);
    const missingSet = new Set(missingCreds);
    if (check.compatible === false || provEntries.length === 0) {
      needsModelSetup = true; setupReason = 'noModelCatalog';
    } else if (provEntries.some(([, s]) => /^https?:\/\/models\.example\.com(?:\/|$)/i.test(s?.baseURL ?? ''))) {
      needsModelSetup = true; setupReason = 'sampleEndpoint';
    } else if (provEntries.some(([, s]) => s?.apiKeyRef && missingSet.has(s.apiKeyRef))) {
      needsModelSetup = true; setupReason = 'modelCredentials';
    }
    profileSummary = {
      profile_id: prof.profile_id,
      name: prof.name,
      providers: provEntries.map(([r, s]) => ({
        route: r,
        api: s.api,
        baseURL: s.baseURL,
        displayName: s.displayName ?? r,
        apiKeyRef: s.apiKeyRef ?? '',
        configured: s.apiKeyRef ? !missingSet.has(s.apiKeyRef) : true,
        models: normalizeModelIds(s.models),
        reasoningEfforts: Array.isArray(s.reasoningEfforts) && s.reasoningEfforts.length > 0 ? s.reasoningEfforts : ['low', 'medium', 'high'],
      })),
      bindings: prof.content?.model_config?.backend_bindings ?? {},
      harnesses: Object.keys(prof.content?.harnesses ?? {}),
      missing_credentials: missingCreds,
    };
  }

  const { activeRun, latestRun, sessionRuns } = collectSessionRuns(principal, sessionId, coordinator, runLineage, { store, workspaceId: ws.workspace_id });

  let diffSummary = null;
  let diffSource = null;
  if (connected && git) {
    const liveDiff = await cachedLiveWorkspaceDiff(ws, hit.anchor, { git, store, signal, refresh: input.refresh_diff === true });
    if (liveDiff) { diffSummary = liveDiff; diffSource = 'workspace'; }
  }
  if (!diffSummary && latestRun?.diff_summary) { diffSummary = latestRun.diff_summary; diffSource = 'run'; }

  const savedDefault = sessionDefaults?.get?.(sessionId) ?? null;
  const wsMem = !savedDefault ? readWorkspaceModelMemory(store, principal, ws.workspace_id) : null;
  const remembered = savedDefault ?? wsMem;
  const firstBindingEntry = Object.entries(profileSummary?.bindings ?? {})[0] ?? null;
  let dshDef = null;
  try { dshDef = ctx?.get?.('agentDefaultModel')?.currentSelection?.() ?? null; } catch (err) { void err; }
  const dshDefBackend = typeof dshDef?.provider === 'string' && dshDef.provider.startsWith('studio:') ? dshDef.provider.slice(7) : '';
  const effectiveBackend = activeRun?.backend ?? remembered?.backend ?? latestRun?.backend ?? firstBindingEntry?.[0] ?? (dshDefBackend || 'dsh');
  const boundForBackend = profileSummary?.bindings?.[effectiveBackend] ?? firstBindingEntry?.[1] ?? null;
  const hasRememberedEffort = Boolean(remembered && Object.hasOwn(remembered, 'reasoning_effort'));
  let sessionPolicy = {
    backend: effectiveBackend,
    ...(remembered?.dsh_provider ? { dsh_provider: remembered.dsh_provider } : (dshDef?.provider ? { dsh_provider: dshDef.provider } : {})),
    model: activeRun?.model ?? remembered?.model ?? latestRun?.model ?? boundForBackend?.model ?? dshDef?.model ?? '',
    reasoning_effort: activeRun?.reasoning_effort ?? (hasRememberedEffort ? (remembered.reasoning_effort ?? '') : (boundForBackend?.reasoningEffort ?? dshDef?.reasoningEffort ?? '')),
    permission_mode: readDshPermissionPreset(ctx, sessionId) ?? getSessionPermission(store ?? coordinator, sessionId),
  };

  const catalogTask = codeAgents
    ? codeAgents.buildCatalog(principal, { host_id: ws.host_id }).catch(err => { console.warn('session-cockpit: buildCatalog skipped:', err?.message ?? err); return null; })
    : Promise.resolve(null);
  const sbActive = ws.kind === 'sandbox' && Boolean(ws.container_id) && connected;
  let [codeAgentsCatalog, sbProbe] = await Promise.all([
    catalogTask,
    sbActive ? probeSandboxTools(daemons?.getClient?.(ws.host_id), ws.container_id) : Promise.resolve(null),
  ]);
  let projectedAgents = codeAgentsCatalog?.agents ?? [], sandboxTools = null;
  if (sbActive) {
    const extraClis = projectedAgents.map(a => a?.cli_name).filter(Boolean);
    if (extraClis.some(c => !['claude', 'codex', 'opencode', 'agy'].includes(c))) sbProbe = await probeSandboxTools(daemons?.getClient?.(ws.host_id), ws.container_id, extraClis);
    if (sbProbe?.probed) {
      sandboxTools = sbProbe.tools;
      projectedAgents = projectAgentsForSandbox(projectedAgents, { sandboxTools: sbProbe, image: ws.image || ws.name || null });
      sessionPolicy = adaptDefaultPolicyForSandbox(sessionPolicy, projectedAgents, {
        bindings: profileSummary?.bindings ?? {}, hasExplicitDefault: Boolean(remembered), hasRuns: Boolean(activeRun || latestRun || sessionRuns.length > 0),
      });
    }
  }
  const dshModelsCount = (codeAgentsCatalog?.dsh_models?.providers ?? []).reduce((n, p) => n + (p.models?.length ?? 0), 0);
  const anyReadyAgent = Boolean(projectedAgents.some(a => a.ready));
  if (needsModelSetup && (dshModelsCount > 0 || anyReadyAgent)) {
    needsModelSetup = false;
    setupReason = null;
  }

  let activePreviews = [];
  if (previews?.list) {
    try { activePreviews = previews.list(principal, { workspace_id: ws.workspace_id }); }
    catch (err) { void err; activePreviews = []; }
  }
  let prBinding = null;
  const listPr = prReactions?.list ?? prReactions?.listBindings;
  if (typeof listPr === 'function') {
    try { prBinding = listPr.call(prReactions, principal, { environment_id: ws.workspace_id })?.[0] ?? null; }
    catch (err) { void err; prBinding = null; }
  }

  return {
    session_id: sessionId,
    workspace: {
      workspace_id: ws.workspace_id, dsh_workspace_id: ws.dsh_workspace_id ?? null, host_id: ws.host_id,
      name: ws.name, kind: ws.kind, remote_root: ws.remote_root, image: ws.image ?? null,
      container_id: ws.container_id ?? null, worktree: ws.worktree ?? null,
    },
    workspace_id: ws.workspace_id, name: ws.name, kind: ws.kind, remote_root: ws.remote_root,
    container_id: ws.container_id ?? null, worktree: ws.worktree ?? null,
    connected, offline: !connected && ws.connection?.code === 'daemon-offline',
    host_id: host.host_id, host: host.name, host_arch: host.arch ?? null, docker_ready: Boolean(host.docker_ready),
    profile: profileSummary, code_agents: projectedAgents, ...(sandboxTools ? { sandbox_tools: sandboxTools } : {}),
    dsh_models: codeAgentsCatalog?.dsh_models ?? null, dsh_models_count: dshModelsCount,
    needs_model_setup: needsModelSetup, setup_reason: setupReason, session_policy: sessionPolicy,
    active_run: activeRun ?? null, latest_run: latestRun ?? null, session_runs: sessionRuns,
    context_meter: computeSessionContextMeter({ sessionRuns, activeRun, latestRun, sessionPolicy, codeAgentsCatalog }),
    pinned: isSessionPinned(store, principal, sessionId),
    diff_summary: diffSummary, diff_source: diffSource, previews: activePreviews, pr_binding: prBinding,
  };
}

export async function handleSessionPolicySet(principal, input, {
  ctx, router, workspaces, daemons, coordinator, store, profileForSession, checkCredentialConfigured, sessionDefaults, getSessionPersistence, dshModelSync,
}) {
  fields(input, ['session_id', 'backend', 'dsh_provider', 'model', 'reasoning_effort', 'permission_mode', 'expected_run_id', 'fork_carry_context', 'stop_active'], ['session_id']);
  const sessionId = text(input.session_id, 'session_id');
  if (input.fork_carry_context === true) markSessionForkCarry(store, sessionId);
  const owner = store ?? coordinator;

  let permissionMode = getSessionPermission(owner, sessionId);
  let dshPermissionSynced = false;
  if (input.permission_mode !== undefined) {
    permissionMode = setSessionPermission(owner, sessionId, text(input.permission_mode, 'permission_mode', 32)).mode;
    const permSvc = ctx?.get?.('permissionPresets') ?? ctx?.permissionPresets;
    const liveSess = ctx?.sessions?.get?.(sessionId);
    const isSuperAgentSess = isSuperAgentSession(ctx, sessionId, liveSess?.header?.cwd ?? '');
    const isRemoteWorkspace = !router?.locate || Boolean(liveSess?.header?.cwd && router.locate(liveSess.header.cwd));
    if (permSvc && typeof permSvc.set === 'function' && liveSess && !isSuperAgentSess && isRemoteWorkspace) {
      try {
        const targetPreset = permissionMode === 'read_only'
          ? 'read-only'
          : (permissionMode === 'full_access' ? 'danger-full-access' : 'workspace-write');
        await permSvc.set(liveSess, targetPreset);
        dshPermissionSynced = true;
      } catch (err) {
        ctx?.logger?.debug?.('agent-studio: dsh permission preset sync skipped: %s', err?.message ?? String(err));
      }
    }
  }

  let modelSwitch = null;
  let dshSelectModel = null;
  let active = coordinator?.activeForSession?.(principal, sessionId);
  if (input.stop_active === true && active && typeof coordinator?.controlAgentRun === 'function') {
    await coordinator.controlAgentRun(principal, { op_id: `stop-sw-${Date.now().toString(36)}`, run_id: active.run_id, command: 'interrupt' });
    active = coordinator?.activeForSession?.(principal, sessionId);
  }
  const saved = sessionDefaults?.get?.(sessionId);
  const effectiveModelInput = input.model !== undefined
    ? text(input.model, 'model', 256).trim()
    : (input.reasoning_effort !== undefined ? (active?.model ?? saved?.model ?? '') : '');
  if (input.model !== undefined) requireThat(effectiveModelInput.length > 0, 'invalid-input', 'model cannot be empty');
  const requestedBackend = input.backend ? text(input.backend, 'backend', 64) : (active?.backend ?? saved?.backend ?? 'dsh');
  const dshProvider = input.dsh_provider
    ? text(input.dsh_provider, 'dsh_provider', 128).trim()
    : (requestedBackend === 'dsh' ? (saved?.dsh_provider ?? '') : '');

  if (effectiveModelInput.length > 0) {
    if (requestedBackend === 'dsh' && dshProvider) {
      const effortVal = typeof input.reasoning_effort === 'string' ? input.reasoning_effort.trim() : '';
      const bareModel = effectiveModelInput.startsWith(`${dshProvider}/`)
        ? effectiveModelInput.slice(dshProvider.length + 1)
        : effectiveModelInput;
      if (active && active.backend !== 'dsh' && input.stop_active !== true) {
        modelSwitch = {
          mode: 'fork_required', reason: 'backend_changed', session_id: sessionId,
          active_run_id: active.run_id, previous_backend: active.backend, backend: 'dsh',
          dsh_provider: dshProvider, model: bareModel, ...(effortVal ? { reasoning_effort: effortVal } : {}),
        };
      } else {
        sessionDefaults?.set?.(sessionId, {
          backend: 'dsh', dsh_provider: dshProvider, model: bareModel,
          ...(effortVal ? { reasoning_effort: effortVal } : {}),
        });
        modelSwitch = {
          mode: 'configured', session_id: sessionId, backend: 'dsh', dsh_provider: dshProvider,
          model: bareModel, ...(effortVal ? { reasoning_effort: effortVal } : {}),
        };
        dshSelectModel = { provider: dshProvider, model: bareModel, ...(effortVal ? { reasoningEffort: effortVal } : {}) };
      }
    } else {
      if (router?.locate && workspaces?.byAnchor) {
        const sessCwd = ctx?.sessions?.get?.(sessionId)?.header?.cwd ?? await storedSessionCwd(getSessionPersistence?.(), sessionId);
        const sessHit = sessCwd ? router.locate(sessCwd) : null;
        const sessWs = sessHit ? workspaces.byAnchor(principal, sessHit.anchor) : null;
        if (sessWs?.kind === 'sandbox' && sessWs.container_id) {
          await assertSandboxBackendInstalled({
            daemonClient: daemons?.getClient?.(sessWs.host_id), containerId: sessWs.container_id,
            image: sessWs.image || sessWs.name || null, backend: requestedBackend,
          });
        }
      }
      const mergedProfileForSession = async (p, sid, act) => {
        const baseProf = await profileForSession?.(p, sid, act);
        const synced = dshModelSync?.getCachedProviders?.()?.filter(x => x.routable && x.sync_enabled) ?? [];
        if (synced.length === 0) return baseProf;
        const merged = baseProf ? structuredClone(baseProf) : { backends: {} };
        const provs = { ...(merged.model_config?.providers ?? {}) };
        for (const sp of synced) {
          if (!Object.hasOwn(provs, sp.route)) {
            provs[sp.route] = { api: sp.api, baseURL: sp.baseURL, models: sp.models, reasoningEfforts: sp.reasoningEfforts };
          }
        }
        merged.model_config = { ...(merged.model_config ?? {}), providers: provs };
        return merged;
      };
      const isHarness = requestedBackend.startsWith('harness:');
      const harnessId = isHarness ? requestedBackend.slice(8) : '';
      const rawRemoteModel = isHarness && effectiveModelInput.startsWith(`${harnessId}::`)
        ? effectiveModelInput.slice(harnessId.length + 2)
        : effectiveModelInput;
      modelSwitch = await switchSessionModel(principal, {
        session_id: sessionId,
        backend: requestedBackend,
        model: rawRemoteModel || 'default',
        reasoning_effort: input.reasoning_effort,
        expected_run_id: input.expected_run_id,
      }, { coordinator, store, profileForSession: mergedProfileForSession, checkCredentialConfigured, sessionDefaults });
      const normRemote = requestedBackend === 'claude' ? 'claude-code' : requestedBackend;
      const isRemoteDshBackend = ['claude-code', 'codex', 'agy', 'opencode'].includes(normRemote) || normRemote.startsWith('harness:');
      const activeNow = coordinator?.activeForSession?.(principal, sessionId);
      if (!active && !activeNow && modelSwitch?.mode === 'fork_required' && modelSwitch.reason === 'backend_changed' && isRemoteDshBackend) {
        const effortVal = typeof input.reasoning_effort === 'string' ? (input.reasoning_effort.trim() || undefined) : undefined;
        if (sessionDefaults) recordExplicitSessionDefault(sessionDefaults, sessionId, { backend: normRemote, model: rawRemoteModel || 'default', reasoning_effort: effortVal });
        modelSwitch = {
          mode: 'configured', cross_backend: true, session_id: sessionId,
          previous_backend: modelSwitch.previous_backend, backend: normRemote,
          model: rawRemoteModel || 'default', ...(effortVal ? { reasoning_effort: effortVal } : {}),
        };
      }
      const applied = modelSwitch?.mode === 'switched' || modelSwitch?.mode === 'configured' || modelSwitch?.mode === 'next_turn';
      if (applied && isRemoteDshBackend) {
        const effortVal = modelSwitch?.reasoning_effort ?? (typeof input.reasoning_effort === 'string' ? input.reasoning_effort.trim() : '');
        const curSaved = sessionDefaults?.get?.(sessionId);
        if (curSaved && curSaved.backend === normRemote) sessionDefaults.set(sessionId, { ...curSaved, dsh_synced: true });
        const chosenModel = modelSwitch?.model ?? (rawRemoteModel || 'default');
        dshSelectModel = normRemote.startsWith('harness:')
          ? { provider: 'studio:harness', model: `${normRemote.slice(8)}::${chosenModel || 'default'}`, ...(effortVal ? { reasoningEffort: effortVal } : {}) }
          : { provider: `studio:${normRemote}`, model: chosenModel, ...(effortVal ? { reasoningEffort: effortVal } : {}) };
      }
    }
  }

  const nextSaved = sessionDefaults?.get?.(sessionId) ?? null;
  const activeAfter = coordinator?.activeForSession?.(principal, sessionId);
  const switchApplied = !modelSwitch || modelSwitch.mode === 'switched' || modelSwitch.mode === 'configured' || modelSwitch.mode === 'next_turn';
  const effDshProvider = switchApplied ? (dshProvider || nextSaved?.dsh_provider) : nextSaved?.dsh_provider;
  const policy = {
    backend: (switchApplied ? modelSwitch?.backend : undefined) ?? activeAfter?.backend ?? nextSaved?.backend ?? (requestedBackend || 'dsh'),
    ...(effDshProvider ? { dsh_provider: effDshProvider } : {}),
    model: (switchApplied ? modelSwitch?.model : undefined) ?? activeAfter?.model ?? nextSaved?.model ?? '',
    reasoning_effort: (switchApplied ? modelSwitch?.reasoning_effort : undefined) ?? activeAfter?.reasoning_effort ?? nextSaved?.reasoning_effort ?? (switchApplied ? (input.reasoning_effort || '') : ''),
    permission_mode: permissionMode,
    dsh_permission_synced: dshPermissionSynced,
  };
  if (switchApplied && (input.backend !== undefined || input.model !== undefined || input.reasoning_effort !== undefined || input.dsh_provider !== undefined)) {
    const cwdNow = ctx?.sessions?.get?.(sessionId)?.header?.cwd ?? await storedSessionCwd(getSessionPersistence?.(), sessionId) ?? '';
    const loc = cwdNow && router?.locate ? router.locate(cwdNow) : null;
    const wsId = loc?.workspace_id ?? (loc?.anchor ? workspaces?.byAnchor?.(principal, loc.anchor)?.workspace_id : null);
    const prov = deriveProviderFromPolicy(policy);
    if (wsId && prov) {
      saveWorkspaceModelMemory(store, principal, wsId, { ...prov, backend: policy.backend, ...(policy.dsh_provider ? { dsh_provider: policy.dsh_provider } : {}), reasoning_effort: policy.reasoning_effort || null });
    }
  }
  store?.audit?.(principal, 'session.policy.set', sessionId, 'done', {
    backend: policy.backend, model: policy.model, reasoning_effort: policy.reasoning_effort,
    permission_mode: policy.permission_mode, ...(modelSwitch?.mode ? { switch_mode: modelSwitch.mode } : {}),
  });
  return { session_id: sessionId, policy, ...(modelSwitch ? { model_switch: modelSwitch } : {}), ...(dshSelectModel ? { dsh_select_model: dshSelectModel } : {}) };
}

export async function handleHostDiagnose(principal, input, { hosts, profiles, daemons, workspaces, dshModelSync = null }) {
  fields(input, ['host_id'], ['host_id']);
  const hostId = text(input.host_id, 'host_id');
  const host = hosts.get(principal, hostId);
  const profileId = profiles.assigned(hostId);
  const findings = [];

  let daemonInfo = null;
  let daemonReachable = false;
  const client = daemons?.getClient?.(hostId);
  if (client && !client.closed) {
    try {
      daemonInfo = await client.info();
      daemonReachable = true;
    } catch (err) {
      findings.push({ level: 'warn', code: 'daemon_probe_failed', detail: String(err?.message ?? err).slice(0, 160) });
    }
  } else if (host.transport === 'daemon' && host.daemon_online === false) {
    findings.push({ level: 'bad', code: 'daemon_offline' });
  }

  const dshSyncedCount = dshModelSync?.getSnapshot?.()?.providers
    ?.filter(p => p?.sync_enabled && p?.configured && p?.routable && (p.models?.length ?? 0) > 0)?.length ?? 0;
  let profileHealth = null;
  let configuredHarnesses = [];
  if (!profileId) {
    if (dshSyncedCount === 0) findings.push({ level: 'warn', code: 'no_profile', action: 'quick_setup' });
  } else {
    const prof = profiles.get(principal, profileId);
    const check = await profiles.check(principal, profileId);
    const providers = Object.entries(prof.content?.model_config?.providers ?? {});
    const totalProvidersCount = providers.length + dshSyncedCount;
    const missingCreds = (check.credentials ?? []).filter(c => !c.configured).map(c => c.ref);
    const hasSample = providers.some(([, s]) => /^https?:\/\/models\.example\.com(?:\/|$)/i.test(s?.baseURL ?? ''));
    configuredHarnesses = Object.entries(prof.content?.harnesses ?? {}).map(([id, spec]) => ({
      id, executable: spec?.executable ?? id, protocol: spec?.protocol ?? 'ndjson',
    }));
    profileHealth = {
      profile_id: prof.profile_id, name: prof.name, compatible: check.compatible !== false,
      providers_count: totalProvidersCount, dsh_synced_providers_count: dshSyncedCount,
      missing_credentials: missingCreds, has_sample_endpoint: hasSample,
      sandbox_image: prof.content?.sandbox_spec?.image ?? null,
    };
    if (check.compatible === false) findings.push({ level: 'bad', code: 'profile_incompatible', action: 'edit_profile' });
    if (totalProvidersCount === 0) findings.push({ level: 'warn', code: 'no_model_providers', action: 'quick_setup' });
    if (hasSample) findings.push({ level: 'warn', code: 'sample_endpoint', action: 'quick_setup' });
    if (missingCreds.length > 0) findings.push({ level: 'warn', code: 'missing_credentials', refs: missingCreds, action: 'edit_profile' });
  }

  const toolsMap = { ...(host.tools ?? {}), ...(daemonInfo?.tools ?? {}) };
  const cliNames = ['claude', 'codex', 'opencode', 'agy', 'git', 'rg'];
  const clis = cliNames.map(name => ({ name, present: Boolean(toolsMap[name]), path: typeof toolsMap[name] === 'string' ? toolsMap[name] : null }));
  const harnesses = configuredHarnesses.map(h => ({ ...h, present: Boolean(toolsMap[h.executable]) }));
  if (!clis.some(c => ['claude', 'codex', 'opencode', 'agy'].includes(c.name) && c.present)) findings.push({ level: 'warn', code: 'no_agent_cli' });
  const dockerReady = Boolean(daemonInfo?.docker_ready ?? daemonInfo?.docker?.available ?? host.docker_ready);
  const dockerRootless = Boolean(daemonInfo?.docker_rootless ?? daemonInfo?.docker?.rootless ?? host.docker_rootless);
  if (!dockerReady) findings.push({ level: 'warn', code: 'docker_unavailable' });
  else if (!dockerRootless) findings.push({ level: 'ok', code: 'docker_rootful' });
  if (findings.every(f => f.level === 'ok')) findings.unshift({ level: 'ok', code: 'all_healthy' });

  const wsCount = workspaces?.list?.(principal, { host_id: hostId, include_failed: true })?.length ?? 0;
  return {
    host_id: host.host_id, name: host.name, state: host.state, arch: host.arch ?? null, transport: host.transport ?? 'ssh',
    daemon_online: Boolean(host.daemon_online || daemonReachable), daemon_reachable: daemonReachable,
    harness_support: Boolean(daemonInfo?.harness_support), docker_ready: dockerReady, docker_rootless: dockerRootless,
    workspaces_count: wsCount, profile: profileHealth, clis, harnesses, findings,
  };
}
