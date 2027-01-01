// Managed Session Creation RPC extracted from assistant-tasks-rpc.mjs (Q14, Q16, I3/I5).
import { ChannelState, EnvironmentState, StudioError, fields, requireThat, text } from '../store.mjs';
import { HARNESS_BACKEND_RE } from '../profiles/harness-presets.mjs';
import { deliverSessionFollowup } from './assistant-dsh-bridge.mjs';
import { resolveSessionWorkspaceAndProject } from './budget-ledger.mjs';
import { VALID_BACKENDS, normalizeBackend, validateBackendModel } from './model-switch-helpers.mjs';
import { withDshModelSyncProfiles } from './dsh-model-sync-helpers.mjs';
import { deriveBackendFromProvider, deriveProviderFromPolicy } from './workspace-model-memory.mjs';
import { containsPlaintextSecret, stripUnsafeText } from './extensions-port.mjs';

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

export async function handleCreateManagedSession(principal, input, signal, {
  ctx, router, store, hosts, workspaces, profiles, projects, budgetLedger, assistantTasks, sessionDefaults, dshModelSync,
  getSessionPersistence, serverActor, isResidentCaller, callerSessionId, resolveConsistentProjectId, onBeforeInitialPrompt,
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

  // Pre-create Q16/I3/I5 ACL: verify caller authority, project boundary, host tags, rate/budget, task_id, title, prompt, and model BEFORE minting a session.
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
    // Fail-closed: a project-scoped task cannot attach to a workspace outside its project (including unassigned workspaces).
    if (existingTask.project_id && existingTask.project_id !== projectId) {
      throw new StudioError(
        'cross-project-forbidden',
        `task "${taskId}" belongs to project "${existingTask.project_id}", not "${projectId || 'unassigned'}" (Q16)`,
      );
    }
    if (CLOSED_TASK_STATUSES.has(existingTask.status)) {
      throw new StudioError('invalid-state', `task "${taskId}" is already ${existingTask.status}; reopen it before attaching a new session`);
    }
  }
  let requestedTitle = null;
  if (input.title !== undefined && input.title !== null && input.title !== '') {
    requireThat(typeof input.title === 'string', 'invalid-input', 'title must be a string');
    const cleanedTitle = stripUnsafeText(text(input.title, 'title', 160)).trim();
    requireThat(!containsPlaintextSecret(input.title) && !containsPlaintextSecret(cleanedTitle), 'task-secret-rejected', 'plaintext secrets cannot be passed in session title (I1/I17)');
    if (cleanedTitle) requestedTitle = cleanedTitle;
  }
  let initialPrompt = '';
  if (input.initial_prompt !== undefined && input.initial_prompt !== null) {
    requireThat(typeof input.initial_prompt === 'string', 'invalid-input', 'initial_prompt must be a string');
    const trimmedPrompt = input.initial_prompt.trim();
    if (trimmedPrompt) {
      requireThat(
        trimmedPrompt.length <= 8000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(trimmedPrompt),
        'invalid-input',
        'initial_prompt',
      );
      const cleanedPrompt = stripUnsafeText(trimmedPrompt).trim();
      requireThat(Boolean(cleanedPrompt), 'invalid-input', 'initial_prompt');
      requireThat(!containsPlaintextSecret(trimmedPrompt) && !containsPlaintextSecret(cleanedPrompt), 'task-secret-rejected', 'plaintext secrets cannot be passed in initial_prompt (I1/I17)');
      initialPrompt = cleanedPrompt;
      if (typeof budgetLedger?.checkAndReserve === 'function') {
        const verdict = budgetLedger.checkAndReserve(principal, { project_id: projectId, environment_id: envId, dryRun: true });
        if (verdict?.blocked) {
          throw new StudioError('budget-limit-exceeded', `budget cap reached (${verdict.period || 'budget'}); refusing to start managed session prompt`);
        }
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

  let promptQueued = false;
  if (typeof onBeforeInitialPrompt === 'function') {
    onBeforeInitialPrompt(sessionId);
  }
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
  }

  // Bind task_id ONLY after prompt delivery succeeds so failed followups never leave orphaned session bindings on the task.
  if (taskId && assistantTasks) {
    const patch = {
      environment_id: envId,
      session_id: sessionId,
      ...(projectId ? { project_id: projectId } : {}),
      ...(promptQueued ? { status: 'in_progress' } : {}),
    };
    assistantTasks.update(principal, taskId, patch, { actor: serverActor, triageMode: false });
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
