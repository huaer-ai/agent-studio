// Layer 2 Central Orchestrator `studio_*` tools (zero collision with ds-harness-remote's `remote_*`)
// and T3 Code-style intra-backend live model switching (`switchSessionModel`).
import { AgentBackend, StudioError, requireThat } from '../store.mjs';
import { BACKEND_PROTOCOLS } from '../profiles/schema.mjs';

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

  // If the caller names a model as "provider/model" or matches a provider's declared models list, verify protocol compatibility.
  if (typeof model === 'string' && model.includes('/')) {
    const [route] = model.split('/', 1);
    const prov = providers[route];
    if (prov) {
      requireThat(
        allowedProtocols.includes(prov.api),
        'incompatible-backend-protocol',
        `backend ${norm} cannot use provider ${route} (${prov.api})`,
      );
    }
  }
  for (const [route, prov] of Object.entries(providers)) {
    const listed = Array.isArray(prov.models)
      ? prov.models.map(item => (typeof item === 'string' ? item : item?.id)).filter(Boolean)
      : [];
    if (listed.includes(model)) {
      requireThat(
        allowedProtocols.includes(prov.api),
        'incompatible-backend-protocol',
        `model ${model} belongs to provider ${route} (${prov.api}), incompatible with ${norm}`,
      );
    }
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

const pendingDefaultWatchers = new WeakMap();
function setPendingDefaultWatcher(sessionDefaults, sessionId, unsub) {
  let map = pendingDefaultWatchers.get(sessionDefaults);
  if (!map) { map = new Map(); pendingDefaultWatchers.set(sessionDefaults, map); }
  const prev = map.get(sessionId);
  if (prev) prev();
  if (unsub) map.set(sessionId, unsub); else map.delete(sessionId);
}

/**
 * Single-session model/reasoning switch (kernel action.switchSessionModel, T3 Code experience):
 * - Same backend & same provider route -> hot-switch model/reasoning_effort on Go Host Daemon live.
 * - Different backend OR different provider route (for CLIs whose endpoint is env-pinned at launch)
 *   -> refuse mutating state in place and return `{ mode: 'fork_required', ... }`.
 */
export async function switchSessionModel(principal, { session_id, backend, model, reasoning_effort }, {
  coordinator,
  store,
  profileForSession = () => undefined,
  sessionDefaults,
}) {
  requireThat(typeof session_id === 'string' && session_id.length > 0, 'invalid-input', 'session_id is required');
  requireThat(typeof model === 'string' && model.trim().length > 0, 'invalid-input', 'model is required');
  const normBackend = normalizeBackend(backend);
  requireThat(VALID_BACKENDS.has(normBackend), 'invalid-backend', `unsupported backend: ${String(backend)}`);

  const profileContent = await profileForSession(principal, session_id);
  validateBackendModel(profileContent, normBackend, model);

  const active = coordinator.activeForSession(principal, session_id);
  if (active && active.backend !== normBackend) {
    store.audit(principal, 'session.switch_model', session_id, 'fork_required', {
      previous_backend: active.backend,
      next_backend: normBackend,
      model,
    });
    return {
      mode: 'fork_required',
      session_id,
      previous_backend: active.backend,
      previous_model: active.model,
      backend: normBackend,
      model,
      reasoning_effort: reasoning_effort || undefined,
    };
  }

  if (active) {
    const prevRoute = resolveModelRoute(profileContent, normBackend, active.model);
    const nextRoute = resolveModelRoute(profileContent, normBackend, model);
    const providerChanged = normBackend !== AgentBackend.opencode && nextRoute !== '' && prevRoute !== '' && nextRoute !== prevRoute;
    if (providerChanged) {
      store.audit(principal, 'session.switch_model', session_id, 'fork_required', {
        run_id: active.id,
        reason: 'provider_changed',
        previous_provider: prevRoute,
        next_provider: nextRoute,
        backend: normBackend,
        model,
      });
      return {
        mode: 'fork_required',
        reason: 'provider_changed',
        session_id,
        previous_backend: active.backend,
        previous_model: active.model,
        backend: normBackend,
        model,
        reasoning_effort: reasoning_effort || undefined,
      };
    }
    const expectedEpoch = sessionDefaults?.get(session_id)?.epoch ?? 0;
    let lateDuringCall = null;
    let exitedDuringCall = false;
    const preUnsub = (sessionDefaults && typeof coordinator.subscribe === 'function')
      ? coordinator.subscribe(active.id, (ev, runView) => {
          if (ev?.kind === 'model_switched') lateDuringCall = { ev, runView };
          if (ev?.kind === 'exited') exitedDuringCall = true;
        })
      : () => {};
    let switched;
    try {
      switched = await coordinator.applyModelSwitch(principal, active.id, { model, reasoning_effort });
      preUnsub();
    } catch (err) {
      preUnsub();
      const msg = String(err?.message ?? '');
      if (msg.includes('model-switch-next-turn-only')) {
        const reason = msg.includes('non-interactive') ? 'non_interactive_run' : 'live_switch_unsupported';
        const nextEpoch = (sessionDefaults?.get(session_id)?.epoch ?? 0) + 1;
        if (sessionDefaults) setPendingDefaultWatcher(sessionDefaults, session_id, null);
        sessionDefaults?.set(session_id, { backend: normBackend, model, reasoning_effort: reasoning_effort || undefined, epoch: nextEpoch });
        store.audit(principal, 'session.switch_model', session_id, 'next_turn', { run_id: active.id, reason, backend: normBackend, model, reasoning_effort: reasoning_effort || undefined });
        return { mode: 'next_turn', reason, session_id, run_id: active.id, previous_model: active.model, backend: normBackend, model, reasoning_effort: reasoning_effort || undefined };
      }
      if (msg.includes('model-switch-result-unknown')) {
        // Finding 4: leave defaults untouched on timeout, but reconcile when an authoritative late model_switched arrives for this exact run & epoch.
        if (sessionDefaults && typeof coordinator.subscribe === 'function') {
          const watchedRunId = active.id;
          const applyLate = (ev, runView) => {
            if (ev?.kind === 'exited') { setPendingDefaultWatcher(sessionDefaults, session_id, null); return; }
            if (ev?.kind !== 'model_switched') return;
            const cur = sessionDefaults.get(session_id);
            const runs = typeof coordinator.list === 'function' ? coordinator.list(principal, { session_id }) : [];
            const activeNow = typeof coordinator.activeForSession === 'function' ? coordinator.activeForSession(principal, session_id) : undefined;
            if ((cur?.epoch ?? 0) !== expectedEpoch || (runs.length > 0 && runs.at(-1).run_id !== watchedRunId) || (activeNow && activeNow.id !== watchedRunId)) {
              setPendingDefaultWatcher(sessionDefaults, session_id, null); return;
            }
            const evSeq = typeof ev.seq === 'number' ? ev.seq : 0;
            if (cur?.seq && evSeq > 0 && evSeq < cur.seq) return;
            sessionDefaults.set(session_id, {
              backend: normBackend,
              model: runView?.model || ev.data?.model || model,
              reasoning_effort: (runView ? runView.reasoning_effort : ev.data?.reasoning_effort) || undefined,
              epoch: expectedEpoch,
              seq: Math.max(evSeq, runView?.last_seq ?? 0),
            });
          };
          if (!exitedDuringCall) setPendingDefaultWatcher(sessionDefaults, session_id, coordinator.subscribe(watchedRunId, applyLate));
          if (lateDuringCall) applyLate(lateDuringCall.ev, lateDuringCall.runView);
        }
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
    const nextEpoch = (sessionDefaults?.get(session_id)?.epoch ?? 0) + 1;
    if (sessionDefaults) setPendingDefaultWatcher(sessionDefaults, session_id, null);
    // Finding 3: when an authoritative run snapshot exists, preserve empty/default effort (never refill stale/unapplied caller effort).
    sessionDefaults?.set(session_id, { backend: normBackend, model: appliedModel, reasoning_effort: appliedEffort, epoch: nextEpoch, seq: switched.seq ?? 0 });
    store.audit(principal, 'session.switch_model', session_id, 'switched', { run_id: active.id, backend: normBackend, model: appliedModel, reasoning_effort: appliedEffort, ...(unappliedEffort ? { unapplied_reasoning_effort: unappliedEffort } : {}) });
    return { mode: 'switched', session_id, run_id: active.id, backend: normBackend, model: appliedModel, reasoning_effort: appliedEffort, ...(unappliedEffort ? { unapplied_reasoning_effort: unappliedEffort } : {}), seq: switched.seq };
  }

  const nextEpoch = (sessionDefaults?.get(session_id)?.epoch ?? 0) + 1;
  if (sessionDefaults) setPendingDefaultWatcher(sessionDefaults, session_id, null);
  sessionDefaults?.set(session_id, { backend: normBackend, model, reasoning_effort: reasoning_effort || undefined, epoch: nextEpoch });
  store.audit(principal, 'session.switch_model', session_id, 'configured', { backend: normBackend, model });
  return {
    mode: 'configured',
    session_id,
    backend: normBackend,
    model,
    reasoning_effort: reasoning_effort || undefined,
  };
}

const jsonOutput = {
  schema: { type: 'object', additionalProperties: true },
  render(_args, value) {
    return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
  },
};

const wrapTool = ({ name, description, parameters, method, map = args => args }, invoke) => ({
  name,
  description,
  parameters: { type: 'object', additionalProperties: false, ...parameters },
  output: jsonOutput,
  async execute(args, exec) {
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
    name: 'studio_sandbox_create',
    description: 'Create a hardened Docker --network none sandbox with container-external Egress Gateway UDS mount on a ready host.',
    parameters: {
      required: ['host_id', 'env_id', 'workspace_root', 'image'],
      properties: {
        host_id: { type: 'string' }, env_id: { type: 'string' }, workspace_root: { type: 'string' },
        image: { type: 'string' }, cpus: { type: 'number' }, memory_mb: { type: 'integer' }, pids_limit: { type: 'integer' },
      },
    },
    method: 'sandbox.create',
  },
  {
    name: 'studio_sandbox_inspect',
    description: 'Inspect live Docker sandbox container status on a host.',
    parameters: { required: ['host_id', 'container_id'], properties: { host_id: { type: 'string' }, container_id: { type: 'string' } } },
    method: 'sandbox.inspect',
  },
  {
    name: 'studio_sandbox_remove',
    description: 'Stop and remove a Docker sandbox container on a host.',
    parameters: { required: ['host_id', 'container_id'], properties: { host_id: { type: 'string' }, container_id: { type: 'string' }, force: { type: 'boolean' } } },
    method: 'sandbox.remove',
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
        last_seq: { type: 'integer' }, text: { type: 'string' }, eof: { type: 'boolean' },
        approval_id: { type: 'string' }, decision: { type: 'string', enum: ['allow', 'deny'] }, reason: { type: 'string' }, force: { type: 'boolean' },
      },
    },
    method: 'agent.control',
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
      properties: { session_id: { type: 'string' }, backend: { type: 'string' }, model: { type: 'string' }, reasoning_effort: { type: 'string' } },
    },
    method: 'session.switch_model',
  },
]);

/** Build the array of dsh-tools compatible ToolDefinitions prefixed with `studio_`. */
export function createOrchestratorTools({ invoke }) {
  return ORCHESTRATOR_SPECS.map(spec => wrapTool(spec, invoke));
}

/** Register all `studio_*` Layer 2 orchestrator tools on dsh's ctx.tools (zero core fork, N4). */
export function installOrchestratorTools(ctx, { invoke }) {
  if (!ctx?.tools?.register) {
    throw new StudioError('dsh-tools-unavailable', 'ctx.tools.register is not mounted');
  }
  const definitions = createOrchestratorTools({ invoke });
  const disposers = definitions.map(def => ctx.tools.register(def));
  return {
    names: definitions.map(def => def.name),
    dispose() {
      for (const dispose of disposers) dispose?.();
    },
  };
}
