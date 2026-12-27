// Pure stateless helpers (input validation, request canonicalization, metadata merges, gates, lease & receipt errors)
// shared by AgentRunCoordinator and agent-run-bindings.mjs (zero SQLite, zero RunState writes).
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { AgentBackend, StudioError, requireThat } from '../store.mjs';

const VALID_BACKENDS = new Set(Object.values(AgentBackend));
const UNCERTAIN_START_CODES = new Set(['daemon-disconnected', 'daemon-timeout', 'daemon-closed', 'daemon-unreachable', 'cancelled']);
const EXECUTION_EVENT_KINDS = new Set(['started', 'assistant_delta', 'stdout', 'stderr', 'tool_call', 'tool_result', 'approval_request', 'approval_resolved', 'model_switched', 'native_session']);
export const DEFAULT_INTERRUPT_LEASE_MS = 5_000;
export const CURRENT_HOST_BOOT = (() => {
  try { return `${hostname()}:${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}`; }
  catch (err) { return `${hostname()}:${err?.code ?? 'nobootid'}`; }
})();

const HARNESS_BACKEND_RE = /^harness:[a-z][a-z0-9-]{0,30}[a-z0-9]$/;
export const isHarnessBackend = value => typeof value === 'string' && HARNESS_BACKEND_RE.test(value);
export const normalizeBackend = value => value === 'claude' ? AgentBackend.claudeCode : value;
export const isValidBackend = value => { const n = normalizeBackend(value); return VALID_BACKENDS.has(n) || isHarnessBackend(n); };
export const isRunNotFoundRpcError = err => err?.code === 'daemon-rpc-error' && /(?:run-not-found|run-replay-expired)/.test(String(err?.message ?? ''));
export const isUncertainPostSendError = err => UNCERTAIN_START_CODES.has(err?.code) && err?.unsent !== true;
export const isExecutionEvidenceEvent = ev => Boolean(ev && (EXECUTION_EVENT_KINDS.has(ev.kind)
  || (ev.kind === 'exited' && (ev.data?.state === 'completed' || (ev.data?.state !== 'failed' && ev.data?.state !== 'interrupted' && ev.data?.exit_code === 0)))));
export const isExecutionEvidenceAttach = attached => {
  const st = attached?.state ?? attached?.summary?.state;
  const lastSeq = typeof attached?.last_seq === 'number' ? attached.last_seq : (typeof attached?.summary?.last_seq === 'number' ? attached.summary.last_seq : 0);
  return st === 'completed' || (attached?.events ?? []).some(isExecutionEvidenceEvent) || (attached?.truncated === true && lastSeq > 0);
};
export const sortEventsBySeq = events => [...(events ?? [])].sort((a, b) => (typeof a?.seq === 'number' ? a.seq : 0) - (typeof b?.seq === 'number' ? b.seq : 0));

export function isPidDefinitelyDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; }
  catch (err) { return err?.code === 'ESRCH'; }
}
export function isStaleInterruptPending(rec, nowMs = Date.now(), fallbackExpiry = null) {
  if (!rec || rec.status !== 'pending' || rec.command !== 'interrupt') return false;
  if (typeof rec.lease_expires_at === 'number') {
    if (nowMs >= rec.lease_expires_at) return true;
  } else if (typeof fallbackExpiry === 'number' && nowMs >= fallbackExpiry) {
    return true;
  }
  if (rec.owner_host_boot && rec.owner_host_boot === CURRENT_HOST_BOOT && Number.isInteger(rec.owner_pid) && rec.owner_pid > 0 && rec.owner_pid !== process.pid && isPidDefinitelyDead(rec.owner_pid)) return true;
  return false;
}
/** Pre-send crash recovery for input/approve: ONLY reclaims claims proven never sent over the wire (pre_send===true, I11/#59). */
export function isStalePreSendControlPending(rec, nowMs = Date.now()) {
  if (!rec || rec.status !== 'pending' || rec.pre_send !== true || (rec.command !== 'input' && rec.command !== 'approve')) return false;
  if (typeof rec.lease_expires_at === 'number' && nowMs >= rec.lease_expires_at) return true;
  if (rec.owner_host_boot && rec.owner_host_boot === CURRENT_HOST_BOOT && Number.isInteger(rec.owner_pid) && rec.owner_pid > 0 && rec.owner_pid !== process.pid && isPidDefinitelyDead(rec.owner_pid)) return true;
  return false;
}
export function makeStatePersistError(cause, transportErr, run_id) {
  const errMsg = transportErr?.message ?? String(transportErr);
  const outErr = new StudioError('control-state-persist-failed', `interrupt transport failed (${errMsg}) and retryable state could not be persisted: ${cause?.message ?? String(cause)}`);
  outErr.cause = cause; outErr.transport_error = transportErr; outErr.run_id = run_id; outErr.state_persisted = false;
  return outErr;
}
export function makeDispatchStatePersistError(cause, dispatchErr, run_id) {
  const errMsg = dispatchErr?.message ?? String(dispatchErr);
  const outErr = new StudioError('dispatch-state-persist-failed', `dispatch failed (${errMsg}) and failure receipt could not be persisted: ${cause?.message ?? String(cause)}`);
  outErr.cause = cause; outErr.dispatch_error = dispatchErr; outErr.run_id = run_id; outErr.state_persisted = false;
  return outErr;
}
export function makeDispatchReceiptPersistError(cause, run_id) {
  const outErr = new StudioError('dispatch-receipt-persist-failed', `remote run ${run_id} started but completed receipt could not be persisted: ${cause?.message ?? String(cause)}`);
  outErr.cause = cause; outErr.run_id = run_id; outErr.remote_started = true; outErr.receipt_persisted = false;
  return outErr;
}
export function makeRunTargetMismatchError(session_id, expected_run_id, active_run_id) {
  const err = new StudioError('run-target-mismatch', active_run_id
    ? `session ${session_id} active run is ${active_run_id}, not ${expected_run_id}`
    : `expected run ${expected_run_id} is no longer the active run for session ${session_id}`);
  err.expected_run_id = expected_run_id; err.active_run_id = active_run_id;
  return err;
}
export function startLeaseTimer(leaseMs, onRenew) {
  if (!(leaseMs > 0)) return () => {};
  const timer = setInterval(() => {
    try { if (!onRenew()) clearInterval(timer); } catch (err) { console.warn('interrupt lease renew failed', err); }
  }, Math.max(20, Math.floor(leaseMs / 3)));
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Deterministic oldest-to-newest total order across restarts (dispatch_seq, then created_at, then run_id tie-breaker). */
export function compareRunOrder(a, b) {
  const seqA = typeof a?.dispatch_seq === 'number' ? a.dispatch_seq : 0;
  const seqB = typeof b?.dispatch_seq === 'number' ? b.dispatch_seq : 0;
  if (seqA !== seqB) return seqA - seqB;
  const tsA = String(a?.created_at ?? ''), tsB = String(b?.created_at ?? '');
  if (tsA !== tsB) return tsA.localeCompare(tsB);
  return String(a?.id ?? a?.run_id ?? '').localeCompare(String(b?.id ?? b?.run_id ?? ''));
}

export const controlFingerprint = ({ run_id, command, text, eof, approval_id, decision, reason, force }) => JSON.stringify({
  run_id, command, ...(command === 'input' ? { text, eof: eof === true } : {}),
  ...(command === 'approve' ? { approval_id, decision, reason: reason ?? '' } : {}),
  ...(command === 'interrupt' ? { force: force === true } : {}),
});
export const dispatchFingerprint = ({ environment_id, session_id, backend, model, reasoning_effort, prompt, argv, native_session_id, env, harness }) => JSON.stringify({
  environment_id, session_id, backend, model, reasoning_effort, prompt: prompt ?? '', argv: argv ?? null,
  native_session_id: native_session_id ?? '', env: env ? Object.entries(env).sort(([a], [b]) => a.localeCompare(b)) : null,
  ...(harness ? { harness } : {}),
});

export function validateDispatchInput({ op_id, environment_id, session_id, backend }) {
  requireThat(typeof op_id === 'string' && op_id.length > 0 && op_id.length <= 200, 'invalid-input', 'op_id is required');
  const normBackend = normalizeBackend(backend);
  requireThat(isValidBackend(normBackend), 'invalid-backend', `unsupported backend: ${String(backend)}`);
  requireThat(typeof environment_id === 'string' && environment_id.length > 0, 'invalid-input', 'environment_id is required');
  requireThat(typeof session_id === 'string' && session_id.length > 0, 'invalid-input', 'session_id is required');
  return normBackend;
}
export function validateControlInput({ op_id, command, text, approval_id, decision }, validCommands) {
  requireThat(typeof op_id === 'string' && op_id.length > 0 && op_id.length <= 200, 'invalid-input', 'op_id is required');
  requireThat(validCommands.has(command), 'invalid-input', `command must be one of ${[...validCommands].join(', ')}`);
  if (command === 'input') requireThat(typeof text === 'string', 'invalid-input', 'text is required for input');
  if (command === 'approve') {
    requireThat(typeof approval_id === 'string' && approval_id.length > 0, 'invalid-input', 'approval_id is required');
    requireThat(decision === 'allow' || decision === 'deny', 'invalid-input', 'decision must be allow or deny');
  }
}

export function buildStartPayload({ run_id, environment_id, backend, resolved, argv, prompt, model, reasoning_effort, native_session_id, env, harness }) {
  return {
    run_id, env_id: environment_id, backend, workdir: resolved.workdir,
    ...(resolved.container_id ? { container_id: resolved.container_id } : {}),
    ...(argv ? { argv } : {}), ...(prompt ? { prompt } : {}),
    ...(model ? { model } : {}), ...(reasoning_effort ? { reasoning_effort } : {}),
    ...(native_session_id ? { native_session_id } : {}), ...(env ? { env } : {}),
    ...(harness ? { harness } : {}),
  };
}
export function copyRunSnapshotFields(src, dst) {
  dst.last_seq = src.last_seq; dst.model_seq = src.model_seq;
  dst.approval_seq = src.approval_seq; dst.native_session_seq = src.native_session_seq;
  dst.pending_approval_id = src.pending_approval_id; dst.exit_code = src.exit_code; dst.error = src.error;
  dst.created_at = src.created_at; dst.updated_at = src.updated_at;
}
export function enterPendingDispatchGate(pendingDispatches, environment_id) {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const envPending = pendingDispatches.get(environment_id) ?? new Set();
  pendingDispatches.set(environment_id, envPending);
  envPending.add(gate);
  return () => {
    if (!release) return;
    const done = release; release = null;
    envPending.delete(gate);
    if (envPending.size === 0) pendingDispatches.delete(environment_id);
    done();
  };
}

export function isRangeTruncated(attached, reqFromSeq, wireFromSeq) {
  if (attached?.truncated !== true) return false;
  if (reqFromSeq <= wireFromSeq) return true;
  const seqs = (attached.events ?? []).map(e => e?.seq).filter(s => typeof s === 'number' && s > 0);
  if (seqs.length > 0) return Math.min(...seqs) > reqFromSeq + 1;
  return typeof attached.last_seq === 'number' ? reqFromSeq < attached.last_seq : true;
}

export function applyEventModelFields(run, kind, data, evSeq) {
  const newerModel = evSeq > 0 ? evSeq >= run.model_seq : run.model_seq === 0;
  if (!newerModel) return;
  if (kind === 'started') {
    if (typeof data.model === 'string' && data.model) run.model = data.model;
    if (typeof data.reasoning_effort === 'string') run.reasoning_effort = data.reasoning_effort;
    else if (typeof data.unapplied_reasoning_effort === 'string' && data.unapplied_reasoning_effort) run.reasoning_effort = '';
    if (typeof data.unapplied_reasoning_effort === 'string') run.unapplied_reasoning_effort = data.unapplied_reasoning_effort;
    if (evSeq > run.model_seq) run.model_seq = evSeq;
  } else if (kind === 'model_switched' && typeof data.model === 'string' && data.model) {
    run.model = data.model;
    if (typeof data.reasoning_effort === 'string') run.reasoning_effort = data.reasoning_effort;
    run.unapplied_reasoning_effort = typeof data.unapplied_reasoning_effort === 'string' ? data.unapplied_reasoning_effort : '';
    if (evSeq > run.model_seq) run.model_seq = evSeq;
  }
}
export function mergeSnapshotSummary(run, snap, isTruncated = false) {
  if (!snap || typeof snap !== 'object') return;
  const snapSeq = typeof snap.last_seq === 'number' ? snap.last_seq : 0;
  if (typeof snap.native_session_id === 'string' && snap.native_session_id && (snapSeq > 0 ? snapSeq > run.native_session_seq : run.native_session_seq === 0)) {
    run.native_session_id = snap.native_session_id;
    if (snapSeq > run.native_session_seq) run.native_session_seq = snapSeq;
  }
  if (isTruncated && typeof snap.model === 'string' && snap.model && (snapSeq > 0 ? snapSeq > run.model_seq : run.model_seq === 0)) {
    run.model = snap.model;
    run.reasoning_effort = typeof snap.reasoning_effort === 'string' ? snap.reasoning_effort : '';
    run.unapplied_reasoning_effort = typeof snap.unapplied_reasoning_effort === 'string' ? snap.unapplied_reasoning_effort : '';
    if (snapSeq > run.model_seq) run.model_seq = snapSeq;
  }
  if (typeof snap.exit_code === 'number' && run.exit_code === null) run.exit_code = snap.exit_code;
  if (typeof snap.error === 'string' && snap.error && !run.error) run.error = snap.error;
}
export function applyStartedMeta(run, started) {
  if (!started || typeof started !== 'object') return;
  const startSeq = typeof started.last_seq === 'number' ? started.last_seq : 0;
  if (startSeq > 0 ? startSeq >= run.model_seq : run.model_seq === 0) {
    if (typeof started.model === 'string' && started.model) run.model = started.model;
    if (typeof started.reasoning_effort === 'string') run.reasoning_effort = started.reasoning_effort;
    else if ((typeof started.unapplied_reasoning_effort === 'string' && started.unapplied_reasoning_effort) || typeof started.backend === 'string') run.reasoning_effort = '';
    if (typeof started.unapplied_reasoning_effort === 'string') run.unapplied_reasoning_effort = started.unapplied_reasoning_effort;
    if (startSeq > run.model_seq) run.model_seq = startSeq;
  }
  if (typeof started.native_session_id === 'string' && started.native_session_id && (startSeq > 0 ? startSeq >= run.native_session_seq : run.native_session_seq === 0)) {
    run.native_session_id = started.native_session_id;
    if (startSeq > run.native_session_seq) run.native_session_seq = startSeq;
  }
  if (typeof started.last_seq === 'number' && started.last_seq > run.last_seq) run.last_seq = started.last_seq;
}
export function applySwitchMeta(run, sw, model, reasoning_effort) {
  const swSeq = typeof sw?.seq === 'number' ? sw.seq : 0;
  if (swSeq > 0 ? swSeq >= run.model_seq : run.model_seq === 0) {
    run.model = typeof sw?.model === 'string' && sw.model ? sw.model : model;
    if (typeof sw?.reasoning_effort === 'string') run.reasoning_effort = sw.reasoning_effort;
    else if (typeof sw?.unapplied_reasoning_effort === 'string' && sw.unapplied_reasoning_effort) {
      // Backend confirmed model only; keep prior applied reasoning_effort unchanged.
    } else if (typeof sw?.backend === 'string') run.reasoning_effort = '';
    else if (reasoning_effort) run.reasoning_effort = reasoning_effort;
    run.unapplied_reasoning_effort = typeof sw?.unapplied_reasoning_effort === 'string' ? sw.unapplied_reasoning_effort : '';
    if (swSeq > run.model_seq) run.model_seq = swSeq;
  }
  if (swSeq > run.last_seq) run.last_seq = swSeq;
  return swSeq;
}

export function makeReceiptPersistError(cause, run_id) {
  const outErr = new StudioError('control-receipt-persist-failed', cause?.message ?? String(cause));
  outErr.cause = cause; outErr.run_id = run_id; outErr.daemon_confirmed = true; outErr.receipt_persisted = false;
  return outErr;
}

export function buildAgentRunView(run) {
  return {
    run_id: run.id, environment_id: run.environment_id, session_id: run.session_id, backend: run.backend,
    model: run.model, reasoning_effort: run.reasoning_effort || undefined,
    ...(run.unapplied_reasoning_effort ? { unapplied_reasoning_effort: run.unapplied_reasoning_effort } : {}),
    ...(run.startUncertain ? { start_uncertain: true } : {}),
    native_session_id: run.native_session_id || undefined, state: run.state, last_seq: run.last_seq,
    pending_approval_id: run.pending_approval_id, exit_code: run.exit_code, error: run.error,
    created_at: run.created_at, updated_at: run.updated_at,
  };
}

export function applySessionOrApprovalEvent(run, kind, data, evSeq, isTerminal = false) {
  if (kind === 'native_session' && typeof data.session_id === 'string' && data.session_id) {
    if (evSeq === 0 || evSeq >= run.native_session_seq) { run.native_session_id = data.session_id; if (evSeq > run.native_session_seq) run.native_session_seq = evSeq; }
  } else if (kind === 'approval_request' && typeof data.approval_id === 'string' && data.approval_id) {
    if (!isTerminal && (evSeq === 0 || evSeq >= run.approval_seq)) { run.pending_approval_id = data.approval_id; if (evSeq > run.approval_seq) run.approval_seq = evSeq; }
  } else if (kind === 'approval_resolved') {
    if (evSeq === 0 || evSeq >= run.approval_seq) {
      if (!run.pending_approval_id || data.approval_id === run.pending_approval_id) run.pending_approval_id = null;
      if (evSeq > run.approval_seq) run.approval_seq = evSeq;
    }
  }
}

export function mergeAttachMetadata(run, attached, isTerminal) {
  const trunc = attached?.truncated === true;
  mergeSnapshotSummary(run, attached?.summary, trunc);
  mergeSnapshotSummary(run, attached, trunc);
  if (isTerminal) { run.pending_approval_id = null; return; }
  const snapSeq = typeof attached?.last_seq === 'number' ? attached.last_seq : 0;
  const snapApproval = typeof attached?.pending_approval_id === 'string' && attached.pending_approval_id ? attached.pending_approval_id : null;
  const authoritative = snapSeq > 0 ? (snapSeq > run.approval_seq || (snapSeq === run.approval_seq && snapApproval !== null)) : (run.approval_seq === 0 && snapApproval !== null);
  if (authoritative) {
    run.pending_approval_id = snapApproval;
    if (snapSeq > run.approval_seq) run.approval_seq = snapSeq;
  }
}

export function safeAudit(store, principal, action, resource, outcome, details) {
  try { store.audit(principal, action, resource, outcome, details); }
  catch (err) { console.warn(`${action} audit failed`, err); }
}

export function formatDispatchFailure(error, msg, run_id) {
  const canceled = error?.code === 'run-canceled-during-startup' || msg.includes('run-canceled-during-startup');
  const errCode = canceled ? 'run-canceled-during-startup' : (error?.code ?? 'dispatch-failed');
  const outErr = canceled ? new StudioError('run-canceled-during-startup', msg) : (error instanceof StudioError ? error : new StudioError(errCode, msg));
  if (canceled && error instanceof Error) outErr.cause = error;
  if (run_id && !outErr.run_id) outErr.run_id = run_id;
  return { canceled, errCode, outErr };
}

export async function trackInFlightOp(map, opKey, rawFp, promise) {
  map.set(opKey, { rawFp, promise });
  try { return await promise; } finally { if (map.get(opKey)?.promise === promise) map.delete(opKey); }
}

export function buildRunPropsFromBinding(binding, environment_id) {
  return {
    id: binding.run_id, environment_id, session_id: binding.session_id, backend: binding.backend,
    model: binding.model ?? '', reasoning_effort: binding.reasoning_effort ?? '',
    native_session_id: binding.native_session_id ?? '', dispatch_seq: binding.dispatch_seq ?? 0,
  };
}

export async function probeCandidateAttach({ daemon, binding, candidate, publishRun, consumeAttached, applyAttachMeta, markEvicted, onEvicted }) {
  try {
    if (typeof daemon.attachAndReplay === 'function') {
      const att = await daemon.attachAndReplay(binding.run_id, 0, {
        onAttached: (a, ord) => publishRun(binding.principal_id, candidate).resetContiguousBaseline(a, ord?.length ? ord : a?.events),
        onFlushed: a => applyAttachMeta(publishRun(binding.principal_id, candidate), a),
      });
      if (typeof daemon.onAttachedRun === 'function') {
        try { await daemon.onAttachedRun(binding.environment_id ?? null, null, att); }
        catch (hookErr) { console.warn('agent.reconcile lineage hook error', hookErr); }
      }
      return att;
    }
    const att = await daemon.attachAgent(binding.run_id, 0);
    consumeAttached(publishRun(binding.principal_id, candidate), att);
    return att;
  } catch (err) {
    if (isRunNotFoundRpcError(err) && markEvicted) onEvicted();
    else if (!isRunNotFoundRpcError(err)) console.warn('agent.reconcile persisted binding attach failed; keeping retryable', err);
    return null;
  }
}

export function resolveEffectiveAttachState(attached, terminalStates) {
  if (terminalStates.has(attached?.state)) return attached.state;
  if (terminalStates.has(attached?.summary?.state)) return attached.summary.state;
  return null;
}

export function buildAttachSnapshotView(AgentRunCtor, run, attached, applyAttachMeta) {
  const snap = new AgentRunCtor({
    id: run.id, environment_id: run.environment_id, session_id: run.session_id, backend: run.backend,
    model: run.model, reasoning_effort: run.reasoning_effort, unapplied_reasoning_effort: run.unapplied_reasoning_effort,
    native_session_id: run.native_session_id, dispatch_seq: run.dispatch_seq,
  });
  if (run.state !== snap.state) snap.transition(run.state);
  copyRunSnapshotFields(run, snap);
  for (const ev of sortEventsBySeq(attached?.events)) snap.applyEvent(ev);
  applyAttachMeta(snap, attached);
  if (typeof attached?.last_seq === 'number' && attached.last_seq > snap.last_seq) snap.last_seq = attached.last_seq;
  return snap.view();
}

export function createDiscoveryStager({ environment_id, runs, fromSeqByRun, loadBinding, buildRun, publishRun, onExistingSummary }) {
  const staged = new Map();
  const ensurePublished = runId => {
    const s = staged.get(runId);
    if (s) { staged.delete(runId); return publishRun(s.principal_id, s.candidate); }
    return runs.get(runId);
  };
  const onDiscovered = summary => {
    const id = summary?.run_id;
    if (!id || (typeof summary?.env_id === 'string' && summary.env_id && summary.env_id !== environment_id)) return false;
    const existing = runs.get(id);
    if (existing) {
      if (existing.environment_id !== environment_id) return false;
      if (!fromSeqByRun.has(id)) fromSeqByRun.set(id, existing.contiguous_seq);
      onExistingSummary?.(existing, summary);
      return true;
    }
    const binding = loadBinding(id);
    if (!binding) return false;
    staged.set(id, { principal_id: binding.principal_id, candidate: buildRun(binding) });
    if (!fromSeqByRun.has(id)) fromSeqByRun.set(id, 0);
    return true;
  };
  return { ensurePublished, onDiscovered };
}

export function applyExistingDiscoverySummary(existing, summary, terminalStates) {
  if (existing.startUncertain) { existing.startUncertain = false; existing.error = null; }
  const terminal = resolveEffectiveAttachState(summary, terminalStates);
  if (!terminal || terminalStates.has(existing.state)) return false;
  if (typeof summary.exit_code === 'number' && existing.exit_code === null) existing.exit_code = summary.exit_code;
  if (typeof summary.error === 'string' && summary.error && !existing.error) existing.error = summary.error;
  existing.replayPending = true;
  existing.transition(terminal);
  return true;
}

export function notifySyntheticExit(listeners, globalListeners, run) {
  const ev = {
    run_id: run.id, seq: run.last_seq ?? 0, kind: 'exited',
    data: { state: run.state, exit_code: run.exit_code ?? null, error: run.error ?? null, synthetic: true },
  };
  const view = run.view();
  for (const bucket of [listeners, globalListeners]) {
    if (!bucket) continue;
    for (const fn of [...bucket]) {
      try { fn(ev, view); } catch (err) { console.warn('agent run synthetic exit listener error', err); }
    }
  }
}

export async function reconcilePersistedBindings({ unattached, statusByRunId, probe, markEvictedBatch, replayed }) {
  const evictedIds = [];
  try {
    for (const binding of unattached) {
      const status = statusByRunId.get(binding.run_id) ?? null;
      const markEvicted = status !== 'pending' && status !== 'unsent' && status !== 'uncertain';
      const recovered = await probe(binding, { markEvicted, onEvicted: () => evictedIds.push(binding.run_id) });
      if (recovered) replayed.push(recovered);
    }
  } finally { if (evictedIds.length > 0) markEvictedBatch(evictedIds); }
}
