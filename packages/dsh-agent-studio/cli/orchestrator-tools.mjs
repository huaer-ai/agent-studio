// Layer 2 Central Orchestrator `studio_*` tools (zero collision with ds-harness-remote's `remote_*`)
// and T3 Code-style intra-backend live model switching (`switchSessionModel`).
import { AgentBackend, StudioError, requireThat } from '../store.mjs';
import { BACKEND_PROTOCOLS } from '../profiles/schema.mjs';
import { makeRunTargetMismatchError } from '../router/agent-run-helpers.mjs';
import { allocateSwitchRequestSeq, isSwitchRequestSuperseded, reconcileSessionDefault, recordExplicitSessionDefault, recordOwnedExplicitSessionDefault, watchUnknownModelSwitch } from './session-defaults.mjs';

const VALID_BACKENDS = new Set(Object.values(AgentBackend));
const normalizeBackend = value => value === 'claude' ? AgentBackend.claudeCode : value;

/**
 * Validate that (backend, model) is protocol-compatible with the host's Profile.model_config.
 * Throws explicit StudioError('incompatible-backend-protocol') when a provider protocol disagrees with the backend.
 */
export function validateBackendModel(profileContent, backend, model) {
  const norm = normalizeBackend(backend);
  requireThat(VALID_BACKENDS.has(norm), 'invalid-backend', `unsupported backend: ${String(backend)}`);
  const providers = profileContent?.model_config?.providers;
  if (!providers || Object.keys(providers).length === 0) return;

  const allowedProtocols = BACKEND_PROTOCOLS[norm] ?? [];
  const bindings = profileContent?.model_config?.backend_bindings ?? {};
  const explicitBinding = bindings[norm] ?? (norm === AgentBackend.claudeCode ? bindings.claude : undefined);
  if (explicitBinding) {
    const prov = providers[explicitBinding.provider];
    if (prov) {
      requireThat(
        allowedProtocols.includes(prov.api),
        'incompatible-backend-protocol',
        `backend ${norm} does not support provider protocol ${prov.api}`,
      );
    }
  }

  if (typeof model !== 'string' || model.length === 0) return;
  requireThat(model.trim().length > 0 && model === model.trim(), 'invalid-model', 'model must not have leading or trailing whitespace');
  const rawModel = model;
  const slash = rawModel.indexOf('/');
  const hasRoutePrefix = slash > 0;
  const routePrefix = hasRoutePrefix ? rawModel.slice(0, slash) : '';
  const bareModel = hasRoutePrefix ? rawModel.slice(slash + 1) : rawModel;

  // Mirror Go runner/model_route.go selectModelRoute:
  // 1) Known provider route prefix "route/bare" -> require non-empty bare model id & compatible protocol.
  if (hasRoutePrefix && Object.hasOwn(providers, routePrefix)) {
    requireThat(bareModel.trim().length > 0, 'invalid-model', `empty model id for provider route "${routePrefix}"`);
    requireThat(bareModel === bareModel.trim(), 'invalid-model', `malformed whitespace in model id for provider route "${routePrefix}"`);
    const prov = providers[routePrefix];
    requireThat(allowedProtocols.includes(prov.api), 'incompatible-backend-protocol', `backend ${norm} cannot use provider ${routePrefix} (${prov.api})`);
    return;
  }

  // 2) Declared model IDs (including upstream IDs containing "/", e.g. "org/model-v2").
  let matchedIncompatible = null;
  for (const route of Object.keys(providers).sort()) {
    const prov = providers[route];
    const listed = Array.isArray(prov.models) ? prov.models.map(item => (typeof item === 'string' ? item : item?.id)).filter(Boolean) : [];
    if (!listed.includes(rawModel)) continue;
    if (allowedProtocols.includes(prov.api)) return;
    if (!matchedIncompatible) matchedIncompatible = { route, api: prov.api };
  }
  if (matchedIncompatible) {
    requireThat(false, 'incompatible-backend-protocol', `model ${rawModel} belongs to provider ${matchedIncompatible.route} (${matchedIncompatible.api}), incompatible with ${norm}`);
  }

  // 3) Unknown "route/..." prefix that is not a declared upstream model ID.
  if (hasRoutePrefix) {
    requireThat(false, 'unknown-model-provider', `unknown model provider route "${routePrefix}"`);
  }
}

function resolveModelRoute(profileContent, backend, model) {
  const providers = profileContent?.model_config?.providers ?? {};
  const names = Object.keys(providers).sort();
  if (names.length === 0) return '';
  if (typeof model === 'string' && model.includes('/')) {
    const slash = model.indexOf('/');
    const route = model.slice(0, slash);
    if (route && Object.hasOwn(providers, route)) return route;
  }
  if (typeof model === 'string' && model.length > 0) {
    const allowed = BACKEND_PROTOCOLS[backend] ?? [];
    for (const route of names) {
      const prov = providers[route];
      if (!allowed.includes(prov.api)) continue;
      const listed = Array.isArray(prov.models)
        ? prov.models.map(item => (typeof item === 'string' ? item : item?.id)).filter(Boolean)
        : [];
      if (listed.includes(model)) return route;
    }
  }
  const bindings = profileContent?.model_config?.backend_bindings ?? {};
  const bound = bindings[backend] ?? (backend === AgentBackend.claudeCode ? bindings.claude : undefined);
  if ((!model || model.length === 0) && bound?.provider && Object.hasOwn(providers, bound.provider)) return bound.provider;
  return '';
}

function assertExpectedRun(principal, session_id, expected_run_id, active, { store, backend, model }) {
  if (expected_run_id === undefined) return;
  const activeId = active?.id ?? null;
  if (activeId === expected_run_id) return;
  store.audit(principal, 'session.switch_model', session_id, 'target_mismatch', { expected_run_id, active_run_id: activeId, backend, model });
  throw makeRunTargetMismatchError(session_id, expected_run_id, activeId);
}

/**
 * Single-session model/reasoning switch (kernel action.switchSessionModel, T3 Code experience):
 * - Same backend & same provider route -> hot-switch model/reasoning_effort on Go Host Daemon live.
 * - Different backend OR different provider route (for CLIs whose endpoint is env-pinned at launch)
 *   -> refuse mutating state in place and return `{ mode: 'fork_required', ... }`.
 */
export async function switchSessionModel(principal, { session_id, backend, model: rawModel, reasoning_effort: rawEffort, expected_run_id }, {
  coordinator,
  store,
  profileForSession = () => undefined,
  sessionDefaults,
}) {
  requireThat(typeof session_id === 'string' && session_id.length > 0, 'invalid-input', 'session_id is required');
  requireThat(typeof rawModel === 'string' && rawModel.trim().length > 0, 'invalid-input', 'model is required');
  requireThat(expected_run_id === undefined || (typeof expected_run_id === 'string' && expected_run_id.trim().length > 0), 'invalid-input', 'expected_run_id must be a non-empty string');
  const model = rawModel.trim();
  const reasoning_effort = typeof rawEffort === 'string' ? (rawEffort.trim() || undefined) : undefined;
  const normBackend = normalizeBackend(backend);
  requireThat(VALID_BACKENDS.has(normBackend), 'invalid-backend', `unsupported backend: ${String(backend)}`);

  let active = coordinator.activeForSession(principal, session_id);
  if (expected_run_id !== undefined) assertExpectedRun(principal, session_id, expected_run_id, active, { store, backend: normBackend, model });
  const trackerOwner = sessionDefaults ?? coordinator;
  const requestSeq = allocateSwitchRequestSeq(trackerOwner, session_id);
  const checkFresh = () => {
    if (!isSwitchRequestSuperseded(trackerOwner, session_id, requestSeq)) return;
    throw new StudioError('model-switch-superseded', `model-switch-superseded: switch request ${requestSeq} for session ${session_id} superseded by newer request`);
  };
  let profileContent;
  for (let attempt = 0; ; attempt += 1) {
    const queriedId = active?.id ?? null;
    profileContent = await profileForSession(principal, session_id, active);
    active = coordinator.activeForSession(principal, session_id);
    if (expected_run_id !== undefined) { assertExpectedRun(principal, session_id, expected_run_id, active, { store, backend: normBackend, model }); break; }
    if ((active?.id ?? null) === queriedId) break;
    if (attempt >= 2) assertExpectedRun(principal, session_id, queriedId ?? 'none', active, { store, backend: normBackend, model });
  }
  validateBackendModel(profileContent, normBackend, model);
  if (isSwitchRequestSuperseded(trackerOwner, session_id, requestSeq)) {
    const err = new StudioError('model-switch-superseded', `model-switch-superseded: switch request ${requestSeq} for session ${session_id} superseded by newer request`);
    store.audit(principal, 'session.switch_model', session_id, 'superseded', { ...(active ? { run_id: active.id } : {}), backend: normBackend, model, message: err.message });
    throw err;
  }
  reconcileSessionDefault(sessionDefaults, coordinator, principal, session_id);
  if (active && active.backend !== normBackend) {
    store.audit(principal, 'session.switch_model', session_id, 'fork_required', { previous_backend: active.backend, next_backend: normBackend, model });
    return { mode: 'fork_required', session_id, previous_backend: active.backend, previous_model: active.model, backend: normBackend, model, reasoning_effort: reasoning_effort || undefined };
  }

  if (active) {
    const prevRoute = resolveModelRoute(profileContent, normBackend, active.model);
    const nextRoute = resolveModelRoute(profileContent, normBackend, model);
    const providerChanged = normBackend !== AgentBackend.opencode && nextRoute !== '' && prevRoute !== '' && nextRoute !== prevRoute;
    if (providerChanged) {
      store.audit(principal, 'session.switch_model', session_id, 'fork_required', { run_id: active.id, reason: 'provider_changed', previous_provider: prevRoute, next_provider: nextRoute, backend: normBackend, model });
      return { mode: 'fork_required', reason: 'provider_changed', session_id, previous_backend: active.backend, previous_model: active.model, backend: normBackend, model, reasoning_effort: reasoning_effort || undefined };
    }
    const preModel = active.model, preEffort = active.reasoning_effort || undefined;
    const preModelSeq = typeof active.model_seq === 'number' ? active.model_seq : 0;
    let lateDuringCall = null, exitedDuringCall = false;
    const preUnsub = (sessionDefaults && typeof coordinator.subscribe === 'function')
      ? coordinator.subscribe(active.id, (ev, runView) => {
          if (ev?.kind === 'model_switched') lateDuringCall = { ev, runView };
          if (ev?.kind === 'exited') exitedDuringCall = true;
        })
      : () => {};
    const targetRunId = expected_run_id ?? active.id;
    let switched;
    try {
      switched = await coordinator.applyModelSwitch(principal, active.id, { model, reasoning_effort, expected_run_id: targetRunId, beforeRpc: checkFresh });
      preUnsub();
    } catch (err) {
      preUnsub();
      if (err?.code === 'run-target-mismatch') {
        store.audit(principal, 'session.switch_model', session_id, 'target_mismatch', {
          expected_run_id: err.expected_run_id ?? targetRunId, active_run_id: err.active_run_id ?? null, backend: normBackend, model,
        });
        throw err;
      }
      const msg = String(err?.message ?? '');
      if (msg.includes('model-switch-next-turn-only')) {
        const reason = msg.includes('non-interactive') ? 'non_interactive_run' : 'live_switch_unsupported';
        const saved = sessionDefaults
          ? recordOwnedExplicitSessionDefault(sessionDefaults, coordinator, principal, session_id, active.id, requestSeq, { backend: normBackend, model, reasoning_effort: reasoning_effort || undefined })
          : true;
        const outcome = saved ? 'next_turn' : 'superseded';
        store.audit(principal, 'session.switch_model', session_id, outcome, { run_id: active.id, reason, backend: normBackend, model, reasoning_effort: reasoning_effort || undefined });
        return { mode: outcome, reason, saved, session_id, run_id: active.id, previous_model: active.model, backend: normBackend, model, reasoning_effort: reasoning_effort || undefined };
      }
      if (msg.includes('model-switch-result-unknown')) {
        watchUnknownModelSwitch(sessionDefaults, coordinator, principal, session_id, {
          runId: active.id, backend: normBackend, fallbackModel: model,
          requestSeq, preModel, preEffort, preModelSeq, lateDuringCall, exitedDuringCall,
        });
        store.audit(principal, 'session.switch_model', session_id, 'unknown', { run_id: active.id, reason: 'confirmation_timeout', backend: normBackend, model, message: msg });
        return { mode: 'unknown', reason: 'confirmation_timeout', session_id, run_id: active.id, current_model: active.model, requested_model: model, backend: normBackend, reasoning_effort: active.reasoning_effort || undefined };
      }
      if (msg.includes('model-switch-rejected')) {
        store.audit(principal, 'session.switch_model', session_id, 'rejected', { run_id: active.id, backend: normBackend, model, message: msg });
        throw err;
      }
      if (msg.includes('model-switch-superseded')) {
        store.audit(principal, 'session.switch_model', session_id, 'superseded', { run_id: active.id, backend: normBackend, model, message: msg });
        throw err;
      }
      if (msg.includes('provider-switch-requires-restart')) {
        store.audit(principal, 'session.switch_model', session_id, 'fork_required', { run_id: active.id, reason: 'provider_changed', backend: normBackend, model });
        return { mode: 'fork_required', reason: 'provider_changed', session_id, previous_backend: active.backend, previous_model: active.model, backend: normBackend, model, reasoning_effort: reasoning_effort || undefined };
      }
      throw err;
    }
    const hasRunSnapshot = Boolean(switched?.run);
    const appliedModel = hasRunSnapshot && switched.run.model ? switched.run.model : model;
    const appliedEffort = hasRunSnapshot ? (switched.run.reasoning_effort || undefined) : (reasoning_effort || undefined);
    const unappliedEffort = switched?.unapplied_reasoning_effort ?? switched?.run?.unapplied_reasoning_effort;
    const rawModelSeq = coordinator.runs instanceof Map ? (coordinator.runs.get(active.id)?.model_seq ?? 0) : 0;
    recordOwnedExplicitSessionDefault(sessionDefaults, coordinator, principal, session_id, active.id, requestSeq, {
      backend: normBackend, model: appliedModel, reasoning_effort: appliedEffort,
      run_id: active.id, seq: Math.max(switched.seq ?? 0, rawModelSeq),
    });
    store.audit(principal, 'session.switch_model', session_id, 'switched', { run_id: active.id, backend: normBackend, model: appliedModel, reasoning_effort: appliedEffort, ...(unappliedEffort ? { unapplied_reasoning_effort: unappliedEffort } : {}) });
    return { mode: 'switched', session_id, run_id: active.id, backend: normBackend, model: appliedModel, reasoning_effort: appliedEffort, ...(unappliedEffort ? { unapplied_reasoning_effort: unappliedEffort } : {}), seq: switched.seq };
  }

  const saved = sessionDefaults
    ? recordExplicitSessionDefault(sessionDefaults, session_id, { backend: normBackend, model, reasoning_effort: reasoning_effort || undefined, requestSeq })
    : true;
  const outcome = saved ? 'configured' : 'superseded';
  store.audit(principal, 'session.switch_model', session_id, outcome, { backend: normBackend, model });
  return { mode: outcome, saved, session_id, backend: normBackend, model, reasoning_effort: reasoning_effort || undefined };
}

const jsonOutput = {
  schema: { type: 'object', additionalProperties: true },
  render(_args, value) {
    return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
  },
};

const wrapTool = ({ name, description, parameters, method, map = args => args }, invoke, assertAllowed) => ({
  name,
  description,
  parameters: { type: 'object', additionalProperties: false, ...parameters },
  output: jsonOutput,
  async execute(args, exec) {
    assertAllowed?.(exec);
    const payload = map(args ?? {});
    const value = await invoke(method, { ...payload, _via: 'orchestrator' }, exec?.signal);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : { value };
  },
});

const ORCHESTRATOR_SPECS = Object.freeze([
  {
    name: 'studio_host_list',
    description: 'List registered execution hosts with arch (linux/amd64|linux/arm64), Docker readiness, tags, and bound profile.',
    parameters: { properties: { tags: { type: 'array', items: { type: 'string' } } } },
    method: 'host.list',
  },
  {
    name: 'studio_host_bootstrap',
    description: 'Generate a short-lived one-liner curl|bash command (with central dsh address & single-use token) that installs & starts the static Go Host Daemon on a Linux host and registers it automatically.',
    parameters: {
      required: ['name'],
      properties: {
        name: { type: 'string' },
        alias: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        profile_id: { type: 'string' },
        origin: { type: 'string' },
      },
    },
    method: 'host.bootstrap_token',
  },
  {
    name: 'studio_host_select',
    description: 'Select the best ready host by tags, Docker requirement, and real-time CPU/memory headroom.',
    parameters: { properties: { tags: { type: 'array', items: { type: 'string' } }, require_docker: { type: 'boolean' } } },
    method: 'host.select',
  },
  {
    name: 'studio_workspace_list',
    description: 'List host workspaces and Docker sandboxes with live connection status.',
    parameters: { properties: { host_id: { type: 'string' }, include_failed: { type: 'boolean' } } },
    method: 'workspace.list',
  },
  {
    name: 'studio_workspace_create',
    description: 'Create and register a host workspace or isolated Docker --network none sandbox environment in Agent Studio (returns workspace_id usable by studio_agent_dispatch).',
    parameters: {
      required: ['host_id', 'root', 'name'],
      properties: {
        host_id: { type: 'string' },
        root: { type: 'string' },
        name: { type: 'string' },
        kind: { type: 'string', enum: ['host', 'sandbox'] },
        image: { type: 'string' },
      },
    },
    method: 'workspace.create',
  },
  {
    name: 'studio_workspace_remove',
    description: 'Remove an environment (host workspace or Docker sandbox) and persist a fail-closed tombstone.',
    parameters: { required: ['workspace_id'], properties: { workspace_id: { type: 'string' } } },
    method: 'workspace.remove',
  },
  {
    name: 'studio_workspace_reconcile',
    description: 'Reconcile unknown/failed environments against live Docker container labels and reconnect ready environments.',
    parameters: { properties: { host_id: { type: 'string' } } },
    method: 'workspace.reconcile',
  },
  {
    name: 'studio_egress_status',
    description: 'Inspect live container-external Egress Gateway UDS listener status and denied/proxied counters on a host.',
    parameters: { required: ['host_id'], properties: { host_id: { type: 'string' } } },
    method: 'egress.status',
  },
  {
    name: 'studio_profile_list',
    description: 'List unified single-version environment profiles (egress_rules, model_config, skills, mcp_servers, plugins, secrets refs — never secret values).',
    parameters: { properties: {} },
    method: 'profile.list',
  },
  {
    name: 'studio_profile_get',
    description: 'Get one environment profile definition (never returns plaintext secret values).',
    parameters: { required: ['profile_id'], properties: { profile_id: { type: 'string' } } },
    method: 'profile.get',
  },
  {
    name: 'studio_profile_apply',
    description: 'Create or update a single-version profile (egress_rules, model_config, skills, mcp_servers, GitHub/GitLab plugins, sandbox_spec) and immediately sync bound hosts.',
    parameters: { required: ['name', 'content'], properties: { name: { type: 'string' }, content: { type: 'object', additionalProperties: true } } },
    method: 'profile.apply',
  },
  {
    name: 'studio_host_assign_profile',
    description: 'Bind or unbind a profile on a host, triggering immediate isolated config sync and Egress Gateway hot-reload.',
    parameters: { required: ['host_id', 'profile_id'], properties: { host_id: { type: 'string' }, profile_id: { oneOf: [{ type: 'string' }, { type: 'null' }] } } },
    method: 'host.profile',
  },
  {
    name: 'studio_profile_check',
    description: 'Check whether all credential references used by a profile are configured (boolean status only, never values).',
    parameters: { required: ['profile_id'], properties: { profile_id: { type: 'string' } } },
    method: 'profile.check',
  },
  {
    name: 'studio_sandbox_inspect',
    description: 'Inspect live Docker sandbox container status on a host.',
    parameters: { required: ['host_id', 'container_id'], properties: { host_id: { type: 'string' }, container_id: { type: 'string' } } },
    method: 'sandbox.inspect',
  },
  {
    name: 'studio_agent_dispatch',
    description: 'Dispatch a managed Code Agent (dsh/claude-code/codex/agy/opencode) on a host or sandbox with monotonic seq streaming and op_id idempotency.',
    parameters: {
      required: ['op_id', 'environment_id', 'session_id', 'backend'],
      properties: {
        op_id: { type: 'string' }, environment_id: { type: 'string' }, session_id: { type: 'string' },
        backend: { type: 'string' }, model: { type: 'string' }, reasoning_effort: { type: 'string' },
        prompt: { type: 'string' }, native_session_id: { type: 'string' },
      },
    },
    method: 'agent.dispatch',
  },
  {
    name: 'studio_agent_control',
    description: 'Control a managed AgentRun: attach (replay from last_seq), send input, approve/deny a pending approval, or interrupt.',
    parameters: {
      required: ['op_id', 'run_id', 'command'],
      properties: {
        op_id: { type: 'string' }, run_id: { type: 'string' }, command: { type: 'string', enum: ['attach', 'input', 'approve', 'interrupt'] },
        last_seq: { type: 'integer', minimum: 0 }, text: { type: 'string' }, eof: { type: 'boolean' },
        approval_id: { type: 'string' }, decision: { type: 'string', enum: ['allow', 'deny'] }, reason: { type: 'string' }, force: { type: 'boolean' },
      },
    },
    method: 'agent.control',
    map(args) {
      if (args.last_seq !== undefined) {
        requireThat(typeof args.last_seq === 'number' && Number.isSafeInteger(args.last_seq) && args.last_seq >= 0, 'invalid-input', 'last_seq must be a non-negative safe integer');
      }
      return args;
    },
  },
  {
    name: 'studio_agent_list',
    description: 'List active and completed AgentRuns across hosts/sandboxes.',
    parameters: { properties: { environment_id: { type: 'string' }, session_id: { type: 'string' } } },
    method: 'agent.list',
  },
  {
    name: 'studio_session_switch_model',
    description: 'Switch model or reasoning effort within the same backend live (T3 Code style), or report fork_required for cross-backend switch.',
    parameters: {
      required: ['session_id', 'backend', 'model'],
      properties: { session_id: { type: 'string' }, backend: { type: 'string' }, model: { type: 'string' }, reasoning_effort: { type: 'string' }, expected_run_id: { type: 'string' } },
    },
    method: 'session.switch_model',
  },
]);

/** Build the array of dsh-tools compatible ToolDefinitions prefixed with `studio_`. */
export function createOrchestratorTools({ invoke, assertAllowed }) {
  return ORCHESTRATOR_SPECS.map(spec => wrapTool(spec, invoke, assertAllowed));
}

/** Register all `studio_*` Layer 2 orchestrator tools on dsh's ctx.tools (zero core fork, N4). */
export function installOrchestratorTools(ctx, { invoke, router, acts, assertAllowed } = {}) {
  if (!ctx?.tools?.register) {
    throw new StudioError('dsh-tools-unavailable', 'ctx.tools.register is not mounted');
  }
  const guard = exec => {
    assertAllowed?.(exec);
    if (acts?.current?.() !== undefined) {
      throw new StudioError('forbidden-in-workspace-session', 'studio_* orchestrator tools cannot be invoked from inside a managed workspace or sandbox session');
    }
    const agent = exec?.agent;
    const cwd = agent ? (ctx.workingDirectory?.get?.(agent.session) ?? agent.session?.header?.cwd) : undefined;
    if (typeof cwd === 'string' && router?.locate?.(cwd) !== undefined) {
      throw new StudioError('forbidden-in-workspace-session', 'studio_* orchestrator tools cannot be invoked from inside a managed workspace or sandbox session');
    }
  };
  const definitions = createOrchestratorTools({ invoke, assertAllowed: guard });
  const disposers = definitions.map(def => ctx.tools.register(def));
  return {
    names: definitions.map(def => def.name),
    dispose() {
      for (const dispose of disposers) dispose?.();
    },
  };
}
