// Layer 1 Cross-Workspace Multi-Goal Tasks, Managed Session Creation & Live Super Agent Briefing RPCs (Q14, Q16, I3/I5).
import { ChannelState, EnvironmentState, StudioError, fields, requireThat, text } from '../store.mjs';
import { HARNESS_BACKEND_RE } from '../profiles/harness-presets.mjs';
import { deliverSessionFollowup } from './assistant-dsh-bridge.mjs';
import { resolveSessionWorkspaceAndProject } from './budget-ledger.mjs';
import { isSubagentSession } from './assistant-home.mjs';
import { VALID_BACKENDS, normalizeBackend, validateBackendModel } from './model-switch-helpers.mjs';
import { withDshModelSyncProfiles } from './dsh-model-sync-helpers.mjs';
import { SUPER_AGENT_PRESET_ID } from './super-agent.mjs';
import { isSuperAgentSession } from './super-agent-cockpit.mjs';
import { deriveBackendFromProvider, deriveProviderFromPolicy } from './workspace-model-memory.mjs';
import { wrapUntrustedTriageItems } from './extensions-port.mjs';

const STUDIO_GOALS_CONTEXT_NAME = 'studio-assistant-goals';
const STUDIO_GOALS_CONTEXT_ORDER = 235;
const CLOSED_TASK_STATUSES = new Set(['done', 'cancelled']);
const SESSION_CREATE_RATE_WINDOW_MS = 60_000;
const SESSION_CREATE_RATE_MAX = 10;
const sessionCreateRateBuckets = new Map();

function enforceSessionCreateRateLimit(bucketKey, nowMs = Date.now()) {
  const cutoff = nowMs - SESSION_CREATE_RATE_WINDOW_MS;
  const list = (sessionCreateRateBuckets.get(bucketKey) ?? []).filter(ts => ts > cutoff);
  if (list.length >= SESSION_CREATE_RATE_MAX) {
    throw new StudioError('session-create-rate-limited', `session.create_managed rate limit (${SESSION_CREATE_RATE_MAX}/min) exceeded`);
  }
  list.push(nowMs);
  sessionCreateRateBuckets.set(bucketKey, list);
  if (sessionCreateRateBuckets.size > 256) {
    for (const [k, v] of sessionCreateRateBuckets) {
      if (!v.some(ts => ts > cutoff)) sessionCreateRateBuckets.delete(k);
    }
  }
}

export const ASSISTANT_TASK_RPC_METHODS = Object.freeze([
  'task.list',
  'task.get',
  'task.create',
  'task.update',
  'task.remove',
  'assistant.briefing.get',
  'session.create_managed',
]);

export function enrichTasksWithLiveState(principal, tasks, {
  workspaces = null, hosts = null, coordinator = null, runLineage = null, workflowEngine = null, prReactions = null,
} = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  if (list.length === 0) return [];
  const envIds = new Set(list.map(t => t.environment_id).filter(Boolean));
  const wfIds = new Set(list.map(t => t.workflow_run_id).filter(Boolean));
  const prIds = new Set(list.map(t => t.pr_binding_id).filter(Boolean));
  const needRuns = list.some(t => Boolean(t.run_id || t.session_id));

  const wsById = new Map();
  if (envIds.size > 0) {
    if (envIds.size <= 3 && typeof workspaces?.get === 'function') {
      for (const eid of envIds) { try { const w = workspaces.get(principal, eid); if (w) wsById.set(w.workspace_id, w); } catch { /* ignore */ } }
    } else if (typeof workspaces?.list === 'function') {
      for (const w of workspaces.list(principal, { include_failed: true }) ?? []) wsById.set(w.workspace_id, w);
    }
  }
  const hostNameById = new Map();
  const hostIds = new Set([...wsById.values()].map(w => w?.host_id).filter(Boolean));
  if (hostIds.size > 0) {
    if (hostIds.size <= 3 && typeof hosts?.get === 'function') {
      for (const hid of hostIds) { try { const h = hosts.get(principal, hid); if (h) hostNameById.set(h.host_id, h.name || h.host_id); } catch { /* ignore */ } }
    } else if (typeof hosts?.list === 'function') {
      for (const h of hosts.list(principal) ?? []) hostNameById.set(h.host_id, h.name || h.host_id);
    }
  }
  const runById = new Map(), activeRunBySess = new Map();
  if (needRuns && typeof coordinator?.list === 'function') {
    for (const r of coordinator.list(principal) ?? []) {
      runById.set(r.run_id, r);
      if (r?.session_id && r.state === 'running') activeRunBySess.set(r.session_id, r);
    }
  }
  const wfById = new Map();
  if (wfIds.size > 0) {
    if (wfIds.size <= 4 && typeof workflowEngine?.getRun === 'function') {
      for (const wid of wfIds) { try { const w = workflowEngine.getRun(principal, wid); if (w) wfById.set(w.workflow_run_id, w); } catch { /* ignore */ } }
    } else if (typeof workflowEngine?.listRuns === 'function') {
      for (const w of workflowEngine.listRuns(principal, { limit: 60 }) ?? []) wfById.set(w.workflow_run_id, w);
    }
  }
  const prById = new Map();
  if (prIds.size > 0) {
    if (prIds.size <= 4 && typeof prReactions?.get === 'function') {
      for (const pid of prIds) { try { const p = prReactions.get(principal, pid); if (p) prById.set(p.binding_id, p); } catch { /* ignore */ } }
    } else if (typeof prReactions?.list === 'function') {
      for (const p of prReactions.list(principal, { include_closed: true }) ?? []) prById.set(p.binding_id, p);
    }
  }

  return list.map(t => {
    const ws = t.environment_id ? wsById.get(t.environment_id) : null;
    let run = (t.run_id && runById.get(t.run_id)) || (t.session_id && activeRunBySess.get(t.session_id)) || null;
    if (!run && t.run_id && typeof runLineage?.journal?.getRun === 'function') {
      try { run = runLineage.journal.getRun(principal, t.run_id) ?? null; } catch (err) { void err; }
    }
    let wf = t.workflow_run_id ? (wfById.get(t.workflow_run_id) ?? null) : null;
    if (!wf && t.workflow_run_id && typeof workflowEngine?.getRun === 'function') {
      try { wf = workflowEngine.getRun(principal, t.workflow_run_id) ?? null; } catch (err) { void err; }
    }
    const pr = t.pr_binding_id ? prById.get(t.pr_binding_id) : null;
    const connected = Boolean(ws && !ws.tombstone && ws.state === EnvironmentState.ready && !ws.error_code && ws.connection?.state === ChannelState.connected);
    return {
      ...t, workspace_name: ws?.name ?? null, host_name: ws ? (hostNameById.get(ws.host_id) ?? null) : null,
      dsh_workspace_id: ws?.dsh_workspace_id ?? null, workspace_connected: ws ? connected : null,
      live_run_state: run?.state ?? null, live_pending_approval: Boolean(run?.state === 'running' && run?.pending_approval_id),
      live_workflow_status: wf?.status ?? wf?.workflow_status ?? null, live_pr_state: pr?.state ?? null, live_pr_ci: pr?.ci_state ?? null,
    };
  });
}

async function handleCreateManagedSession(principal, input, signal, {
  ctx, router, store, hosts, workspaces, profiles, projects, budgetLedger, assistantTasks, sessionDefaults, dshModelSync,
  getSessionPersistence, serverActor, isResidentCaller, callerSessionId, resolveConsistentProjectId,
} = {}) {
  fields(input, [
    'environment_id', 'title', 'initial_prompt', 'backend', 'dsh_provider', 'model',
    'reasoning_effort', 'project_id', 'task_id', 'caller_session_id',
  ], ['environment_id']);
  const envId = text(input.environment_id, 'environment_id', 128);
  requireThat(Boolean(workspaces && typeof workspaces.get === 'function'), 'workspaces-unavailable', 'workspaces service is not mounted');
  const ws = workspaces.get(principal, envId);
  requireThat(Boolean(ws && !ws.tombstone && ws.state !== EnvironmentState.removed), 'workspace-removed', `workspace "${envId}" was removed`);
  const connected = ws.state === EnvironmentState.ready && !ws.error_code && ws.connection?.state === ChannelState.connected;
  requireThat(connected, 'workspace-unavailable', `workspace "${ws.name || envId}" is not connected (state=${ws.state})`);
  requireThat(Boolean(ws.dsh_workspace_id), 'workspace-dsh-unbound', `workspace "${ws.name || envId}" has no bound DSH workspace`);

  // Pre-create Q16/I3/I5 ACL: verify caller authority, project boundary, host tags, rate/budget, task_id, prompt, and model BEFORE minting a session.
  const projectId = resolveConsistentProjectId(principal, { project_id: input.project_id, environment_id: envId });
  if (serverActor !== 'owner' && !isResidentCaller) {
    requireThat(Boolean(callerSessionId), 'cross-project-forbidden', 'non-owner session.create_managed requires verified Resident Assistant or same-project caller session (Q16)');
    const srcInfo = await resolveSessionWorkspaceAndProject({ ctx, router, workspaces, projects, principal, sessionPersistence: getSessionPersistence }, callerSessionId);
    requireThat(
      Boolean(srcInfo?.projectId && projectId && srcInfo.projectId === projectId),
      'cross-project-forbidden',
      `caller session "${callerSessionId}" cannot create a session outside project boundary (Q16)`,
    );
  }
  if (typeof projects?.assertWorkspaceHostAllowed === 'function' && hosts) {
    projects.assertWorkspaceHostAllowed(principal, ws, { workspaces, hosts });
  }
  if (serverActor !== 'owner') {
    enforceSessionCreateRateLimit(`${principal}:${callerSessionId || serverActor}`);
  }
  const taskId = input.task_id ? text(input.task_id, 'task_id', 128) : null;
  if (taskId) {
    requireThat(Boolean(assistantTasks), 'assistant-tasks-unavailable', 'assistant tasks service is not mounted');
    const existingTask = assistantTasks.get(principal, taskId);
    if (existingTask.project_id && projectId && existingTask.project_id !== projectId) {
      throw new StudioError('cross-project-forbidden', `task "${taskId}" belongs to project "${existingTask.project_id}", not "${projectId}" (Q16)`);
    }
    if (CLOSED_TASK_STATUSES.has(existingTask.status)) {
      throw new StudioError('invalid-state', `task "${taskId}" is already ${existingTask.status}; reopen it before attaching a new session`);
    }
  }
  const initialPrompt = input.initial_prompt !== undefined && input.initial_prompt !== null
    ? String(input.initial_prompt).trim()
    : '';
  if (initialPrompt) {
    requireThat(
      initialPrompt.length <= 8000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(initialPrompt),
      'invalid-input',
      'initial_prompt',
    );
    if (typeof budgetLedger?.checkAndReserve === 'function') {
      const verdict = budgetLedger.checkAndReserve(principal, { project_id: projectId, environment_id: envId, dryRun: true });
      if (verdict?.blocked) {
        throw new StudioError('budget-limit-exceeded', `budget cap reached (${verdict.period || 'budget'}); refusing to start managed session prompt`);
      }
    }
  }

  let validatedModelSelection = null;
  let validatedEffort = null;
  if (input.backend !== undefined || input.dsh_provider !== undefined || input.model !== undefined || input.reasoning_effort !== undefined) {
    const hasRoute = Boolean(input.backend || input.dsh_provider);
    requireThat(hasRoute, 'invalid-input', 'backend or dsh_provider is required when specifying model or reasoning_effort');
    const rawBackend = input.backend ? text(input.backend, 'backend', 64) : 'dsh';
    const normBackend = normalizeBackend(rawBackend);
    const isDsh = normBackend === 'dsh';
    if (!isDsh) {
      requireThat(VALID_BACKENDS.has(normBackend) || HARNESS_BACKEND_RE.test(normBackend), 'invalid-backend', `unsupported backend: ${rawBackend}`);
      const effProfiles = withDshModelSyncProfiles(profiles, dshModelSync);
      const profileId = effProfiles?.assigned?.(ws.host_id);
      const profileContent = profileId ? effProfiles?.get?.(principal, profileId)?.content : null;
      validateBackendModel(profileContent, normBackend, input.model ? text(input.model, 'model', 160) : undefined);
    }
    const rawDshProv = input.dsh_provider ? text(input.dsh_provider, 'dsh_provider', 128) : undefined;
    let rawModel = input.model ? text(input.model, 'model', 160) : undefined;
    if (isDsh && rawDshProv && rawModel?.startsWith(`${rawDshProv}/`)) rawModel = rawModel.slice(rawDshProv.length + 1);
    const provModel = deriveProviderFromPolicy({ backend: normBackend, dsh_provider: rawDshProv, model: rawModel });
    requireThat(Boolean(provModel?.provider && provModel?.model), 'invalid-input', 'unable to resolve provider/model for session.create_managed');
    validatedEffort = input.reasoning_effort ? text(input.reasoning_effort, 'reasoning_effort', 32) : null;
    const llm = typeof ctx?.get === 'function' ? (ctx.get('llm') ?? ctx.llm) : ctx?.llm;
    let chosenModel = provModel.model;
    if (!rawModel && chosenModel === 'default' && typeof llm?.listModels === 'function') {
      try {
        const catalog = (await llm.listModels(provModel.provider)) ?? [];
        const firstId = typeof catalog[0] === 'string' ? catalog[0] : catalog[0]?.id;
        if (firstId) chosenModel = firstId;
      } catch (err) {
        ctx?.logger?.debug?.('agent-studio: managed session catalog default lookup skipped: %s', err?.message ?? err);
      }
    }
    if (rawModel && typeof llm?.isModelInCatalog === 'function') {
      const inCatalog = await llm.isModelInCatalog(provModel.provider, chosenModel);
      if (inCatalog === false) {
        throw new StudioError('model-unavailable', `model "${chosenModel}" is not in provider "${provModel.provider}" catalog`);
      }
    }
    const candidate = {
      provider: provModel.provider,
      model: chosenModel,
      ...(validatedEffort ? { reasoningEffort: validatedEffort } : {}),
    };
    if (llm && typeof llm.resolveCallConfig === 'function') {
      try {
        await llm.resolveCallConfig(candidate);
      } catch (err) {
        throw new StudioError('model-unavailable', `model selection ${candidate.provider}/${candidate.model} is not available: ${err?.message ?? err}`);
      }
    }
    validatedModelSelection = candidate;
  }

  const controller = typeof ctx?.get === 'function' ? ctx.get('sessionController') : ctx?.sessionController;
  requireThat(Boolean(controller && typeof controller.create === 'function'), 'session-controller-unavailable', 'DSH sessionController service is unavailable');

  const created = await controller.create({ workspaceId: ws.dsh_workspace_id });
  const sessionId = created?.sessionId;
  requireThat(Boolean(sessionId), 'session-create-failed', 'sessionController.create did not return sessionId');

  const requestedTitle = input.title ? text(input.title, 'title', 160) : null;
  let appliedTitle = null;
  if (requestedTitle) {
    try {
      const titles = typeof ctx?.get === 'function' ? ctx.get('sessionTitle') : ctx?.sessionTitle;
      const liveSess = ctx?.sessions?.get?.(sessionId);
      if (titles && typeof titles.rename === 'function' && liveSess) {
        const res = titles.rename(liveSess, requestedTitle);
        appliedTitle = (typeof res?.title === 'string' && res.title) ? res.title : requestedTitle;
      }
    } catch (err) {
      ctx?.logger?.debug?.('agent-studio: managed session rename skipped: %s', err?.message ?? err);
    }
  }

  if (validatedModelSelection) {
    const agent = ctx?.agents?.get?.(sessionId);
    if (agent && typeof agent.model?.select === 'function') {
      agent.model.select(validatedModelSelection);
    }
    if (sessionDefaults) {
      const derived = deriveBackendFromProvider(validatedModelSelection.provider, validatedModelSelection.model);
      sessionDefaults.set(sessionId, {
        backend: derived.backend,
        ...(derived.dsh_provider ? { dsh_provider: derived.dsh_provider } : {}),
        model: derived.model,
        ...(validatedEffort ? { reasoning_effort: validatedEffort } : {}),
        dsh_synced: true,
      });
    }
  }

  if (taskId && assistantTasks) {
    assistantTasks.update(principal, taskId, {
      environment_id: envId,
      session_id: sessionId,
      ...(projectId ? { project_id: projectId } : {}),
    }, { actor: serverActor, triageMode: false });
  }

  let promptQueued = false;
  if (initialPrompt) {
    await deliverSessionFollowup({
      ctx, router, workspaces, projects, store, principal,
      sessionPersistence: getSessionPersistence,
      callerSessionId,
      callerIsResidentAssistant: isResidentCaller,
      projectId,
      targetSessionId: sessionId,
      message: initialPrompt,
      actor: serverActor,
      signal,
    });
    promptQueued = true;
    if (taskId && assistantTasks) {
      try {
        assistantTasks.update(principal, taskId, { status: 'in_progress' }, { actor: serverActor, triageMode: false });
      } catch (err) {
        ctx?.logger?.warn?.('agent-studio: managed session post-queue task status update skipped: %s', err?.message ?? err);
      }
    }
  }

  store?.audit?.(principal, 'assistant.session.create_managed', sessionId, promptQueued ? 'queued' : 'created', {
    environment_id: envId,
    project_id: projectId,
    task_id: taskId,
    actor: serverActor,
  });

  return {
    session_id: sessionId,
    environment_id: envId,
    workspace_name: ws.name,
    dsh_workspace_id: ws.dsh_workspace_id,
    project_id: projectId,
    title: appliedTitle,
    prompt_queued: promptQueued,
    ...(taskId ? { task_id: taskId } : {}),
  };
}

function handleAssistantBriefingGet(principal, input, {
  assistantTasks, assistantTriage, assistantMemory, workspaces, hosts, coordinator, runLineage, workflowEngine, prReactions, via = null,
} = {}) {
  fields(input ?? {}, ['project_id', 'task_limit', 'triage_limit']);
  const projectId = input?.project_id ? text(input.project_id, 'project_id', 128) : null;
  const taskLimit = Math.max(1, Math.min(30, Number(input?.task_limit) || 12));
  const triageLimit = Math.max(1, Math.min(25, Number(input?.triage_limit) || 10));

  const rawTasks = assistantTasks ? assistantTasks.list(principal, { project_id: projectId, include_closed: false, limit: taskLimit }) : [];
  const tasks = enrichTasksWithLiveState(principal, rawTasks, { workspaces, hosts, coordinator, runLineage, workflowEngine, prReactions });
  const triage = assistantTriage ? assistantTriage.listTriage(principal, { project_id: projectId, state: 'open', limit: triageLimit }) : [];
  const allMem = assistantMemory ? assistantMemory.list(principal, { project_id: projectId, include_archived: false, limit: 100 }) : [];
  const unconfirmed = allMem.filter(e => e && !e.confirmed && !e.archived);
  const memoryDrafts = unconfirmed.slice(0, 8);
  const pendingDraftCount = typeof assistantMemory?.countPendingDrafts === 'function'
    ? assistantMemory.countPendingDrafts(principal, { project_id: projectId })
    : unconfirmed.length;
  const checkpoints = assistantTriage ? assistantTriage.listCheckpoints(principal, { project_id: projectId, state: 'sleeping_awaiting_human', limit: 6 }) : [];
  const tCounts = assistantTriage?.getAttentionCounts?.(principal, { project_id: projectId }) ?? { urgent_triage: 0, action_triage: 0, open_triage: 0, sleeping_checkpoints: 0 };
  const taskCounts = assistantTasks?.getActiveCounts?.(principal, { project_id: projectId }) ?? { open_tasks: 0, high_priority: 0, waiting_human: 0, blocked: 0 };
  const isAgentCaller = via === 'mcp' || via === 'orchestrator';
  const wrapped = isAgentCaller ? wrapUntrustedTriageItems(triage, { tag: 'untrusted_triage_briefing' }) : null;

  return {
    tasks,
    ...(isAgentCaller ? { untrusted_triage_envelope: wrapped.envelope } : { triage }),
    memory_drafts: memoryDrafts,
    checkpoints,
    counts: { ...tCounts, ...taskCounts, pending_memory_drafts: pendingDraftCount },
  };
}

export async function dispatchAssistantTaskRpc(method, input, signal, principal, deps = {}) {
  const {
    assistantTasks, serverActor = 'owner', requireOwnerActor, resolveConsistentProjectId,
    workspaces, hosts, coordinator, runLineage, workflowEngine, prReactions,
  } = deps;
  const enrichDeps = { workspaces, hosts, coordinator, runLineage, workflowEngine, prReactions };
  switch (method) {
    case 'task.list': {
      requireThat(Boolean(assistantTasks), 'assistant-tasks-unavailable', 'assistant tasks service is not mounted');
      fields(input ?? {}, ['status', 'project_id', 'environment_id', 'include_closed', 'limit']);
      const rows = assistantTasks.list(principal, {
        status: input?.status ? text(input.status, 'status', 32) : null,
        project_id: input?.project_id ? text(input.project_id, 'project_id', 128) : null,
        environment_id: input?.environment_id ? text(input.environment_id, 'environment_id', 128) : null,
        include_closed: input?.include_closed === true,
        limit: input?.limit,
      });
      return { tasks: enrichTasksWithLiveState(principal, rows, enrichDeps) };
    }
    case 'task.get': {
      requireThat(Boolean(assistantTasks), 'assistant-tasks-unavailable', 'assistant tasks service is not mounted');
      fields(input ?? {}, ['task_id'], ['task_id']);
      const row = assistantTasks.get(principal, text(input.task_id, 'task_id', 128));
      const [enriched] = enrichTasksWithLiveState(principal, [row], enrichDeps);
      return { task: enriched };
    }
    case 'task.create': {
      requireThat(Boolean(assistantTasks), 'assistant-tasks-unavailable', 'assistant tasks service is not mounted');
      const projectId = resolveConsistentProjectId(principal, input ?? {});
      const created = assistantTasks.create(principal, {
        ...(input ?? {}),
        ...(projectId ? { project_id: projectId } : {}),
      }, { actor: serverActor, triageMode: false });
      const [enriched] = enrichTasksWithLiveState(principal, [created], enrichDeps);
      return { task: enriched };
    }
    case 'task.update': {
      requireThat(Boolean(assistantTasks), 'assistant-tasks-unavailable', 'assistant tasks service is not mounted');
      requireThat(Boolean(input?.task_id), 'invalid-input', 'task_id is required');
      const tid = text(input.task_id, 'task_id', 128);
      const existing = assistantTasks.get(principal, tid);
      const mergedProject = input.project_id !== undefined ? input.project_id : existing.project_id;
      const mergedEnv = input.environment_id !== undefined ? input.environment_id : existing.environment_id;
      const projectId = (input.project_id !== undefined || input.environment_id !== undefined)
        ? resolveConsistentProjectId(principal, { project_id: mergedProject, environment_id: mergedEnv })
        : undefined;
      const updated = assistantTasks.update(principal, tid, {
        ...input,
        ...(projectId !== undefined ? { project_id: projectId } : {}),
      }, { actor: serverActor, triageMode: false });
      const [enriched] = enrichTasksWithLiveState(principal, [updated], enrichDeps);
      return { task: enriched };
    }
    case 'task.remove': {
      requireOwnerActor('task.remove');
      requireThat(Boolean(assistantTasks), 'assistant-tasks-unavailable', 'assistant tasks service is not mounted');
      fields(input ?? {}, ['task_id'], ['task_id']);
      return assistantTasks.remove(principal, text(input.task_id, 'task_id', 128), { actor: 'owner', triageMode: false });
    }
    case 'assistant.briefing.get':
      return handleAssistantBriefingGet(principal, input, deps);
    case 'session.create_managed':
      return handleCreateManagedSession(principal, input ?? {}, signal, deps);
    default:
      throw new StudioError('unknown-method', `unknown assistant task method: ${method}`);
  }
}

/**
 * Mount DSH 0.4 `ctx.systemPrompt.context` injecting active cross-workspace goals ONLY into
 * Resident Personal Assistant / Super Agent sessions (`interpolate: false` so literal `{{...}}` never throws).
 */
export function installAssistantGoalsContext(ctx, {
  assistantTasks, store, principal, maxItems = 8, maxChars = 1600, logger = null,
} = {}) {
  if (!ctx || typeof ctx.inject !== 'function' || !assistantTasks) return { dispose() {} };
  let disposed = false;
  let fork = null;
  try {
    fork = ctx.inject(['systemPrompt'], scope => {
      if (disposed || typeof scope?.systemPrompt?.context !== 'function') return;
      const disposeCtx = scope.systemPrompt.context({
        name: STUDIO_GOALS_CONTEXT_NAME,
        order: STUDIO_GOALS_CONTEXT_ORDER,
        interpolate: false,
        text: assemblyCtx => {
          if (disposed) return '';
          try {
            const session = assemblyCtx?.session;
            if (!session || isSubagentSession(session)) return '';
            // Strictly inject Goal Board ONLY into verified `super-agent` preset sessions (never plain central shell with bash/write, Q16/I3).
            const presets = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : ctx?.agentPresets;
            const livePreset = typeof presets?.presetForSession === 'function' ? presets.presetForSession(session) : null;
            const isVerifiedSa = livePreset
              ? livePreset === SUPER_AGENT_PRESET_ID
              : ((session.header?.agentPreset ?? session.agentPreset) === SUPER_AGENT_PRESET_ID || isSuperAgentSession(ctx, session.id, ''));
            if (!isVerifiedSa) return '';
            return assistantTasks.formatContext(principal, { maxItems, maxChars }) || '';
          } catch (err) {
            logger?.warn?.('agent-studio: studio-assistant-goals context render skipped: %s', err?.message ?? err);
            return '';
          }
        },
      });
      if (typeof scope.effect === 'function' && typeof disposeCtx === 'function') {
        scope.effect(() => disposeCtx);
      }
    });
  } catch (err) {
    logger?.debug?.('agent-studio: optional systemPrompt goals injection skipped: %s', err?.message ?? err);
  }
  return {
    dispose() {
      disposed = true;
      try { fork?.dispose?.(); } catch (err) { logger?.debug?.('agent-studio: goals context dispose skipped: %s', err?.message ?? err); }
      fork = null;
    },
  };
}
