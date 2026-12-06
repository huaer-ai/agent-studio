// Shared session default model/effort tracker with initiation-time request ordering (requestSeq),
// per-(run_id, seq) monotonicity, listener ownership, and unified live + attach-replay reconciliation (E7/I11/E13).
import { RunState } from '../router/agent-run.mjs';

const trackerByDefaults = new WeakMap();

function trackerFor(sessionDefaults, sessionId) {
  let bySession = trackerByDefaults.get(sessionDefaults);
  if (!bySession) {
    bySession = new Map();
    trackerByDefaults.set(sessionDefaults, bySession);
  }
  let tracker = bySession.get(sessionId);
  if (!tracker) {
    tracker = { nextReqSeq: 0, lastAppliedReqSeq: 0, watcher: null, pending: null };
    bySession.set(sessionId, tracker);
  }
  return tracker;
}

/** Allocate a strictly monotonic initiation-time ticket for one switchSessionModel call. */
export function allocateSwitchRequestSeq(sessionDefaults, sessionId) {
  if (!sessionDefaults || !sessionId) return 0;
  const tracker = trackerFor(sessionDefaults, sessionId);
  tracker.nextReqSeq += 1;
  return tracker.nextReqSeq;
}

/** Return true when a newer switchSessionModel call has already claimed a higher requestSeq for this session. */
export function isSwitchRequestSuperseded(trackerOwner, sessionId, requestSeq) {
  if (!trackerOwner || !sessionId || !(requestSeq > 0)) return false;
  const tracker = trackerByDefaults.get(trackerOwner)?.get(sessionId);
  return Boolean(tracker && requestSeq < tracker.nextReqSeq);
}

function clearOwnedWatcher(tracker, unsub) {
  if (!unsub) return;
  if (tracker.watcher?.unsub === unsub) tracker.watcher = null;
  unsub();
}

function isCurrentRunOwner(sessionDefaults, coordinator, principal, sessionId, runId, requestSeq) {
  const tracker = trackerByDefaults.get(sessionDefaults)?.get(sessionId);
  if (tracker && requestSeq < tracker.lastAppliedReqSeq) return false;
  if (typeof coordinator?.activeForSession === 'function') {
    const activeNow = coordinator.activeForSession(principal, sessionId);
    if (activeNow) return activeNow.id === runId;
  }
  if (typeof coordinator?.list === 'function') {
    const runs = coordinator.list(principal, { session_id: sessionId });
    if (runs.length > 0 && runs.at(-1).run_id !== runId) return false;
  }
  return true;
}

/**
 * Idempotent confirmation writer shared by live `model_switched` events and reconnect `attach` replay.
 * Compares `seq` ONLY within the same `run_id` so a prior run's high seq never masks a newer run's confirmation.
 */
function applyConfirmedDefault(sessionDefaults, sessionId, { backend, model, reasoning_effort, requestSeq, run_id, seq }) {
  const tracker = trackerByDefaults.get(sessionDefaults)?.get(sessionId);
  if (tracker && requestSeq < tracker.lastAppliedReqSeq) return false;
  const cur = sessionDefaults.get(sessionId);
  const nextSeq = typeof seq === 'number' && seq > 0 ? seq : 0;
  if (cur?.run_id === run_id && cur.seq && nextSeq > 0 && nextSeq < cur.seq) return false;
  sessionDefaults.set(sessionId, {
    backend,
    model,
    reasoning_effort: reasoning_effort || undefined,
    run_id,
    seq: nextSeq,
  });
  return true;
}

/**
 * Record an explicit switch/configured/next_turn default if not superseded by a newer request ticket.
 * Separates default-write authority from watcher cancellation: an older completed request (e.g. B, reqSeq=1)
 * never cancels a newer pending `unknown` watcher/reconciler (e.g. C, reqSeq=2) and never overwrites a
 * higher-seq confirmation already landed on the same run.
 */
export function recordExplicitSessionDefault(sessionDefaults, sessionId, { backend, model, reasoning_effort, run_id, seq = 0, requestSeq = 0 }) {
  if (!sessionDefaults) return false;
  const tracker = trackerFor(sessionDefaults, sessionId);
  const effectiveReqSeq = requestSeq > 0 ? requestSeq : ++tracker.nextReqSeq;
  if (effectiveReqSeq < tracker.lastAppliedReqSeq) return false;
  if (tracker.watcher && effectiveReqSeq >= tracker.watcher.requestSeq) {
    const prev = tracker.watcher.unsub;
    tracker.watcher = null;
    prev();
  }
  if (tracker.pending && effectiveReqSeq >= tracker.pending.requestSeq) {
    tracker.pending = null;
  }
  tracker.lastAppliedReqSeq = effectiveReqSeq;
  const cur = sessionDefaults.get(sessionId);
  const nextSeq = typeof seq === 'number' && seq > 0 ? seq : 0;
  const newerPendingConfirmed = Boolean(
    tracker.pending && tracker.pending.requestSeq > effectiveReqSeq && tracker.pending.confirmed,
  );
  const staleSameRun = run_id && cur?.run_id === run_id && cur.seq > 0 && nextSeq > 0 && nextSeq < cur.seq;
  if (newerPendingConfirmed || staleSameRun) return true;
  sessionDefaults.set(sessionId, {
    backend,
    model,
    reasoning_effort: reasoning_effort || undefined,
    ...(run_id ? { run_id } : {}),
    seq: nextSeq,
  });
  return true;
}

/**
 * Record an explicit switch/next_turn default ONLY if the originating (runId, requestSeq)
 * still owns the session — allows same-run later requests (reqSeq 2 after reqSeq 1) while blocking
 * stale RPCs from older runs or requests superseded by a newer explicit choice (e.g. configured C).
 */
export function recordOwnedExplicitSessionDefault(sessionDefaults, coordinator, principal, sessionId, runId, requestSeq, payload) {
  if (!sessionDefaults) return false;
  if (!isCurrentRunOwner(sessionDefaults, coordinator, principal, sessionId, runId, requestSeq)) return false;
  return recordExplicitSessionDefault(sessionDefaults, sessionId, { ...payload, requestSeq });
}

/**
 * Reconcile a pending `unknown` model switch against the coordinator's current run snapshot
 * (updated by either live events or `controlAgentRun('attach')` replay).
 */
export function reconcileSessionDefault(sessionDefaults, coordinator, principal, sessionId) {
  if (!sessionDefaults || !coordinator || !sessionId) return;
  const tracker = trackerByDefaults.get(sessionDefaults)?.get(sessionId);
  const pending = tracker?.pending;
  if (!pending) return;

  if (!isCurrentRunOwner(sessionDefaults, coordinator, principal, sessionId, pending.runId, pending.requestSeq)) {
    tracker.pending = null;
    if (tracker.watcher?.runId === pending.runId) clearOwnedWatcher(tracker, tracker.watcher.unsub);
    return;
  }

  let runView;
  try {
    runView = typeof coordinator.get === 'function' ? coordinator.get(principal, pending.runId) : undefined;
  } catch (err) {
    if (err?.code === 'run-not-found') {
      tracker.pending = null;
      if (tracker.watcher?.runId === pending.runId) clearOwnedWatcher(tracker, tracker.watcher.unsub);
      return;
    }
    throw err;
  }
  if (!runView) return;

  const rawRun = coordinator.runs instanceof Map ? coordinator.runs.get(pending.runId) : undefined;
  const rawModelSeq = typeof rawRun?.model_seq === 'number' ? rawRun.model_seq : 0;
  const modelChanged = (runView.model || '') !== (pending.preModel || '')
    || (runView.reasoning_effort || undefined) !== (pending.preEffort || undefined);
  if ((rawModelSeq > pending.preModelSeq || modelChanged) && runView.model) {
    const confirmedSeq = rawModelSeq > 0 ? rawModelSeq : (runView.last_seq ?? 0);
    if (applyConfirmedDefault(sessionDefaults, sessionId, {
      backend: pending.backend,
      model: runView.model,
      reasoning_effort: runView.reasoning_effort || undefined,
      requestSeq: pending.requestSeq,
      run_id: pending.runId,
      seq: confirmedSeq,
    })) {
      pending.preModelSeq = Math.max(pending.preModelSeq, confirmedSeq);
      pending.preModel = runView.model;
      pending.preEffort = runView.reasoning_effort || undefined;
      pending.confirmed = true;
    }
  }
  // Stop live subscription once terminal, but keep `pending` intact for subsequent attach replay until a newer request or run takes over.
  if (runView.state && runView.state !== RunState.running) {
    if (tracker.watcher?.runId === pending.runId) clearOwnedWatcher(tracker, tracker.watcher.unsub);
  }
}

/**
 * Watch for late confirmation after a `model-switch-result-unknown` timeout.
 * Verifies run/requestSeq ownership BEFORE replacing any existing session watcher so a late-returning
 * older run or older request can never evict a newer watcher.
 */
export function watchUnknownModelSwitch(sessionDefaults, coordinator, principal, sessionId, {
  runId, backend, fallbackModel, requestSeq, preModel, preEffort, preModelSeq, lateDuringCall, exitedDuringCall,
}) {
  if (!sessionDefaults || !coordinator) return;
  if (!isCurrentRunOwner(sessionDefaults, coordinator, principal, sessionId, runId, requestSeq)) return;

  const tracker = trackerFor(sessionDefaults, sessionId);
  if (tracker.pending && tracker.pending.runId === runId && tracker.pending.requestSeq > requestSeq) return;
  if (tracker.watcher) {
    const prev = tracker.watcher.unsub;
    tracker.watcher = null;
    prev();
  }
  const pending = { runId, backend, requestSeq, preModel, preEffort, preModelSeq, confirmed: false };
  tracker.pending = pending;

  let selfUnsub = null;
  const applyLateEvent = (ev, runView) => {
    if (!isCurrentRunOwner(sessionDefaults, coordinator, principal, sessionId, runId, requestSeq)) {
      if (tracker.pending === pending) tracker.pending = null;
      clearOwnedWatcher(tracker, selfUnsub);
      return;
    }
    if (ev?.kind === 'exited') {
      // Unsubscribe live watcher on exit, but retain `pending` so later attach replay can still fill missed model_switched events.
      clearOwnedWatcher(tracker, selfUnsub);
      return;
    }
    if (ev?.kind !== 'model_switched') return;
    const evSeq = typeof ev.seq === 'number' ? ev.seq : 0;
    const confirmedSeq = evSeq > 0 ? evSeq : (runView?.last_seq ?? 0);
    const model = runView?.model || ev.data?.model || fallbackModel;
    const effort = (runView ? runView.reasoning_effort : ev.data?.reasoning_effort) || undefined;
    if (applyConfirmedDefault(sessionDefaults, sessionId, {
      backend, model, reasoning_effort: effort, requestSeq, run_id: runId, seq: confirmedSeq,
    })) {
      pending.preModelSeq = Math.max(pending.preModelSeq, confirmedSeq);
      pending.preModel = model;
      pending.preEffort = effort;
      pending.confirmed = true;
    }
  };

  if (!exitedDuringCall && typeof coordinator.subscribe === 'function') {
    selfUnsub = coordinator.subscribe(runId, applyLateEvent);
    tracker.watcher = { runId, requestSeq, unsub: selfUnsub };
  }
  if (lateDuringCall) applyLateEvent(lateDuringCall.ev, lateDuringCall.runView);
  reconcileSessionDefault(sessionDefaults, coordinator, principal, sessionId);
}
