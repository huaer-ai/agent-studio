// Durable monotonic native-session continuation cursor, active-backend epoch, retry binding & interrupt helpers.
import { StudioError, requireThat } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { hasDurableStore, loadDispatchOp, loadVerifiedRunBinding } from '../router/agent-run-bindings.mjs';
import { buildAbortedFinish, buildAbortUnconfirmedFinish, buildProviderErrorFinish, withControlReceiptWarning } from './dsh-llm-bridge-format.mjs';

const NATIVE_CURSOR_PREFIX = 'agent_bridge_native_cursor:';
const ACTIVE_BACKEND_PREFIX = 'agent_bridge_active_backend:';
function extractBackendFromRest(rest) {
  if (!rest) return '';
  if (rest.startsWith('harness:')) { const i = rest.indexOf(':', 8); return i >= 0 ? rest.slice(0, i) : rest; }
  const i = rest.indexOf(':');
  return i >= 0 ? rest.slice(0, i) : rest;
}

const SUB_ROUTE_PREFIX_RE = /^(?:subscription|__sub_(?:claude-code|codex|agy)(?:__[a-z0-9][a-z0-9_-]{0,31})?)\//;
export function resolveEffectiveTurnModel(sessionDefaults, sessionId, backend, options) {
  const defaults = sessionDefaults?.get?.(sessionId);
  const sameBackend = Boolean(defaults && defaults.backend === backend && defaults.model);
  const optModel = typeof options?.model === 'string' ? options.model.trim() : '';
  const optEffort = typeof options?.reasoningEffort === 'string' ? options.reasoningEffort.trim() : '';
  if (sameBackend && defaults.dsh_synced === true && ((optModel && optModel !== defaults.model) || (optEffort && optEffort !== (defaults.reasoning_effort ?? '')))) {
    const nextModel = optModel || defaults.model;
    sessionDefaults.set(sessionId, { ...defaults, model: nextModel, reasoning_effort: optEffort || undefined, dsh_synced: true });
    return { rawModel: nextModel, effectiveEffort: optEffort };
  }
  const rawModel = sameBackend ? defaults.model : (options?.model ?? '');
  const rawEffort = (defaults?.backend === backend && (Boolean(defaults.model) || defaults.reasoning_effort !== undefined))
    ? (defaults.reasoning_effort ?? '')
    : (options?.reasoningEffort ?? '');
  return { rawModel, effectiveEffort: typeof rawEffort === 'string' ? rawEffort.trim() : '' };
}

export function resolveSubscriptionModelDispatch(rawModel, backend, envTarget) {
  let effectiveModel = typeof rawModel === 'string' ? rawModel.trim() : '';
  const profileEnv = envTarget.kind !== 'sandbox' && typeof envTarget.backendEnv === 'function' ? envTarget.backendEnv(backend) : null;
  let dispatchEnv = (profileEnv || envTarget.env) ? { ...(profileEnv ?? {}), ...(envTarget.env ?? {}) } : undefined;
  const isSubscription = SUB_ROUTE_PREFIX_RE.test(effectiveModel);
  if (isSubscription) {
    const canSandbox = (envTarget.sandbox_subscription_proxy === true && (backend === 'claude-code' || backend === 'codex'))
      || (envTarget.agy_sandbox_token_support === true && backend === 'agy');
    if (envTarget.kind === 'sandbox') {
      const reason = backend === 'agy'
        ? 'agy sandbox short-lived token requires upgraded Go Host Daemon (agy_sandbox_token_support) and cluster-synced Antigravity login'
        : (backend !== 'claude-code' && backend !== 'codex')
          ? `${backend} subscription uses host credentials and only runs on bare-host workspaces`
          : 'subscription login runs on bare-host workspaces directly; for --network none sandboxes, upgrade the Go Host Daemon (subscription_proxy_support) or use a synced DSH model route';
      requireThat(canSandbox, 'subscription-sandbox-unsupported', reason);
    } else if (backend !== 'claude-code' && backend !== 'codex' && !(backend === 'agy' && envTarget.agy_sandbox_token_support === true)) {
      effectiveModel = effectiveModel.replace(/^subscription\//, '');
    } else {
      const authEnv = typeof envTarget.subscriptionEnv === 'function' ? envTarget.subscriptionEnv(backend) : null;
      if (authEnv && Object.keys(authEnv).length > 0) dispatchEnv = { ...(dispatchEnv ?? {}), ...authEnv };
    }
  }
  return { effectiveModel, dispatchEnv, isSubscription };
}

const cursorKey = (principal, sessionKey) => `${NATIVE_CURSOR_PREFIX}${principal}:${sessionKey}`;
const activeBackendKey = (principal, sessionId) => `${ACTIVE_BACKEND_PREFIX}${principal}:${sessionId}`;
// Exact binary (ASCII case-sensitive, wildcard-free) range bounds for `key = base` OR `key` starts with `base:` (':'=0x3a, ';'=0x3b).
const prefixBounds = base => [base, `${base}:`, `${base};`];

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
  } catch (err) { console.warn('dsh-llm-bridge corrupt native cursor ignored', err); return null; }
}
function parseActiveBackend(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const rec = JSON.parse(raw);
    if (!rec || typeof rec !== 'object' || typeof rec.backend !== 'string' || !rec.backend) return null;
    const order_seq = typeof rec.order_seq === 'number' && Number.isFinite(rec.order_seq) ? rec.order_seq : 0;
    const backend_since_seq = typeof rec.backend_since_seq === 'number' && Number.isFinite(rec.backend_since_seq) ? rec.backend_since_seq : order_seq;
    return { backend: rec.backend, order_seq, backend_since_seq, run_id: typeof rec.run_id === 'string' ? rec.run_id : '' };
  } catch (err) { console.warn('dsh-llm-bridge corrupt active backend ignored', err); return null; }
}

const isSupersededByActive = (active, backend, orderSeq) => Boolean(
  active && ((active.backend !== backend && active.order_seq > orderSeq)
    || (active.backend === backend && active.backend_since_seq > orderSeq)),
);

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

export function loadPersistedActiveBackend(store, principal, sessionId) {
  if (!hasDurableStore(store)) return null;
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(activeBackendKey(principal, sessionId));
    return parseActiveBackend(row?.value);
  } catch (err) {
    console.warn('dsh-llm-bridge load active backend failed', err);
    return null;
  }
}

function findLatestCursorBackendDb(db, principal, sessionId) {
  let bestBackend = null, bestSeq = -1;
  const [, lo, hi] = prefixBounds(cursorKey(principal, sessionId));
  for (const row of db.prepare('SELECT key, value FROM deployment WHERE key>=? AND key<?').all(lo, hi)) {
    const rec = parseCursor(row?.value), b = extractBackendFromRest(String(row?.key ?? '').slice(lo.length));
    if (rec && b && rec.order_seq > bestSeq) { bestSeq = rec.order_seq; bestBackend = b; }
  }
  return bestBackend ? { backend: bestBackend, order_seq: bestSeq } : null;
}

function deleteOtherBackendCursorsDb(db, principal, sessionId, activeBackend) {
  const [, lo, hi] = prefixBounds(cursorKey(principal, sessionId));
  const del = db.prepare('DELETE FROM deployment WHERE key=?');
  for (const row of db.prepare('SELECT key FROM deployment WHERE key>=? AND key<?').all(lo, hi)) {
    const b = extractBackendFromRest(String(row?.key ?? '').slice(lo.length));
    if (b && b !== activeBackend) del.run(row.key);
  }
}

/**
 * Atomically advance the session's persisted active backend only for newer dispatches (never old replays)
 * and invalidate prior backends' persisted cursors inside the same SQLite transaction (#4817094529, #4817094531).
 */
export function advancePersistedActiveBackend(store, principal, sessionId, backend, orderSeq, runId, minBackendSinceSeq = 0) {
  if (!hasDurableStore(store)) return null;
  const actKey = activeBackendKey(principal, sessionId);
  const runTx = typeof store.transaction === 'function' ? fn => store.transaction(fn) : fn => fn();
  try {
    return runTx(() => {
      const cur = parseActiveBackend(store.db.prepare('SELECT value FROM deployment WHERE key=?').get(actKey)?.value);
      if (cur && cur.order_seq > orderSeq) return { switched: false, active: cur };
      if (!cur) {
        const latest = findLatestCursorBackendDb(store.db, principal, sessionId);
        if (latest && latest.order_seq > orderSeq) {
          if (latest.backend !== backend) return { switched: false, active: null };
          const seeded = { backend, order_seq: latest.order_seq, backend_since_seq: minBackendSinceSeq, run_id: '' };
          store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(actKey, JSON.stringify(seeded));
          return { switched: false, active: seeded };
        }
        const switched = Boolean(latest && latest.backend !== backend);
        const since = switched ? Math.max(orderSeq, minBackendSinceSeq) : minBackendSinceSeq;
        const next = { backend, order_seq: orderSeq, backend_since_seq: since, run_id: runId };
        store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(actKey, JSON.stringify(next));
        if (switched || minBackendSinceSeq > 0) deleteOtherBackendCursorsDb(store.db, principal, sessionId, backend);
        return { switched: switched || minBackendSinceSeq > 0, active: next };
      }
      const switched = cur.backend !== backend;
      const epochAdvanced = minBackendSinceSeq > cur.backend_since_seq;
      const next = {
        backend,
        order_seq: Math.max(cur.order_seq, orderSeq),
        backend_since_seq: switched ? Math.max(orderSeq, minBackendSinceSeq) : Math.max(cur.backend_since_seq, minBackendSinceSeq),
        run_id: runId,
      };
      store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(actKey, JSON.stringify(next));
      if (switched || epochAdvanced) deleteOtherBackendCursorsDb(store.db, principal, sessionId, backend);
      return { switched: switched || epochAdvanced, active: next };
    });
  } catch (err) {
    console.warn('dsh-llm-bridge advance active backend failed', err);
    return null;
  }
}

/**
 * Atomically persist the env-scoped continuation cursor while comparing against (and migrating) any matching
 * legacy unscoped cursor for the same environment and enforcing active-backend epoch bounds (#4817094534).
 */
export function savePersistedNativeCursor(store, principal, sessionId, backend, envId, next) {
  if (!hasDurableStore(store) || !next?.native_session_id) return { saved: false, current: null, superseded: false, persistError: null };
  const sessionKey = `${sessionId}:${backend}`;
  const scopedKey = cursorKey(principal, `${sessionKey}:${envId}`);
  const legacyKey = cursorKey(principal, sessionKey);
  const actKey = activeBackendKey(principal, sessionId);
  const runTx = typeof store.transaction === 'function' ? fn => store.transaction(fn) : fn => fn();
  try {
    return runTx(() => {
      const active = parseActiveBackend(store.db.prepare('SELECT value FROM deployment WHERE key=?').get(actKey)?.value);
      if (isSupersededByActive(active, backend, next.order_seq)) return { saved: false, current: null, superseded: true, persistError: null };
      const existingScoped = parseCursor(store.db.prepare('SELECT value FROM deployment WHERE key=?').get(scopedKey)?.value);
      const existingLegacy = parseCursor(store.db.prepare('SELECT value FROM deployment WHERE key=?').get(legacyKey)?.value);
      const legacyMatchesEnv = Boolean(existingLegacy && (!existingLegacy.environment_id || existingLegacy.environment_id === envId));
      let baseline = existingScoped;
      if (legacyMatchesEnv && (!baseline || existingLegacy.order_seq > baseline.order_seq)) baseline = existingLegacy;
      if (baseline && baseline.run_id && baseline.run_id !== next.run_id && baseline.order_seq > next.order_seq) {
        if (!existingScoped && legacyMatchesEnv) {
          const migrated = { ...existingLegacy, environment_id: existingLegacy.environment_id || envId };
          store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(scopedKey, JSON.stringify(migrated));
          if (existingLegacy.environment_id === envId) store.db.prepare('DELETE FROM deployment WHERE key=?').run(legacyKey);
          return { saved: false, current: migrated, superseded: false, persistError: null };
        }
        return { saved: false, current: baseline, superseded: false, persistError: null };
      }
      store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(scopedKey, JSON.stringify(next));
      if (legacyMatchesEnv && existingLegacy.environment_id === envId) store.db.prepare('DELETE FROM deployment WHERE key=?').run(legacyKey);
      return { saved: true, current: next, superseded: false, persistError: null };
    });
  } catch (err) {
    console.warn('dsh-llm-bridge persist native cursor failed', err);
    return { saved: false, current: null, superseded: false, persistError: err };
  }
}

export function deletePersistedNativeCursor(store, principal, sessionKey) {
  if (!hasDurableStore(store)) return;
  try {
    const [base, lo, hi] = prefixBounds(cursorKey(principal, sessionKey));
    store.db.prepare('DELETE FROM deployment WHERE key=? OR (key>=? AND key<?)').run(base, lo, hi);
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
 * Per-(session, backend, environment) monotonic native-session continuation cursor & active-backend tracker
 * backed by SQLite `deployment` while keeping `nativeSessions` mirror in sync for inspection.
 */
export function createNativeCursorTracker({ coordinator, principal, nativeSessions }) {
  const cursors = new Map();
  const envs = new Map();
  const activeBackends = new Map();
  const pendingActiveWrites = new Map();
  const pendingCursorWrites = new Map();
  const setMemCursor = (sessionKey, scopeKey, rec, envId) => {
    cursors.set(scopeKey, rec); nativeSessions.set(sessionKey, rec.native_session_id); envs.set(sessionKey, envId);
  };
  const clearBackendMem = (sessionId, prevBackend) => {
    const prevKey = `${sessionId}:${prevBackend}`;
    nativeSessions.delete(prevKey); envs.delete(prevKey);
    for (const k of [...cursors.keys()]) { if (k === prevKey || k.startsWith(`${prevKey}:`)) cursors.delete(k); }
    for (const k of [...pendingCursorWrites.keys()]) { if (k === prevKey || k.startsWith(`${prevKey}:`)) pendingCursorWrites.delete(k); }
  };
  const clearOtherBackendsMem = (sessionId, keepBackend) => {
    const pfx = `${sessionId}:`;
    const dropFrom = map => { for (const k of [...map.keys()]) { if (k.startsWith(pfx) && extractBackendFromRest(k.slice(pfx.length)) !== keepBackend) map.delete(k); } };
    dropFrom(nativeSessions); dropFrom(envs); dropFrom(cursors); dropFrom(pendingCursorWrites);
  };
  const flushPending = () => {
    if (!hasDurableStore(coordinator?.store)) return;
    for (const [sid, p] of [...pendingActiveWrites]) {
      const res = advancePersistedActiveBackend(coordinator.store, principal, sid, p.backend, p.orderSeq, p.runId, p.backendSinceSeq ?? 0);
      if (res) {
        pendingActiveWrites.delete(sid);
        if (res.active) activeBackends.set(sid, res.active);
        if (res.switched) clearOtherBackendsMem(sid, p.backend);
      }
    }
    for (const [scopeKey, p] of [...pendingCursorWrites]) {
      const res = savePersistedNativeCursor(coordinator.store, principal, p.sessionId, p.backend, p.envId, p.next);
      if (res.persistError) continue;
      pendingCursorWrites.delete(scopeKey);
      if (res.current) setMemCursor(`${p.sessionId}:${p.backend}`, scopeKey, res.current, p.envId);
    }
  };
  const loadActive = sessionId => {
    const persisted = loadPersistedActiveBackend(coordinator?.store, principal, sessionId);
    const mem = activeBackends.get(sessionId) ?? null;
    if (persisted && (!mem || persisted.order_seq > mem.order_seq)) { activeBackends.set(sessionId, persisted); return persisted; }
    return mem;
  };
  const loadCursor = (sessionKey, envId) => {
    const scopeKey = `${sessionKey}:${envId}`;
    let best = cursors.get(scopeKey) ?? null;
    const persistedScoped = loadPersistedNativeCursor(coordinator?.store, principal, scopeKey);
    if (persistedScoped && (!best || persistedScoped.order_seq > best.order_seq)) best = persistedScoped;
    const persistedLegacy = loadPersistedNativeCursor(coordinator?.store, principal, sessionKey);
    if (persistedLegacy && (!persistedLegacy.environment_id || persistedLegacy.environment_id === envId) && (!best || persistedLegacy.order_seq > best.order_seq)) best = persistedLegacy;
    if (best) cursors.set(scopeKey, best);
    return best;
  };
  const advanceActiveBackend = (sessionId, backend, orderSeq, runId) => {
    flushPending();
    const memCur = activeBackends.get(sessionId) ?? null;
    const queued = pendingActiveWrites.get(sessionId) ?? null;
    if ((memCur && memCur.order_seq > orderSeq) || (queued && queued.orderSeq > orderSeq)) {
      return { switched: false, active: memCur };
    }
    if (hasDurableStore(coordinator?.store)) {
      const minSince = queued ? (queued.backendSinceSeq ?? 0) : 0;
      const res = advancePersistedActiveBackend(coordinator.store, principal, sessionId, backend, orderSeq, runId, minSince);
      if (res) {
        pendingActiveWrites.delete(sessionId);
        if (res.active) activeBackends.set(sessionId, res.active);
        if (res.switched) clearOtherBackendsMem(sessionId, backend);
        return res;
      }
    }
    let switched, next;
    if (!memCur) {
      let bestBackend = null;
      let bestSeq = -1;
      const pfx = `${sessionId}:`;
      for (const [k, rec] of cursors) {
        if (!k.startsWith(pfx) || rec.order_seq <= bestSeq) continue;
        const b = extractBackendFromRest(k.slice(pfx.length));
        if (b) { bestSeq = rec.order_seq; bestBackend = b; }
      }
      if (bestBackend && bestSeq > orderSeq) {
        if (bestBackend !== backend) return { switched: false, active: null };
        next = { backend, order_seq: bestSeq, backend_since_seq: 0, run_id: '' };
        activeBackends.set(sessionId, next);
        return { switched: false, active: next };
      }
      switched = Boolean(bestBackend && bestBackend !== backend);
      next = { backend, order_seq: orderSeq, backend_since_seq: switched ? orderSeq : 0, run_id: runId };
    } else {
      switched = memCur.backend !== backend;
      next = { backend, order_seq: Math.max(memCur.order_seq, orderSeq), backend_since_seq: switched ? orderSeq : memCur.backend_since_seq, run_id: runId };
    }
    activeBackends.set(sessionId, next);
    if (switched) clearOtherBackendsMem(sessionId, backend);
    if (hasDurableStore(coordinator?.store) && (!queued || next.order_seq >= queued.orderSeq)) {
      pendingActiveWrites.set(sessionId, { backend: next.backend, orderSeq: next.order_seq, backendSinceSeq: next.backend_since_seq, runId: next.run_id });
    }
    return { switched, active: next };
  };
  const readContinuation = (sessionId, backend, envTarget) => {
    flushPending();
    if (envTarget.native_session_id) return envTarget.native_session_id;
    const sessionKey = `${sessionId}:${backend}`;
    const envId = envTarget.environment_id;
    const active = loadActive(sessionId);
    const cursor = loadCursor(sessionKey, envId);
    if (cursor) return isSupersededByActive(active, backend, cursor.order_seq) ? undefined : cursor.native_session_id;
    if (active && active.backend !== backend) return undefined;
    if (envs.has(sessionKey) && envs.get(sessionKey) !== envId) return undefined;
    return nativeSessions.get(sessionKey);
  };
  const record = (sessionId, backend, nativeId, orderSeq, runId, envId) => {
    if (typeof nativeId !== 'string' || !nativeId) return;
    flushPending();
    if (isSupersededByActive(activeBackends.get(sessionId), backend, orderSeq)) return;
    const sessionKey = `${sessionId}:${backend}`;
    const scopeKey = `${sessionKey}:${envId}`;
    const next = { native_session_id: nativeId, order_seq: orderSeq, run_id: runId, environment_id: envId };
    if (hasDurableStore(coordinator?.store)) {
      const res = savePersistedNativeCursor(coordinator.store, principal, sessionId, backend, envId, next);
      if (res.superseded) return;
      if (res.saved) { pendingCursorWrites.delete(scopeKey); setMemCursor(sessionKey, scopeKey, next, envId); return; }
      if (res.current) { pendingCursorWrites.delete(scopeKey); setMemCursor(sessionKey, scopeKey, res.current, envId); return; }
      if (res.persistError) {
        if (isSupersededByActive(loadActive(sessionId), backend, orderSeq)) return;
        const cur = loadCursor(sessionKey, envId);
        if (cur && cur.run_id && cur.run_id !== runId && cur.order_seq > orderSeq) return;
        const q = pendingCursorWrites.get(scopeKey);
        if (q && q.next.run_id && q.next.run_id !== runId && q.next.order_seq > orderSeq) return;
        setMemCursor(sessionKey, scopeKey, next, envId);
        pendingCursorWrites.set(scopeKey, { sessionId, backend, envId, next });
      }
      return;
    }
    const cur = cursors.get(scopeKey);
    if (cur && cur.run_id && cur.run_id !== runId && cur.order_seq > orderSeq) return;
    setMemCursor(sessionKey, scopeKey, next, envId);
  };
  const clearBackend = (sessionId, prevBackend) => {
    clearBackendMem(sessionId, prevBackend);
    deletePersistedNativeCursor(coordinator?.store, principal, `${sessionId}:${prevBackend}`);
  };
  return { advanceActiveBackend, readContinuation, record, clearBackend };
}
