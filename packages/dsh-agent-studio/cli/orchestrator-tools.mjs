// Layer 2 Central Orchestrator `studio_*` tools (zero collision with ds-harness-remote's `remote_*`)
// and T3 Code-style intra-backend live model switching (`switchSessionModel`).
import { AgentBackend, StudioError, requireThat } from '../store.mjs';
import { HARNESS_BACKEND_RE } from '../profiles/harness-presets.mjs';
import { auditRpcFailure } from './audit-hygiene.mjs';
import { isPlainObject, isUnderAnchorsRoot } from './rpc-validators.mjs';
import { PHASE_B_TOOL_SPECS } from './phase-b-tools.mjs';
import { studioPresenters } from './tool-presentation.mjs';
import {
  VALID_BACKENDS, assertExpectedRun, checkRouteCredential, latestHistoricalSessionRun,
  normalizeBackend, resolveModelRoute, validateBackendModel,
} from './model-switch-helpers.mjs';
import { allocateSwitchRequestSeq, isSwitchRequestSuperseded, reconcileSessionDefault, recordExplicitSessionDefault, recordOwnedExplicitSessionDefault, watchUnknownModelSwitch } from './session-defaults.mjs';

export { validateBackendModel };

/**
 * Single-session model/reasoning switch (kernel action.switchSessionModel, T3 Code experience):
 * - Same backend & same provider route -> hot-switch model/reasoning_effort on Go Host Daemon live.
 * - Different backend (active OR between turns on a session with prior runs, #59) OR different provider route
 *   (for CLIs whose endpoint is env-pinned at launch) -> refuse mutating state in place and return `{ mode: 'fork_required', ... }`.
 */
export async function switchSessionModel(principal, { session_id, backend, model: rawModel, reasoning_effort: rawEffort, expected_run_id }, {
  coordinator,
  store,
  profileForSession = () => undefined,
  checkCredentialConfigured,
  sessionDefaults,
}) {
  requireThat(typeof session_id === 'string' && session_id.length > 0, 'invalid-input', 'session_id is required');
  requireThat(typeof rawModel === 'string' && rawModel.trim().length > 0, 'invalid-input', 'model is required');
  requireThat(expected_run_id === undefined || (typeof expected_run_id === 'string' && expected_run_id.trim().length > 0), 'invalid-input', 'expected_run_id must be a non-empty string');
  const model = rawModel.trim();
  const reasoning_effort = typeof rawEffort === 'string' ? (rawEffort.trim() || undefined) : undefined;
  const normBackend = normalizeBackend(backend);
  requireThat(VALID_BACKENDS.has(normBackend) || HARNESS_BACKEND_RE.test(normBackend), 'invalid-backend', `unsupported backend: ${String(backend)}`);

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
  await checkRouteCredential(profileContent, normBackend, model, checkCredentialConfigured);
  if (isSwitchRequestSuperseded(trackerOwner, session_id, requestSeq)) {
    const err = new StudioError('model-switch-superseded', `model-switch-superseded: switch request ${requestSeq} for session ${session_id} superseded by newer request`);
    store.audit(principal, 'session.switch_model', session_id, 'superseded', { ...(active ? { run_id: active.id } : {}), backend: normBackend, model, message: err.message });
    throw err;
  }
  reconcileSessionDefault(sessionDefaults, coordinator, principal, session_id);
  if (active && active.backend !== normBackend) {
    store.audit(principal, 'session.switch_model', session_id, 'fork_required', { previous_backend: active.backend, next_backend: normBackend, model });
    return { mode: 'fork_required', reason: 'backend_changed', session_id, previous_backend: active.backend, previous_model: active.model, backend: normBackend, model, reasoning_effort: reasoning_effort || undefined };
  }
  if (!active) {
    const prior = latestHistoricalSessionRun(coordinator, principal, session_id);
    const priorBackend = prior ? normalizeBackend(prior.backend) : null;
    if (priorBackend && priorBackend !== normBackend) {
      store.audit(principal, 'session.switch_model', session_id, 'fork_required', { previous_backend: priorBackend, next_backend: normBackend, model });
      return { mode: 'fork_required', reason: 'backend_changed', session_id, previous_backend: priorBackend, previous_model: prior.model, backend: normBackend, model, reasoning_effort: reasoning_effort || undefined };
    }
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
  ...studioPresenters(name),
  async execute(args, exec) {
    const raw = args === undefined ? {} : args;
    requireThat(isPlainObject(raw), 'invalid-input', `${name} arguments must be a plain object`);
    const payload = map(raw, exec);
    const allowedProps = parameters?.properties ?? {};
    for (const key of Object.keys(raw)) {
      requireThat(Object.hasOwn(allowedProps, key), 'invalid-input', `${name} does not accept argument "${key}"`);
    }
    const release = assertAllowed?.(exec, { name, method, args: raw });
    try {
      const value = await invoke(method, { ...payload, _via: 'orchestrator' }, exec?.signal);
      return value && typeof value === 'object' && !Array.isArray(value) ? value : { value };
    } finally {
      if (typeof release === 'function') release();
    }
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
    description: 'Generate a short-lived command with a single-use token to install and register the Linux Host Daemon. Use an HTTPS origin reachable from that host; only the owner can opt in to plaintext HTTP via the panel or CLI. Pass replace_host: true explicitly to replace an existing non-removed host with the same name.',
    map(args) {
      // I5: the runtime may call execute() directly without validating the tool schema.
      requireThat(!Object.hasOwn(args, 'allow_insecure'), 'invalid-input', 'Use HTTPS. Plaintext HTTP requires the owner to opt in via the panel or CLI, not a tool argument.');
      return args;
    },
    parameters: {
      required: ['name'],
      properties: {
        name: { type: 'string' },
        alias: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        profile_id: { type: 'string' },
        origin: { type: 'string' },
        replace_host: { type: 'boolean', description: 'Set to true only when intentionally replacing an existing host with the same name.' },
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
    description: 'Create and register a host workspace or isolated Docker --network none sandbox environment (optionally derived as an isolated Git worktree copy; returns workspace_id usable by studio_agent_dispatch).',
    parameters: {
      required: ['host_id', 'root', 'name'],
      properties: {
        host_id: { type: 'string' },
        root: { type: 'string' },
        name: { type: 'string' },
        kind: { type: 'string', enum: ['host', 'sandbox'] },
        image: { type: 'string' },
        worktree: { oneOf: [{ type: 'boolean' }, { type: 'object', additionalProperties: false, properties: { branch: { type: 'string' }, base_ref: { type: 'string' }, mode: { type: 'string', enum: ['sandbox-clone', 'host-worktree'] } } }] },
      },
    },
    method: 'workspace.create',
  },
  {
    name: 'studio_workspace_worktree_status',
    description: 'Inspect dirty/ahead/behind/commits status of a managed worktree workspace.',
    parameters: { required: ['workspace_id'], properties: { workspace_id: { type: 'string' } } },
    method: 'workspace.worktree.status',
  },
  {
    name: 'studio_workspace_worktree_settle',
    description: 'Push a managed worktree task branch (via container-external Egress Gateway in sandbox mode), push and remove, or explicitly discard and remove.',
    parameters: {
      required: ['workspace_id'],
      properties: {
        workspace_id: { type: 'string' },
        action: { type: 'string', enum: ['push', 'push_and_remove', 'discard_and_remove'] },
        remote: { type: 'string' },
        force_remove: { type: 'boolean' },
      },
    },
    method: 'workspace.worktree.settle',
  },
  {
    name: 'studio_workspace_remove',
    description: 'Remove an environment (host workspace or Docker sandbox, plus any managed worktree copy) and persist a fail-closed tombstone. Pass force: true to discard dirty/unpushed worktree changes.',
    parameters: { required: ['workspace_id'], properties: { workspace_id: { type: 'string' }, force: { type: 'boolean' } } },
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
    name: 'studio_session_list',
    description: 'List dsh sessions across hosts and workspaces (title, workspace, host, latest backend/model, run state, pending approval, pinned). Use it first to survey what is going on before inspecting or steering anything. query matches title, workspace, host, branch and labels.',
    parameters: { properties: { query: { type: 'string' }, host_id: { type: 'string' }, workspace_id: { type: 'string' }, pinned_only: { type: 'boolean' }, limit: { type: 'integer', minimum: 1, maximum: 60 } } },
    method: 'session.search',
  },
  {
    name: 'studio_session_inspect',
    description: 'Read one session without opening it: its title and its most recent Studio runs (what each was asked, state, error, usage, diff summary and the tail of what the agent said). Read-only; pair with studio_session_list.',
    parameters: { required: ['session_id'], properties: { session_id: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 10 } } },
    method: 'session.inspect',
  },
  {
    name: 'studio_agent_dispatch',
    description: 'Dispatch a managed remote/sandbox Code Agent (claude-code/codex/agy/opencode or M8 declarative harness:<id> such as harness:grok-build, harness:muse-code, harness:cursor-cli, harness:kimi-cli, harness:pi-cli; never "dsh") on a host or sandbox with monotonic seq streaming, op_id idempotency, and optional D6-A/B parent-child lineage.',
    parameters: {
      required: ['op_id', 'environment_id', 'session_id', 'backend'],
      properties: {
        op_id: { type: 'string' }, environment_id: { type: 'string' }, session_id: { type: 'string' },
        backend: { type: 'string' }, model: { type: 'string' }, reasoning_effort: { type: 'string' },
        prompt: { type: 'string' }, native_session_id: { type: 'string' },
        parent_session_id: { type: 'string' }, parent_run_id: { type: 'string' }, label: { type: 'string' },
      },
    },
    method: 'agent.dispatch',
  },
  {
    name: 'studio_agent_wait',
    description: 'Event-driven level-triggered wait across one or more managed AgentRuns; returns immediately on any subscribed event (`approval_request` | `exited`) beyond `since[run_id]`, or returns a `still_running` snapshot with `observed_seq` on timeout without spinning.',
    parameters: {
      required: ['run_ids'],
      properties: {
        run_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 64 },
        events: { type: 'array', items: { type: 'string', enum: ['approval_request', 'exited'] } },
        since: { type: 'object', additionalProperties: { type: 'integer', minimum: 0 } },
        timeout_ms: { type: 'number', minimum: 50 },
      },
    },
    method: 'agent.wait',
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
    description: 'List active and completed AgentRuns across hosts/sandboxes (optionally filtered by environment_id, session_id, or parent_session_id).',
    parameters: { properties: { environment_id: { type: 'string' }, session_id: { type: 'string' }, parent_session_id: { type: 'string' } } },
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
  ...PHASE_B_TOOL_SPECS,
]);

/** Exact names of all Layer 2 `studio_*` orchestrator tools (used for Super Agent allowlist). */
export const ORCHESTRATOR_TOOL_NAMES = Object.freeze(ORCHESTRATOR_SPECS.map(spec => spec.name));

/** Build the array of dsh-tools compatible ToolDefinitions prefixed with `studio_`. */
export function createOrchestratorTools({ invoke, assertAllowed }) {
  return ORCHESTRATOR_SPECS.map(spec => wrapTool(spec, invoke, assertAllowed));
}

/** Register all `studio_*` Layer 2 orchestrator tools on dsh's ctx.tools (zero core fork, N4). */
export function installOrchestratorTools(ctx, { invoke, router, acts, anchorsRoot, assertAllowed, store, principal, onDenied } = {}) {
  if (!ctx?.tools?.register) {
    throw new StudioError('dsh-tools-unavailable', 'ctx.tools.register is not mounted');
  }
  const denyWorkspaceSession = meta => {
    const code = 'forbidden-in-workspace-session';
    if (typeof onDenied === 'function') {
      onDenied({ method: meta?.method ?? meta?.name, tool: meta?.name, code });
    } else if (store) {
      auditRpcFailure(store, { method: meta?.method ?? meta?.name ?? 'orchestrator.tool', principal: principal ?? store.principal, code });
    }
    throw new StudioError(code, 'studio_* orchestrator tools cannot be invoked from inside a managed workspace or sandbox session');
  };
  const guard = (exec, meta) => {
    if (acts?.current?.() !== undefined) denyWorkspaceSession(meta);
    const agent = exec?.agent;
    const liveCwd = agent ? ctx.workingDirectory?.get?.(agent.session) : undefined;
    const headerCwd = agent?.session?.header?.cwd;
    for (const candidate of [liveCwd, headerCwd]) {
      if (typeof candidate !== 'string') continue;
      if (router?.locate?.(candidate) !== undefined || isUnderAnchorsRoot(anchorsRoot, candidate)) {
        denyWorkspaceSession(meta);
      }
    }
    return assertAllowed?.(exec, meta);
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
