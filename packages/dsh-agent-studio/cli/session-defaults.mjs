// Shared session default model/effort tracker with per-(run_id, seq) monotonicity,
// listener ownership validation, and unified live + attach-replay reconciliation (E7/I11/E13).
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
    tracker = { watcher: null, pending: null };
    bySession.set(sessionId, tracker);
  }
  return tracker;
}

function clearOwnedWatcher(tracker, unsub) {
  if (!unsub) return;
  if (tracker.watcher?.unsub === unsub) tracker.watcher = null;
  unsub();
}

function isCurrentRunOwner(sessionDefaults, coordinator, principal, sessionId, runId, expectedEpoch) {
  const cur = sessionDefaults.get(sessionId);
  if ((cur?.epoch ?? 0) !== expectedEpoch) return false;
  if (typeof coordinator?.list === 'function') {
    const runs = coordinator.list(principal, { session_id: sessionId });
    if (runs.length > 0 && runs.at(-1).run_id !== runId) return false;
  }
  if (typeof coordinator?.activeForSession === 'function') {
    const activeNow = coordinator.activeForSession(principal, sessionId);
    if (activeNow && activeNow.id !== runId) return false;
  }
  return true;
}

/**
 * Idempotent confirmation writer shared by live `model_switched` events and reconnect `attach` replay.
 * Compares `seq` ONLY within the same `run_id` so a prior run's high seq never masks a newer run's confirmation.
 */
function applyConfirmedDefault(sessionDefaults, sessionId, { backend, model, reasoning_effort, epoch, run_id, seq }) {
  const cur = sessionDefaults.get(sessionId);
  if ((cur?.epoch ?? 0) !== epoch) return false;
  const nextSeq = typeof seq === 'number' && seq > 0 ? seq : 0;
  if (cur?.run_id === run_id && cur.seq && nextSeq > 0 && nextSeq < cur.seq) return false;
  sessionDefaults.set(sessionId, {
    backend,
    model,
    reasoning_effort: reasoning_effort || undefined,
    epoch,
    run_id,
    seq: nextSeq,
  });
  return true;
}

/** Record an explicit switch/configured/next_turn default, bumping epoch and cancelling any prior unknown watcher. */
export function recordExplicitSessionDefault(sessionDefaults, sessionId, { backend, model, reasoning_effort, run_id, seq = 0 }) {
  if (!sessionDefaults) return;
  const tracker = trackerFor(sessionDefaults, sessionId);
  if (tracker.watcher) {
    const prev = tracker.watcher.unsub;
    tracker.watcher = null;
    prev();
  }
  tracker.pending = null;
  const nextEpoch = (sessionDefaults.get(sessionId)?.epoch ?? 0) + 1;
  sessionDefaults.set(sessionId, {
    backend,
    model,
    reasoning_effort: reasoning_effort || undefined,
    epoch: nextEpoch,
    ...(run_id ? { run_id } : {}),
    seq,
  });
}

/**
 * Record an explicit switch/next_turn default ONLY if the originating (runId, expectedEpoch)
 * still owns the session — prevents a late-settling RPC from an old run from clobbering a newer `configured` choice.
 */
export function recordOwnedExplicitSessionDefault(sessionDefaults, coordinator, principal, sessionId, runId, expectedEpoch, payload) {
  if (!sessionDefaults) return false;
  if (!isCurrentRunOwner(sessionDefaults, coordinator, principal, sessionId, runId, expectedEpoch)) return false;
  recordExplicitSessionDefault(sessionDefaults, sessionId, payload);
  return true;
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

  if (!isCurrentRunOwner(sessionDefaults, coordinator, principal, sessionId, pending.runId, pending.expectedEpoch)) {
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
      epoch: pending.expectedEpoch,
      run_id: pending.runId,
      seq: confirmedSeq,
    })) {
      pending.preModelSeq = Math.max(pending.preModelSeq, confirmedSeq);
      pending.preModel = runView.model;
      pending.preEffort = runView.reasoning_effort || undefined;
    }
  }
  // Stop live subscription once terminal, but keep `pending` intact for subsequent attach replay until epoch bumps or a newer run starts.
  if (runView.state && runView.state !== RunState.running) {
    if (tracker.watcher?.runId === pending.runId) clearOwnedWatcher(tracker, tracker.watcher.unsub);
  }
}

/**
 * Watch for late confirmation after a `model-switch-result-unknown` timeout.
 * Verifies run/epoch ownership BEFORE replacing any existing session watcher so a late-returning
 * older run's `unknown` can never evict a newer run's active watcher.
 */
export function watchUnknownModelSwitch(sessionDefaults, coordinator, principal, sessionId, {
  runId, backend, fallbackModel, expectedEpoch, preModel, preEffort, preModelSeq, lateDuringCall, exitedDuringCall,
}) {
  if (!sessionDefaults || !coordinator) return;
  if (!isCurrentRunOwner(sessionDefaults, coordinator, principal, sessionId, runId, expectedEpoch)) return;

  const tracker = trackerFor(sessionDefaults, sessionId);
  if (tracker.watcher) {
    const prev = tracker.watcher.unsub;
    tracker.watcher = null;
    prev();
  }
  const pending = { runId, backend, expectedEpoch, preModel, preEffort, preModelSeq };
  tracker.pending = pending;

  let selfUnsub = null;
  const applyLateEvent = (ev, runView) => {
    if (!isCurrentRunOwner(sessionDefaults, coordinator, principal, sessionId, runId, expectedEpoch)) {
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
      backend, model, reasoning_effort: effort, epoch: expectedEpoch, run_id: runId, seq: confirmedSeq,
    })) {
      pending.preModelSeq = Math.max(pending.preModelSeq, confirmedSeq);
      pending.preModel = model;
      pending.preEffort = effort;
    }
  };

  if (!exitedDuringCall && typeof coordinator.subscribe === 'function') {
    selfUnsub = coordinator.subscribe(runId, applyLateEvent);
    tracker.watcher = { runId, unsub: selfUnsub };
  }
  if (lateDuringCall) applyLateEvent(lateDuringCall.ev, lateDuringCall.runView);
  reconcileSessionDefault(sessionDefaults, coordinator, principal, sessionId);
}
