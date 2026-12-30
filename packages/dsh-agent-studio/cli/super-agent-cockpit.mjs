// Super Agent session detection, live fleet telemetry, durable resume summary,
// and remote studio-sandbox subagent folder lookup (for Better Sidebar 0.36+ agentCardBadges).
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, requireThat } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { isUnderAnchorsRoot } from './rpc-validators.mjs';
import { SUPER_AGENT_PRESET_ID } from './super-agent.mjs';
import { sharedMissionTracker } from './mission-tracker.mjs';

const SUPER_AGENT_CWD_RE = /(?:^|[\\/])super-agent[\\/]?$/;

/** Detect whether a central (non-Studio-workspace) session is running as the Agent Studio Super Agent. */
export function isSuperAgentSession(ctx, sessionId, cwd = '') {
  const liveSess = ctx?.sessions?.get?.(sessionId);
  if (liveSess) {
    try {
      const presets = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : ctx?.agentPresets;
      const livePreset = presets?.presetForSession?.(liveSess);
      if (livePreset) return livePreset === SUPER_AGENT_PRESET_ID;
    } catch (err) {
      ctx?.logger?.debug?.('agent-studio: presetForSession lookup skipped: %s', err?.message ?? err);
    }
    const preset = liveSess?.header?.agentPreset ?? liveSess?.agentPreset;
    const agent = liveSess?.header?.agent ?? liveSess?.agent;
    if (preset === SUPER_AGENT_PRESET_ID || agent === 'agent-studio-super-agent') return true;
    // Live session explicitly running with a non-Super-Agent preset MUST NOT be misclassified via cwd (Wave C1).
    return false;
  }
  return typeof cwd === 'string' && cwd.length > 0 && SUPER_AGENT_CWD_RE.test(cwd);
}

/** Detect whether `cwd` sits inside the Studio resident Personal Assistant / Super Agent central workspace directory. */
export function isResidentWorkspaceDir(ctx, store, principal, cwd = '') {
  const norm = typeof cwd === 'string' && cwd.trim() ? resolve(cwd.trim()) : '';
  if (!norm) return false;
  const rootDir = typeof store?.path === 'string' && store.path.length > 0
    ? dirname(store.path)
    : (typeof store?.root === 'string' && store.root.length > 0 ? store.root : '');
  if (rootDir) {
    const assistantDir = resolve(join(rootDir, 'assistant'));
    const legacyDir = resolve(join(rootDir, 'super-agent'));
    if (norm === assistantDir || norm === legacyDir) return true;
  }
  try {
    const reg = ctx?.workspaceRegistry;
    if (reg && typeof reg.list === 'function' && store?.db) {
      const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(`studio_resident_assistant:${principal || 'owner'}`);
      const parsed = row?.value ? JSON.parse(row.value) : null;
      const wsId = parsed?.dsh_workspace_id;
      if (wsId) {
        const hit = (reg.list() ?? []).find(it => (it?.id ?? it?.workspaceId) === wsId);
        const fromEnv = hit?.defaultEnvironmentId && typeof reg?.environments?.mainDirectory === 'function'
          ? reg.environments.mainDirectory(hit.defaultEnvironmentId)
          : '';
        const hitDir = fromEnv || hit?.cwd || hit?.root || hit?.path || '';
        if (hitDir && resolve(hitDir) === norm) return true;
      }
    }
  } catch (err) {
    ctx?.logger?.debug?.('agent-studio: resident workspace dir check skipped: %s', err?.message ?? err);
  }
  return false;
}

export async function resolveStoredSessionPreset(persistence, sessionId, logger = null) {
  if (!persistence || typeof sessionId !== 'string' || !sessionId.trim()) return null;
  if (typeof persistence.open === 'function') {
    let handle = null;
    try {
      handle = await persistence.open(sessionId, 'read');
      let preset = typeof handle?.header?.agentPreset === 'string' && handle.header.agentPreset.trim()
        ? handle.header.agentPreset.trim()
        : null;
      if (typeof handle?.read === 'function') {
        const slice = await handle.read(0);
        const events = Array.isArray(slice?.events) ? slice.events : (Array.isArray(slice) ? slice : []);
        for (const ev of events) {
          if (ev?.type === 'agent-preset/selected' && typeof ev.data?.agentPreset === 'string' && ev.data.agentPreset.trim()) {
            preset = ev.data.agentPreset.trim();
          }
        }
      }
      return preset;
    } catch (err) {
      logger?.debug?.('agent-studio: stored preset read skipped: %s', err?.message ?? err);
      return null;
    } finally {
      if (handle && typeof handle.close === 'function') {
        try { await handle.close(); } catch (err) { logger?.debug?.('agent-studio: stored preset close skipped: %s', err?.message ?? err); }
      }
    }
  }
  if (typeof persistence.stat === 'function') {
    try {
      const stat = await persistence.stat(sessionId);
      const raw = stat?.header?.agentPreset ?? stat?.agentPreset;
      return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
    } catch (err) {
      logger?.debug?.('agent-studio: stored preset stat skipped: %s', err?.message ?? err);
    }
  }
  return null;
}

export async function resolveEffectiveSuperAgent(ctx, persistence, sessionId, cwd = '', { store = null, principal = 'owner' } = {}) {
  const liveSess = ctx?.sessions?.get?.(sessionId);
  const residentDir = isResidentWorkspaceDir(ctx, store, principal, cwd);
  if (!liveSess && residentDir) {
    const storedPreset = await resolveStoredSessionPreset(persistence, sessionId, ctx?.logger);
    if (storedPreset !== null) {
      const isSuper = storedPreset === SUPER_AGENT_PRESET_ID;
      return { isSuper, residentPlain: !isSuper };
    }
  }
  const isSuper = isSuperAgentSession(ctx, sessionId, cwd);
  return { isSuper, residentPlain: !isSuper && residentDir };
}

/**
 * Default unnamed `sessionController.create` calls targeting the resident Super Agent workspace
 * to `agentPreset: 'super-agent'`, preventing DSH's blank-session reuse (`reuseLive`/`reuseSetup`)
 * from downgrading resident blank sessions back to `standard` while respecting explicit preset picks.
 */
export function installResidentSessionDefaultPreset(ctx, { store, principal = 'owner', logger = null } = {}) {
  if (!ctx || !store) return { dispose() {} };
  const cleanups = [];
  let disposed = false;

  function resolveCreateTargetCwd(req) {
    if (typeof req?.cwd === 'string' && req.cwd.trim()) return req.cwd.trim();
    if (typeof req?.workspaceId === 'string' && req.workspaceId.trim()) {
      const reg = ctx.workspaceRegistry ?? (typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : null);
      const ws = reg?.get?.(req.workspaceId) ?? (reg?.list?.() ?? []).find(it => (it?.id ?? it?.workspaceId) === req.workspaceId);
      const envDir = ws?.defaultEnvironmentId && typeof reg?.environments?.mainDirectory === 'function'
        ? reg.environments.mainDirectory(ws.defaultEnvironmentId)
        : '';
      return envDir || ws?.cwd || ws?.root || ws?.path || '';
    }
    return '';
  }

  function wrapController(sc) {
    if (disposed || !sc || typeof sc !== 'object' || typeof sc.create !== 'function') return () => {};
    if (sc.create.__studioResidentDefaultWrap) return () => {};
    const hadOwn = Object.prototype.hasOwnProperty.call(sc, 'create');
    const prevDesc = hadOwn ? Object.getOwnPropertyDescriptor(sc, 'create') : null;
    const protoCreate = Object.getPrototypeOf(sc)?.create;
    const orig = (!hadOwn && typeof protoCreate === 'function') ? protoCreate : sc.create;
    const wrapped = async function studioResidentCreate(request, ...rest) {
      if (!disposed && request && typeof request === 'object' && request.agentPreset === undefined) {
        const presets = typeof ctx.get === 'function' ? ctx.get('agentPresets') : ctx.agentPresets;
        if (presets) {
          const targetCwd = resolveCreateTargetCwd(request);
          if (targetCwd && isResidentWorkspaceDir(ctx, store, principal, targetCwd)) {
            try {
              return await orig.call(this, { ...request, agentPreset: SUPER_AGENT_PRESET_ID }, ...rest);
            } catch (err) {
              const code = err?.code ?? err?.data?.code ?? '';
              if (code === 'agent-preset/not-found' || code === 'agent-preset/invalid' || code === 'agent-preset/no-default') {
                logger?.debug?.('agent-studio: resident default preset fallback (%s)', code);
                return await orig.call(this, request, ...rest);
              }
              throw err;
            }
          }
        }
      }
      return await orig.call(this, request, ...rest);
    };
    wrapped.__studioResidentDefaultWrap = true;
    try {
      sc.create = wrapped;
    } catch (err) {
      logger?.debug?.('agent-studio: sessionController.create wrap skipped: %s', err?.message ?? err);
      return () => {};
    }
    return () => {
      try {
        if (Object.getOwnPropertyDescriptor(sc, 'create')?.value !== wrapped) return;
        if (hadOwn && prevDesc) Object.defineProperty(sc, 'create', prevDesc);
        else delete sc.create;
      } catch (err) {
        logger?.debug?.('agent-studio: sessionController.create restore skipped: %s', err?.message ?? err);
      }
    };
  }

  const immediate = typeof ctx.get === 'function' ? ctx.get('sessionController') : ctx.sessionController;
  if (immediate) cleanups.push(wrapController(immediate));
  if (typeof ctx.inject === 'function') {
    try {
      const fork = ctx.inject(['sessionController'], subCtx => {
        const sc = typeof subCtx?.get === 'function' ? subCtx.get('sessionController') : subCtx?.sessionController;
        const restore = wrapController(sc);
        if (typeof subCtx?.effect === 'function') subCtx.effect(() => restore);
        else cleanups.push(restore);
      });
      if (typeof fork?.dispose === 'function') cleanups.push(() => { void fork.dispose(); });
    } catch (err) {
      logger?.debug?.('agent-studio: sessionController inject hook skipped: %s', err?.message ?? err);
    }
  }
  return {
    dispose() {
      disposed = true;
      for (const fn of cleanups.splice(0).reverse()) {
        try { fn(); } catch (err) { logger?.debug?.('agent-studio: resident preset cleanup skipped: %s', err?.message ?? err); }
      }
    },
  };
}

/** Build a compact, secret-free fleet readiness & USD budget summary for Super Agent's live cockpit dock. */
export function buildSuperAgentFleetOverview(principal, { hosts, workspaces, getSuperAgentStatus, store }) {
  if (store) sharedMissionTracker.bindStore?.(store);
  const activeMissions = sharedMissionTracker.list(principal, { includeFinished: false, limit: 4 });
  const hostRows = typeof hosts?.list === 'function' ? hosts.list(principal) : [];
  const hostNameById = new Map();
  let hostsReady = 0;
  for (const h of hostRows) {
    if (!h) continue;
    hostNameById.set(h.host_id, h.name || h.host_id);
    if (h.state === HostState.ready && h.daemon_online !== false) hostsReady += 1;
  }

  const wsRows = typeof workspaces?.list === 'function' ? workspaces.list(principal, { include_failed: false }) : [];
  const connectedWs = [];
  let sandboxesConnected = 0;
  for (const w of wsRows) {
    if (!w || w.tombstone || w.state === EnvironmentState.removed) continue;
    const connected = w.state === EnvironmentState.ready && !w.error_code && w.connection?.state === ChannelState.connected;
    if (connected) {
      connectedWs.push(w);
      if (w.kind === EnvironmentKind.sandbox) sandboxesConnected += 1;
    }
  }

  const sa = typeof getSuperAgentStatus === 'function' ? getSuperAgentStatus(principal) : null;
  return {
    hosts_total: hostRows.length,
    hosts_ready: hostsReady,
    workspaces_total: wsRows.length,
    workspaces_connected: connectedWs.length,
    sandboxes_connected: sandboxesConnected,
    active_runs: sa?.active_runs ?? 0,
    pending_approvals: sa?.pending_approvals ?? 0,
    max_concurrent_runs: sa?.max_concurrent_runs ?? 6,
    fleet_tokens: sa?.fleet_tokens ?? 0,
    fleet_cost_usd: sa?.fleet_cost_usd ?? 0,
    effective_cost_usd: sa?.effective_cost_usd ?? sa?.fleet_cost_usd ?? 0,
    ...(sa?.today_cost_usd !== undefined ? { today_cost_usd: sa.today_cost_usd } : {}),
    ...(sa?.month_cost_usd !== undefined ? { month_cost_usd: sa.month_cost_usd } : {}),
    ...(sa?.fleet_estimated_cost_usd > 0 ? { fleet_estimated_cost_usd: sa.fleet_estimated_cost_usd } : {}),
    soft_cost_usd: sa?.soft_cost_usd ?? 0,
    hard_cost_usd: sa?.hard_cost_usd ?? 0,
    hard_limit_enabled: Boolean(sa?.hard_limit_enabled ?? ((sa?.hard_cost_usd ?? 0) > 0)),
    soft_budget_reached: Boolean(sa?.soft_budget_reached),
    hard_budget_reached: Boolean(sa?.hard_budget_reached),
    active_missions: activeMissions,
    workspaces: connectedWs.slice(0, 12).map(w => ({
      workspace_id: w.workspace_id,
      name: w.name,
      kind: w.kind,
      host_name: hostNameById.get(w.host_id) ?? '',
      branch: w.worktree?.branch ?? null,
      remote_root: w.remote_root ?? null,
      parent_repo_root: w.worktree?.parent_repo_root ?? null,
      dsh_workspace_id: w.dsh_workspace_id ?? null,
    })),
  };
}

/**
 * Resolve `session.folder.get` for remote `studio-sandbox` subagent cards (whose id is a `run_id`
 * or `subagent-<uuid>` session_id not present in DSH's local `ctx.sessions`), so Better Sidebar 0.36+
 * `registerAgentCardBadge` renders the real host/sandbox pill on subagent cards too.
 */
export function resolveSubagentSessionFolder(principal, id, { coordinator, runLineage, workspaces, hosts }) {
  if (!id || typeof id !== 'string') return null;
  let envId = null;
  if (typeof coordinator?.list === 'function') {
    const live = coordinator.list(principal).find(r => r && (r.run_id === id || r.session_id === id));
    if (live?.environment_id) envId = live.environment_id;
  }
  if (!envId && runLineage?.journal?.hasTables?.()) {
    const byRun = typeof runLineage.journal.getRun === 'function' ? runLineage.journal.getRun(principal, id) : null;
    if (byRun?.environment_id) envId = byRun.environment_id;
    else if (typeof runLineage.journal.listHistory === 'function') {
      const bySess = runLineage.journal.listHistory(principal, { session_id: id, include_read: true, limit: 1 })?.[0];
      if (bySess?.environment_id) envId = bySess.environment_id;
    }
  }
  if (!envId || typeof workspaces?.get !== 'function') return null;
  let ws;
  try { ws = workspaces.get(principal, envId); } catch (err) {
    console.warn('agent-studio: subagent folder lookup skipped:', err?.message ?? err);
    return null;
  }
  if (!ws || ws.tombstone || ws.state === EnvironmentState.removed) return { removed: true };
  let hostName = '';
  try { hostName = hosts?.get?.(principal, ws.host_id)?.name ?? ''; } catch (err) {
    console.warn('agent-studio: subagent host lookup skipped:', err?.message ?? err);
  }
  const connected = ws.state === EnvironmentState.ready && !ws.error_code && ws.connection?.state === ChannelState.connected;
  if (!connected) return { name: ws.name, kind: ws.kind, host: hostName, unavailable: true };
  return { name: ws.name, kind: ws.kind, host: hostName, path: ws.kind === EnvironmentKind.sandbox ? '/workspace' : ws.remote_root };
}

/**
 * Durable cross-restart orchestration recovery summary (`super_agent.resume` / `studio_super_agent_resume`):
 * gathers live runs, pending approvals, unread persisted terminal runs (D6-B), derived worktrees,
 * active PR reaction bindings, and actionable next-step recommendations.
 */
export function buildSuperAgentResumeSummary(principal, {
  store, hosts, workspaces, coordinator, runLineage, prReactions, getSuperAgentStatus, limit = 30,
}) {
  const fleet = buildSuperAgentFleetOverview(principal, { store, hosts, workspaces, getSuperAgentStatus });
  const wsRows = typeof workspaces?.list === 'function' ? workspaces.list(principal, { include_failed: false }) : [];
  const hostRows = typeof hosts?.list === 'function' ? hosts.list(principal) : [];
  const hostNameById = new Map(hostRows.map(h => [h.host_id, h.name || h.host_id]));
  const wsById = new Map(wsRows.map(w => [w.workspace_id, w]));

  const liveRaw = typeof coordinator?.list === 'function' ? coordinator.list(principal) : [];
  const liveDecorated = runLineage ? runLineage.decorateRuns(liveRaw, { includeJournal: false }) : liveRaw;
  const seenIds = new Set(liveDecorated.map(r => r.run_id));

  const unreadTerminal = [];
  const recentHistory = [];
  if (runLineage?.journal?.hasTables?.() && typeof runLineage.journal.listHistory === 'function') {
    const persisted = runLineage.journal.listHistory(principal, { include_read: true, limit: Math.min(Math.max(limit, 10), 100) }) ?? [];
    for (const row of persisted) {
      if (!row?.run_id) continue;
      if (!seenIds.has(row.run_id)) recentHistory.push(row);
      if (row.state !== RunState.running && !row.read_at && !row.acknowledged_at) unreadTerminal.push(row);
    }
  }

  const annotate = r => {
    const ws = r?.environment_id ? wsById.get(r.environment_id) : null;
    return {
      run_id: r.run_id,
      session_id: r.session_id,
      parent_session_id: r.parent_session_id ?? null,
      parent_run_id: r.parent_run_id ?? null,
      label: r.label ?? null,
      backend: r.backend,
      model: r.model ?? null,
      state: r.state,
      environment_id: r.environment_id,
      workspace_name: ws?.name ?? null,
      branch: ws?.worktree?.branch ?? null,
      host_name: ws ? (hostNameById.get(ws.host_id) ?? null) : null,
      pending_approval_id: r.pending_approval_id ?? null,
      pending_approval: r.pending_approval ?? null,
      latest_step: r.latest_step ?? null,
      diff_summary: r.diff_summary ?? null,
      usage_summary: r.usage_summary ?? null,
      error: r.error ?? null,
      started_at: r.started_at ?? null,
      finished_at: r.finished_at ?? null,
    };
  };

  const runningRuns = liveDecorated.filter(r => r.state === RunState.running).map(annotate);
  const pendingApprovals = runningRuns.filter(r => Boolean(r.pending_approval_id));
  const unreadTerminalRuns = unreadTerminal.slice(0, limit).map(annotate);
  const recentRuns = [...liveDecorated, ...recentHistory].slice(0, limit).map(annotate);

  const activeWorktrees = wsRows
    .filter(w => Boolean(w?.worktree && !w.tombstone && w.state !== EnvironmentState.removed))
    .map(w => ({
      workspace_id: w.workspace_id,
      name: w.name,
      kind: w.kind,
      state: w.state,
      connected: w.state === EnvironmentState.ready && !w.error_code && w.connection?.state === ChannelState.connected,
      host_name: hostNameById.get(w.host_id) ?? '',
      branch: w.worktree?.branch ?? null,
      parent_repo_root: w.worktree?.parent_repo_root ?? null,
      dsh_workspace_id: w.dsh_workspace_id ?? null,
    }));

  const rawPrs = typeof prReactions?.list === 'function' ? (prReactions.list(principal, { include_closed: false }) ?? []) : [];
  const activePrs = rawPrs.slice(0, 20).map(p => ({
    binding_id: p.binding_id,
    environment_id: p.environment_id,
    workspace_name: wsById.get(p.environment_id)?.name ?? null,
    pr_number: p.pr_number,
    state: p.state,
    ci_state: p.ci_state ?? null,
  }));

  const nextSteps = [];
  if (pendingApprovals.length > 0) nextSteps.push(`Escalate ${pendingApprovals.length} pending human approval(s) (#162).`);
  if (runningRuns.length > 0) nextSteps.push(`Await ${runningRuns.length} active run(s) via studio_agent_wait (no polling).`);
  const unreadFailed = unreadTerminalRuns.filter(r => r.state === RunState.failed || r.state === RunState.interrupted).length;
  if (unreadFailed > 0) nextSteps.push(`Inspect ${unreadFailed} unread failed/interrupted run(s) via studio_agent_replay.`);
  if (activeWorktrees.length > 0) nextSteps.push(`Review, integrate (studio_worktree_integrate), or settle ${activeWorktrees.length} active worktree(s).`);
  const failingPrs = activePrs.filter(p => p.ci_state === 'failed' || p.ci_state === 'failing').length;
  if (failingPrs > 0) nextSteps.push(`Investigate ${failingPrs} PR binding(s) with failing CI.`);

  if (store) sharedMissionTracker.bindStore?.(store);
  return {
    fleet,
    running_runs: runningRuns,
    pending_approvals: pendingApprovals,
    unread_terminal_runs: unreadTerminalRuns,
    active_worktrees: activeWorktrees,
    active_prs: activePrs,
    recent_runs: recentRuns,
    missions: sharedMissionTracker.list(principal, { includeFinished: true, limit: 6 }),
    recommended_next_steps: nextSteps,
  };
}

export async function ensureSuperAgentWorkspace(principal, { ctx, workspaces, store }) {
  const registry = ctx?.workspaceRegistry;
  requireThat(Boolean(registry && typeof registry.list === 'function'), 'workspace-registry-unavailable', 'dsh workspaceRegistry is not mounted');
  const studioRows = workspaces?.list?.(principal, { include_failed: true }) ?? [];
  const studioDshIds = new Set(studioRows.map(w => w?.dsh_workspace_id).filter(Boolean));
  const anchorsRoot = workspaces?.anchorsRoot ?? '';
  const existing = (registry.list() ?? []).find(item => {
    const id = item?.id ?? item?.workspaceId;
    const cwd = item?.cwd ?? item?.root ?? item?.path ?? '';
    return Boolean(id) && !studioDshIds.has(id) && (!cwd || !isUnderAnchorsRoot(anchorsRoot, cwd));
  });
  if (existing) return { dsh_workspace_id: existing.id ?? existing.workspaceId, created: false };
  const rootDir = typeof store?.path === 'string' && store.path.length > 0 ? dirname(store.path) : (typeof store?.root === 'string' ? store.root : '');
  requireThat(typeof registry.create === 'function' && rootDir.length > 0, 'workspace-create-unavailable', 'cannot create Super Agent central workspace');
  const superDir = join(rootDir, 'super-agent');
  mkdirSync(superDir, { recursive: true, mode: 0o700 });
  const created = await registry.create(superDir, 'Super Agent');
  return { dsh_workspace_id: created?.id ?? created?.workspaceId, created: true };
}
