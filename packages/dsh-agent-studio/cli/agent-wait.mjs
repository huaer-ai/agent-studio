// Event-driven level-triggered anti-spin `studio_agent_wait` engine for Layer 2 orchestrator (M3 §3.1).
import { StudioError, fields, requireThat, text } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { resolveReconciledHostIds } from './run-journal-buffer.mjs';
import { isPlainObject, validateDispatchArgs } from './rpc-validators.mjs';
import { reconcileSessionDefault } from './session-defaults.mjs';
import { resolveDispatchHarness } from './v07-rpc.mjs';
import { saveRunPromptDigest } from './collab-rpc.mjs';
import { resolveDefaultBackendModel } from './model-switch-helpers.mjs';
import { mergeDshModelsIntoProfile } from './dsh-model-sync-helpers.mjs';
import { checkBudgetCircuitBreaker } from './usage-analytics.mjs';
import { attachTaskArtifact, validateTaskArtifactLink } from './assistant-tasks-rpc.mjs';

export const ALLOWED_WAIT_EVENTS = Object.freeze(['approval_request', 'exited']);
const ALLOWED_EVENT_SET = new Set(ALLOWED_WAIT_EVENTS);
const TERMINAL_STATES = new Set([RunState.completed, RunState.interrupted, RunState.failed]);
const MAX_WAIT_RUNS = 64;
const MIN_WAIT_TIMEOUT_MS = 50;
// Conservative fallback when dsh does not expose a tool timeout constant (keeps 10s margin under a 60s tool cap).
const DEFAULT_CONSERVATIVE_MAX_TIMEOUT_MS = 50_000;
const DEFAULT_WAIT_TIMEOUT_MS = 25_000;
const DSH_TIMEOUT_SAFETY_MARGIN_MS = 10_000;

function readOptionalCtxValue(getter) {
  try {
    return getter();
  } catch (err) {
    // Cordis Context proxies throw synchronously when probing un-injected optional service names (e.g. ctx.agent).
    return err instanceof Error ? undefined : undefined;
  }
}

function readOptionalCtxService(ctx, name) {
  if (!ctx) return undefined;
  return readOptionalCtxValue(() => (typeof ctx.get === 'function' ? ctx.get(name) : undefined) ?? ctx[name]);
}

/**
 * Derive dynamic server-side timeout bounds from dsh runtime configuration when exposed,
 * reserving a safety margin so `studio_agent_wait` returns a structured snapshot before dsh times out the tool call.
 */
export function resolveWaitTimeoutLimits(ctx) {
  const tools = readOptionalCtxService(ctx, 'tools');
  const agent = readOptionalCtxService(ctx, 'agent');
  const candidates = [
    ['ctx.config.toolTimeoutMs', readOptionalCtxValue(() => ctx?.config?.toolTimeoutMs)],
    ['ctx.tools.defaultTimeoutMs', readOptionalCtxValue(() => tools?.defaultTimeoutMs)],
    ['ctx.tools.timeoutMs', readOptionalCtxValue(() => tools?.timeoutMs)],
    ['ctx.agent.toolTimeoutMs', readOptionalCtxValue(() => agent?.toolTimeoutMs)],
  ];
  for (const [source, raw] of candidates) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      const maxTimeoutMs = Math.max(1000, Math.floor(raw - DSH_TIMEOUT_SAFETY_MARGIN_MS));
      return {
        maxTimeoutMs,
        defaultTimeoutMs: Math.min(DEFAULT_WAIT_TIMEOUT_MS, maxTimeoutMs),
        source,
      };
    }
  }
  return {
    maxTimeoutMs: DEFAULT_CONSERVATIVE_MAX_TIMEOUT_MS,
    defaultTimeoutMs: Math.min(DEFAULT_WAIT_TIMEOUT_MS, DEFAULT_CONSERVATIVE_MAX_TIMEOUT_MS),
    source: 'default_conservative_50s',
  };
}

function parseRunIds(raw) {
  requireThat(Array.isArray(raw) && raw.length >= 1 && raw.length <= MAX_WAIT_RUNS, 'invalid-input', `run_ids must be an array of 1 to ${MAX_WAIT_RUNS} run IDs`);
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    requireThat(typeof item === 'string' && item.trim().length > 0 && item.length <= 200, 'invalid-input', 'each run_id must be a non-empty string');
    const id = item.trim();
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function parseEvents(raw) {
  if (raw === undefined) return [...ALLOWED_WAIT_EVENTS];
  requireThat(Array.isArray(raw) && raw.length >= 1 && raw.length <= ALLOWED_WAIT_EVENTS.length, 'invalid-input', 'events must be a non-empty subset of ["approval_request", "exited"]');
  const out = [];
  const seen = new Set();
  for (const ev of raw) {
    requireThat(typeof ev === 'string' && ALLOWED_EVENT_SET.has(ev), 'invalid-input', `unsupported wait event: ${String(ev)}`);
    if (!seen.has(ev)) {
      seen.add(ev);
      out.push(ev);
    }
  }
  return out;
}

function parseSince(raw) {
  if (raw === undefined) return {};
  requireThat(isPlainObject(raw), 'invalid-input', 'since must be a plain object mapping run_id to non-negative integer seq');
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    requireThat(typeof v === 'number' && Number.isSafeInteger(v) && v >= 0, 'invalid-input', `since.${k} must be a non-negative safe integer`);
    out[k] = v;
  }
  return out;
}

function inspectRun(principal, runId, { coordinator, runLineage, localSeqs, includeJournal = false }) {
  const base = coordinator.get(principal, runId);
  const view = runLineage ? runLineage.decorateRun(base, { includeJournal }) : base;
  const tracked = runLineage ? runLineage.seqStateOf(runId) : { approval_seq: 0, exit_seq: 0, last_seq: 0 };
  const local = localSeqs.get(runId) ?? { approval_seq: 0, exit_seq: 0, last_seq: 0 };
  const internalRun = coordinator.runs instanceof Map ? coordinator.runs.get(runId) : null;

  const lastSeq = Math.max(
    typeof view.last_seq === 'number' ? view.last_seq : 0,
    tracked.last_seq,
    local.last_seq,
  );
  const terminal = TERMINAL_STATES.has(view.state);
  const hasPendingApproval = view.state === RunState.running && Boolean(view.pending_approval_id);

  const rawApprovalSeq = Math.max(
    typeof view.approval_seq === 'number' ? view.approval_seq : 0,
    tracked.approval_seq,
    local.approval_seq,
    // Internal AgentRun.approval_seq is updated on both approval_request and exited; only use as approval_seq while still pending.
    hasPendingApproval && typeof internalRun?.approval_seq === 'number' ? internalRun.approval_seq : 0,
  );
  const rawExitSeq = Math.max(
    typeof view.exit_seq === 'number' ? view.exit_seq : 0,
    tracked.exit_seq,
    local.exit_seq,
  );

  // If a run transitioned synthetically without a daemon exited/approval seq (e.g. #markRunNotFound or interrupt),
  // assign lastSeq + 1 so `since=lastSeq` triggers once and returned `observed_seq=lastSeq+1` prevents spin.
  const effectiveApprovalSeq = hasPendingApproval ? (rawApprovalSeq > 0 ? rawApprovalSeq : lastSeq + 1) : rawApprovalSeq;
  const effectiveExitSeq = terminal ? (rawExitSeq > 0 ? rawExitSeq : lastSeq + 1) : rawExitSeq;
  const observedSeq = Math.max(lastSeq, effectiveApprovalSeq, effectiveExitSeq);

  return { view, terminal, hasPendingApproval, effectiveApprovalSeq, effectiveExitSeq, observedSeq };
}

/**
 * Wait on one or more owned AgentRuns until any subscribed target event (`approval_request` | `exited`)
 * is newly present beyond `since[run_id]` (or present on first wait when `since[run_id]` is omitted).
 */
export async function waitForAgentRuns(principal, input, { coordinator, runLineage, ctx, signal } = {}) {
  requireThat(coordinator && typeof coordinator.get === 'function' && typeof coordinator.subscribe === 'function', 'coordinator-unavailable');
  const runIds = parseRunIds(input?.run_ids);
  const events = parseEvents(input?.events);
  const eventSet = new Set(events);
  const since = parseSince(input?.since);
  const limits = resolveWaitTimeoutLimits(ctx);

  let timeoutMs = limits.defaultTimeoutMs;
  if (input?.timeout_ms !== undefined) {
    requireThat(typeof input.timeout_ms === 'number' && Number.isFinite(input.timeout_ms) && input.timeout_ms > 0, 'invalid-input', 'timeout_ms must be a positive number');
    timeoutMs = Math.min(Math.max(Math.floor(input.timeout_ms), MIN_WAIT_TIMEOUT_MS), limits.maxTimeoutMs);
  }

  if (signal?.aborted) {
    throw signal.reason ?? new StudioError('aborted', 'studio_agent_wait aborted');
  }

  // Validate principal ownership & existence for every target run upfront.
  for (const runId of runIds) {
    coordinator.get(principal, runId);
    runLineage?.trackRun?.(runId, principal);
  }

  const startedAt = Date.now();
  const localSeqs = new Map();

  const evaluateAll = (includeJournal = false) => {
    const triggered = [];
    const runs = [];
    const observed_seq = {};
    for (const runId of runIds) {
      const info = inspectRun(principal, runId, { coordinator, runLineage, localSeqs, includeJournal });
      runs.push(info.view);
      observed_seq[runId] = info.observedSeq;
      const hasSince = Object.hasOwn(since, runId);
      const sinceVal = hasSince ? since[runId] : -1;

      if (eventSet.has('exited') && info.terminal) {
        if (!hasSince || info.effectiveExitSeq > sinceVal) {
          triggered.push({
            run_id: runId,
            event: 'exited',
            seq: info.effectiveExitSeq,
            state: info.view.state,
            exit_code: info.view.exit_code ?? null,
            error: info.view.error ?? null,
            run: info.view,
          });
        }
      }
      if (eventSet.has('approval_request') && info.hasPendingApproval) {
        if (!hasSince || info.effectiveApprovalSeq > sinceVal) {
          triggered.push({
            run_id: runId,
            event: 'approval_request',
            seq: info.effectiveApprovalSeq,
            approval_id: info.view.pending_approval_id,
            state: info.view.state,
            run: info.view,
          });
        }
      }
    }
    return { triggered, runs, observed_seq };
  };

  const buildResult = (status, snap, timedOut) => {
    // Enrich with full journal/usage once at settlement (avoids O(E^2 * R) SQLite scans on delta chunks).
    const enriched = runLineage ? evaluateAll(true) : snap;
    return {
      status,
      timed_out: timedOut,
      elapsed_ms: Math.max(0, Date.now() - startedAt),
      events,
      triggered: enriched.triggered.length > 0 ? enriched.triggered : snap.triggered,
      observed_seq: enriched.observed_seq,
      runs: enriched.runs,
      timeout_limit_ms: limits.maxTimeoutMs,
      timeout_limit_source: limits.source,
    };
  };

  // Immediate level check before subscribing (zero dispatch-to-wait race, zero spin when `since` already covers current state).
  const initial = evaluateAll();
  if (initial.triggered.length > 0) {
    return buildResult('triggered', initial, false);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const unsubs = [];

    const cleanup = () => {
      if (timer !== null) { clearTimeout(timer); timer = null; }
      if (signal) signal.removeEventListener('abort', onAbort);
      for (const fn of unsubs.splice(0)) {
        try { fn(); } catch { /* ignore */ }
      }
    };
    const finishResolve = value => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const finishReject = err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      finishReject(signal?.reason ?? new StudioError('aborted', 'studio_agent_wait aborted'));
    };

    const onRunEvent = runId => ev => {
      if (settled) return;
      const cur = localSeqs.get(runId) ?? { approval_seq: 0, exit_seq: 0, last_seq: 0 };
      const seq = typeof ev?.seq === 'number' && Number.isSafeInteger(ev.seq) && ev.seq > 0 ? ev.seq : 0;
      const isSynthetic = ev?.data?.synthetic === true;
      if (seq > cur.last_seq) cur.last_seq = seq;
      if (ev?.kind === 'approval_request') {
        const nextSeq = seq > 0 ? seq : cur.last_seq + 1;
        if (nextSeq > cur.approval_seq) cur.approval_seq = nextSeq;
      } else if (ev?.kind === 'exited' && !isSynthetic) {
        const nextSeq = seq > 0 ? seq : cur.last_seq + 1;
        if (nextSeq > cur.exit_seq) cur.exit_seq = nextSeq;
      }
      localSeqs.set(runId, cur);
      if (!eventSet.has(ev?.kind)) return;

      try {
        const snap = evaluateAll(false);
        if (snap.triggered.length > 0) finishResolve(buildResult('triggered', snap, false));
      } catch (err) {
        finishReject(err);
      }
    };

    for (const runId of runIds) {
      const unsub = coordinator.subscribe(runId, onRunEvent(runId));
      if (typeof unsub === 'function') unsubs.push(unsub);
    }

    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }

    // Re-evaluate synchronously after subscribing to close any race between initial check and subscribe.
    try {
      const afterSub = evaluateAll();
      if (afterSub.triggered.length > 0) {
        return finishResolve(buildResult('triggered', afterSub, false));
      }
    } catch (err) {
      return finishReject(err);
    }

    timer = setTimeout(() => {
      try {
        const snap = evaluateAll();
        finishResolve(buildResult(snap.triggered.length > 0 ? 'triggered' : 'still_running', snap, snap.triggered.length === 0));
      } catch (err) {
        finishReject(err);
      }
    }, timeoutMs);
    timer.unref?.();
  });
}

const DISPATCH_FIELDS = ['op_id', 'environment_id', 'session_id', 'backend', 'model', 'reasoning_effort', 'prompt', 'argv', 'native_session_id', 'env', 'parent_session_id', 'parent_run_id', 'label', 'bypass_budget', 'task_id'];
const CONTROL_FIELDS = ['op_id', 'run_id', 'command', 'last_seq', 'text', 'eof', 'approval_id', 'decision', 'reason', 'force'];

/** Unified agent.* RPC dispatcher supporting D6-A/B parent-child lineage, M8 declarative harnesses, and M3 studio_agent_wait. */
export async function dispatchAgentRpc(method, input, signal, principal, { coordinator, runLineage, sessionDefaults, ctx, hosts, workspaces, profiles, daemons, store, dshModelSync, ensureFreshSubscription, budgetLedger, projects, assistantTasks, via = null }) {
  switch (method) {
    case 'agent.dispatch': {
      fields(input, DISPATCH_FIELDS, ['op_id', 'environment_id', 'session_id', 'backend']);
      validateDispatchArgs(input);
      if (input.backend === 'dsh' && !Array.isArray(input.argv)) {
        throw new StudioError('invalid-backend', 'backend "dsh" runs only in the central DSH session and cannot be dispatched as a remote/sandbox CLI; use "codex", "claude-code", "opencode", "agy", or a harness:<id>');
      }
      const taskId = input.task_id ? text(input.task_id, 'task_id', 128) : null;
      if (taskId) validateTaskArtifactLink(principal, { taskId, environmentId: input.environment_id, assistantTasks, projects, workspaces });
      projects?.assertWorkspaceHostAllowed?.(principal, input.environment_id, { workspaces, hosts });
      const budgetStore = store ?? runLineage?.store;
      let budgetHold = null;
      if (budgetStore?.db || budgetLedger) {
        const verdict = checkBudgetCircuitBreaker(principal, { store: budgetStore, runLineage, coordinator, daemons, budgetLedger, projects, workspaces, environment_id: input.environment_id, source: 'remote_run', ref_id: input.op_id });
        if (verdict.blocked) {
          if (input.bypass_budget === true) {
            budgetStore?.audit?.(principal, 'agent.dispatch.budget_bypassed', input.environment_id, 'bypassed', { scope: verdict.scope, period: verdict.period, spent_usd: verdict.spent_usd, limit_usd: verdict.limit_usd });
          } else {
            budgetStore?.audit?.(principal, 'agent.dispatch.budget_blocked', input.environment_id, 'blocked', { scope: verdict.scope, period: verdict.period, spent_usd: verdict.spent_usd, limit_usd: verdict.limit_usd });
            const scopeTag = verdict.scope === 'project' ? `project "${verdict.project_name || verdict.project_id}" ${verdict.period}` : verdict.period;
            throw new StudioError('budget-limit-exceeded', `${scopeTag} hard budget cap reached ($${(verdict.effective_usd ?? verdict.spent_usd).toFixed(2)} / $${verdict.limit_usd.toFixed(2)}); raise cap or pass bypass_budget: true`);
          }
        } else {
          budgetHold = verdict;
        }
      }
      let runAttached = false;
      try {
      const harness = resolveDispatchHarness(principal, input, { workspaces, profiles, daemons });
      let effectiveModel = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : undefined;
      if (!effectiveModel && !harness && workspaces?.get && (profiles?.assignedForExecution || dshModelSync)) {
        try {
          const ws = workspaces.get(principal, input.environment_id);
          const baseProf = ws?.host_id ? profiles?.assignedForExecution?.(principal, ws.host_id)?.content : null;
          if (dshModelSync && dshModelSync.lastRefreshedAt === 0 && typeof dshModelSync.refresh === 'function') {
            await dshModelSync.refresh().catch(err => console.warn('agent.dispatch dshModelSync refresh skipped:', err?.message ?? err));
          }
          const prof = mergeDshModelsIntoProfile(baseProf, dshModelSync) ?? baseProf;
          effectiveModel = resolveDefaultBackendModel(prof, input.backend);
        } catch (err) {
          console.warn('agent.dispatch default model lookup skipped:', err?.message ?? err);
        }
      }
      let subBinding = null;
      const modelStr = String(effectiveModel ?? '');
      const usesSubscriptionRoute = modelStr.startsWith('subscription/') || modelStr.startsWith('subscription:')
        || (['agy', 'claude-code', 'codex'].includes(input.backend) && (!modelStr || !modelStr.includes('/')));
      if (typeof ensureFreshSubscription === 'function' && workspaces?.get && usesSubscriptionRoute) {
        const ws = workspaces.get(principal, input.environment_id);
        if (ws?.host_id) subBinding = (await ensureFreshSubscription(ws.host_id, input.backend)) ?? null;
      }
      const projId = projects?.resolveForWorkspace?.(principal, input.environment_id, { workspaces })?.project_id ?? null;
      const rawMeta = runLineage ? await runLineage.validateDispatchLineage(principal, input) : null;
      const meta = projId ? { ...(rawMeta ?? {}), project_id: projId } : rawMeta;
      // Register run_history, subscription slot binding & coordinator listener BEFORE daemon.startAgent emits seq 1..N.
      let registeredRunId = null;
      const onRunRegistered = (runLineage || typeof subBinding?.recordRun === 'function')
        ? runId => {
          registeredRunId = runId;
          subBinding?.recordRun?.(runId);
          runLineage?.recordDispatched(principal, {
            run_id: runId, environment_id: input.environment_id, session_id: input.session_id,
            backend: input.backend, model: effectiveModel ?? '', state: RunState.running, last_seq: 0,
          }, meta);
        }
        : undefined;
      const dispatchReq = { ...input, ...(effectiveModel ? { model: effectiveModel } : {}), ...(harness ? { harness } : {}), ...(onRunRegistered ? { onRunRegistered } : {}) };
      let run;
      try {
        run = runLineage
          ? await runLineage.withDispatchMeta(meta, () => coordinator.dispatchAgentRun(principal, dispatchReq))
          : await coordinator.dispatchAgentRun(principal, dispatchReq);
      } catch (err) {
        const failId = registeredRunId ?? err?.run_id ?? null;
        if (failId && runLineage) {
          let liveView = null;
          try { liveView = coordinator.get(principal, failId); } catch { /* run may not be published */ }
          const nextState = liveView?.state ?? (err?.code === 'dispatch-result-unknown' ? RunState.running : RunState.failed);
          const isTerminal = nextState !== RunState.running;
          runLineage.recordDispatched(principal, {
            run_id: failId,
            environment_id: liveView?.environment_id ?? input.environment_id,
            session_id: liveView?.session_id ?? input.session_id,
            backend: liveView?.backend ?? input.backend,
            model: liveView?.model ?? input.model ?? '',
            state: nextState,
            exit_code: liveView?.exit_code ?? null,
            error: liveView?.error ?? err?.message ?? err?.code ?? 'dispatch-failed',
            last_seq: liveView?.last_seq ?? 0,
            ...(isTerminal ? { finished_at: liveView?.updated_at ?? new Date().toISOString() } : {}),
          }, meta);
        }
        throw err;
      }
      if (run?.run_id && run.run_id !== registeredRunId) subBinding?.recordRun?.(run.run_id);
      runLineage?.recordDispatched(principal, run, meta);
      if (run?.run_id && input?.prompt) saveRunPromptDigest(store ?? runLineage?.store, principal, run.run_id, input.prompt);
      if (taskId && run?.run_id) attachTaskArtifact(principal, { taskId, field: 'run_id', value: run.run_id, environmentId: input.environment_id, assistantTasks, projects, workspaces, via });
      if (budgetLedger && run?.run_id && typeof budgetHold?.attachRun === 'function') {
        budgetHold.attachRun(run.run_id);
        runAttached = true;
      }
      return runLineage ? runLineage.decorateRun(run) : run;
      } finally { if (!runAttached) budgetHold?.release?.(); }
    }
    case 'agent.control': {
      fields(input, CONTROL_FIELDS, ['op_id', 'run_id', 'command']);
      if (input.last_seq !== undefined) {
        requireThat(typeof input.last_seq === 'number' && Number.isSafeInteger(input.last_seq) && input.last_seq >= 0, 'invalid-input', 'last_seq must be a non-negative safe integer');
      }
      const res = await coordinator.controlAgentRun(principal, input);
      if (input.command === 'attach' && res?.run?.session_id) {
        reconcileSessionDefault(sessionDefaults, coordinator, principal, res.run.session_id);
      }
      if (input.command === 'interrupt' && res?.run?.run_id) {
        runLineage?.recordDispatched?.(principal, res.run);
      }
      return res?.run && runLineage ? { ...res, run: runLineage.decorateRun(res.run) } : res;
    }
    case 'agent.list': {
      fields(input, ['environment_id', 'session_id', 'parent_session_id']);
      const allLiveRuns = coordinator.list(principal);
      let runs = (input.environment_id !== undefined || input.session_id !== undefined)
        ? coordinator.list(principal, {
          ...(input.environment_id !== undefined ? { environment_id: input.environment_id } : {}),
          ...(input.session_id !== undefined ? { session_id: input.session_id } : {}),
        })
        : allLiveRuns;
      if (runLineage?.journal?.hasTables?.()) {
        const activeIds = new Set(allLiveRuns.filter(r => r?.state === RunState.running).map(r => r.run_id));
        const onlineHostIds = resolveReconciledHostIds(daemons ?? runLineage?.daemons);
        try { runLineage.journal.reconcileStaleRunning?.(principal, activeIds, { onlineHostIds }); }
        catch (err) { console.warn('agent.list reconcileStaleRunning skipped:', err?.message ?? err); }
      }
      if (runLineage) runs = runLineage.decorateRuns(runs);
      if (input.parent_session_id !== undefined) {
        const want = text(input.parent_session_id, 'parent_session_id');
        runs = runs.filter(r => r.parent_session_id === want);
      }
      return { runs };
    }
    case 'agent.get': {
      fields(input, ['run_id'], ['run_id']);
      const run = coordinator.get(principal, text(input.run_id, 'run_id'));
      return runLineage ? runLineage.decorateRun(run) : run;
    }
    case 'agent.wait': {
      fields(input, ['run_ids', 'events', 'since', 'timeout_ms'], ['run_ids']);
      return waitForAgentRuns(principal, input, { coordinator, runLineage, ctx, signal });
    }
    default:
      return undefined;
  }
}
