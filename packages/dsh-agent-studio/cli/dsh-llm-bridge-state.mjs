// Durable monotonic native-session continuation cursor, retry binding & interrupt helpers for DshLlmBridgeAdapter.
import { StudioError } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { hasDurableStore, loadDispatchOp, loadVerifiedRunBinding } from '../router/agent-run-bindings.mjs';
import {
  buildAbortedFinish, buildAbortUnconfirmedFinish, buildProviderErrorFinish, withControlReceiptWarning,
} from './dsh-llm-bridge-format.mjs';

const NATIVE_CURSOR_PREFIX = 'agent_bridge_native_cursor:';

const cursorKey = (principal, sessionKey) => `${NATIVE_CURSOR_PREFIX}${principal}:${sessionKey}`;

function parseCursor(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const rec = JSON.parse(raw);
    if (!rec || typeof rec !== 'object' || typeof rec.native_session_id !== 'string' || !rec.native_session_id) return null;
    return {
      native_session_id: rec.native_session_id,
      order_seq: typeof rec.order_seq === 'number' && Number.isFinite(rec.order_seq) ? rec.order_seq : 0,
      run_id: typeof rec.run_id === 'string' ? rec.run_id : '',
      environment_id: typeof rec.environment_id === 'string' ? rec.environment_id : '',
    };
  } catch (err) {
    console.warn('dsh-llm-bridge corrupt native cursor ignored', err);
    return null;
  }
}

export function loadPersistedNativeCursor(store, principal, sessionKey) {
  if (!hasDurableStore(store)) return null;
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(cursorKey(principal, sessionKey));
    return parseCursor(row?.value);
  } catch (err) {
    console.warn('dsh-llm-bridge load native cursor failed', err);
    return null;
  }
}

/**
 * Atomically persist the session continuation cursor only when `next.order_seq` is not older than
 * any already-committed cursor from a different run (prevents older replay from regressing newer turns).
 */
export function savePersistedNativeCursor(store, principal, sessionKey, next) {
  if (!hasDurableStore(store) || !next?.native_session_id) return false;
  const key = cursorKey(principal, sessionKey);
  const runTx = typeof store.transaction === 'function' ? fn => store.transaction(fn) : fn => fn();
  try {
    return runTx(() => {
      const existing = parseCursor(store.db.prepare('SELECT value FROM deployment WHERE key=?').get(key)?.value);
      if (existing && existing.run_id && existing.run_id !== next.run_id && existing.order_seq > next.order_seq) {
        return false;
      }
      store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(key, JSON.stringify(next));
      return true;
    });
  } catch (err) {
    console.warn('dsh-llm-bridge persist native cursor failed', err);
    return false;
  }
}

export function deletePersistedNativeCursor(store, principal, sessionKey) {
  if (!hasDurableStore(store)) return;
  try {
    const base = cursorKey(principal, sessionKey);
    const esc = `${base}:`.replace(/[\\%_]/g, '\\$&');
    store.db.prepare("DELETE FROM deployment WHERE key=? OR key LIKE ? ESCAPE '\\'").run(base, `${esc}%`);
  } catch (err) {
    console.warn('dsh-llm-bridge delete native cursor failed', err);
  }
}

/** Resolve monotonic dispatch order for a run (persisted dispatch_seq > in-memory dispatch_seq > local fallback). */
export function resolveRunOrderSeq(store, coordinator, runId, envId, fallbackSeq = 0) {
  if (runId && store) {
    const binding = loadVerifiedRunBinding(store, runId, envId);
    if (typeof binding?.dispatch_seq === 'number' && binding.dispatch_seq > 0) return binding.dispatch_seq;
  }
  const liveSeq = runId ? coordinator?.runs?.get(runId)?.dispatch_seq : 0;
  if (typeof liveSeq === 'number' && liveSeq > 0) return liveSeq;
  return fallbackSeq;
}

/**
 * Resolve the `native_session_id` to pass to `dispatchAgentRun`:
 * - Retries of an existing turn reuse that turn's original dispatch `native_session_id` (separate from the live cursor).
 * - New turns inherit the latest persisted/in-memory continuation cursor.
 */
export function resolveInitialNativeId({ store, principal, prevPending, turnIdentity, envId, continuationNativeId }) {
  if (prevPending) return prevPending.dispatchParams.native_session_id;
  if (turnIdentity.stable && turnIdentity.opId && store) {
    const priorOp = loadDispatchOp(store, principal, turnIdentity.opId);
    if (priorOp && priorOp.status !== 'unsent' && priorOp.run_id) {
      const binding = loadVerifiedRunBinding(store, priorOp.run_id, envId);
      if (binding) return binding.native_session_id || undefined;
    }
  }
  return continuationNativeId;
}

/**
 * Per-stream interrupt coordinator distinguishing daemon-confirmed cancel with SQLite receipt persistence
 * failure (`daemon_confirmed: true, receipt_persisted: false`) from genuine unconfirmed network drops.
 */
export function createInterruptController({ coordinator, principal }) {
  const state = {
    confirmed: false,
    cancelState: null,
    cancelError: '',
    inFlight: null,
    lastError: null,
    receiptPersistError: null,
  };
  const decorateFinish = (chunk, runId) => withControlReceiptWarning(chunk, state.receiptPersistError, runId);
  const confirm = async runId => {
    if (!runId) throw new StudioError('abort-unconfirmed', 'remote run_id unavailable');
    if (state.confirmed) return;
    if (state.inFlight) {
      try { await state.inFlight; if (state.confirmed) return; } catch (prevErr) { state.lastError = prevErr; }
    }
    const attempt = coordinator.controlAgentRun(principal, {
      op_id: `abort:${runId}`, run_id: runId, command: 'interrupt',
    }).then(
      res => {
        state.confirmed = true; state.lastError = null;
        const rpcState = res?.run?.state ?? res?.state;
        state.cancelState = res?.interrupted === false
          ? (rpcState ?? RunState.failed)
          : (rpcState === RunState.completed || rpcState === RunState.failed ? rpcState : RunState.interrupted);
        state.cancelError = res?.run?.error ?? '';
        return res;
      },
      err => {
        if (err?.code === 'control-receipt-persist-failed' && err.daemon_confirmed === true) {
          let view = null;
          try { view = coordinator.get?.(principal, runId) ?? null; } catch (getErr) { console.warn('dsh-llm-bridge get after receipt persist fail', getErr); }
          state.confirmed = true; state.lastError = null; state.receiptPersistError = err;
          state.cancelState = view?.state === RunState.completed || view?.state === RunState.failed ? view.state : RunState.interrupted;
          state.cancelError = view?.error ?? '';
          console.warn('dsh-llm-bridge interrupt confirmed by daemon but control receipt persist failed', err);
          return { run: view, state: state.cancelState, interrupted: state.cancelState === RunState.interrupted, daemon_confirmed: true, receipt_persisted: false };
        }
        state.lastError = err; throw err;
      },
    ).finally(() => { if (state.inFlight === attempt) state.inFlight = null; });
    state.inFlight = attempt;
    await attempt;
  };
  const resolveTerminalFinish = async runId => {
    try {
      await confirm(runId);
      if (state.cancelState === RunState.completed) return null;
      if (state.cancelState === RunState.failed) return decorateFinish(buildProviderErrorFinish(state.cancelError || 'agent exited (failed)'), runId);
      return decorateFinish(buildAbortedFinish(), runId);
    } catch (err) {
      return buildAbortUnconfirmedFinish(err, runId);
    }
  };
  const triggerBg = runId => { confirm(runId).catch(err => console.warn('dsh-llm-bridge mid-dispatch abort pending retry', err)); };
  return { state, confirm, resolveTerminalFinish, triggerBg, decorateFinish };
}

/**
 * Per-(session, backend, environment) monotonic native-session continuation cursor tracker
 * backed by SQLite `deployment` while keeping `nativeSessions` mirror in sync for inspection.
 */
export function createNativeCursorTracker({ coordinator, principal, nativeSessions }) {
  const cursors = new Map();
  const envs = new Map();
  const load = cursorScopeKey => {
    const mem = cursors.get(cursorScopeKey) ?? null;
    const persisted = loadPersistedNativeCursor(coordinator?.store, principal, cursorScopeKey);
    if (persisted && (!mem || persisted.order_seq > mem.order_seq)) {
      cursors.set(cursorScopeKey, persisted);
      return persisted;
    }
    return mem;
  };
  const readContinuation = (sessionKey, envTarget) => {
    if (envTarget.native_session_id) return envTarget.native_session_id;
    const envId = envTarget.environment_id;
    const scoped = load(`${sessionKey}:${envId}`);
    if (scoped) return scoped.native_session_id;
    const legacy = loadPersistedNativeCursor(coordinator?.store, principal, sessionKey);
    if (legacy) return (!legacy.environment_id || legacy.environment_id === envId) ? legacy.native_session_id : undefined;
    if (envs.has(sessionKey) && envs.get(sessionKey) !== envId) return undefined;
    return nativeSessions.get(sessionKey);
  };
  const record = (sessionKey, nativeId, orderSeq, runId, envId) => {
    if (typeof nativeId !== 'string' || !nativeId) return;
    const cursorScopeKey = `${sessionKey}:${envId}`;
    const cur = load(cursorScopeKey);
    if (cur && cur.run_id && cur.run_id !== runId && cur.order_seq > orderSeq) return;
    const next = { native_session_id: nativeId, order_seq: orderSeq, run_id: runId, environment_id: envId };
    cursors.set(cursorScopeKey, next);
    nativeSessions.set(sessionKey, nativeId);
    envs.set(sessionKey, envId);
    savePersistedNativeCursor(coordinator?.store, principal, cursorScopeKey, next);
  };
  const clearBackend = (sessionId, prevBackend) => {
    const prevKey = `${sessionId}:${prevBackend}`;
    nativeSessions.delete(prevKey);
    envs.delete(prevKey);
    for (const k of [...cursors.keys()]) {
      if (k === prevKey || k.startsWith(`${prevKey}:`)) cursors.delete(k);
    }
    deletePersistedNativeCursor(coordinator?.store, principal, prevKey);
  };
  return { readContinuation, record, clearBackend };
}
