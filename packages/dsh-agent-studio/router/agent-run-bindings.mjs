// Durable run-ownership bindings, idempotency payload fingerprints, replay range & metadata helpers for AgentRunCoordinator.
import { AgentBackend, EnvironmentState } from '../store.mjs';

const VALID_BACKENDS = new Set(Object.values(AgentBackend));
const UNCERTAIN_START_CODES = new Set(['daemon-disconnected', 'daemon-timeout', 'daemon-closed', 'daemon-unreachable', 'cancelled']);
const RUN_BINDING_PREFIX = 'agent_run_binding:';
const FALLBACK_BINDINGS = new WeakMap();

export const normalizeBackend = value => value === 'claude' ? AgentBackend.claudeCode : value;
export const isValidBackend = value => VALID_BACKENDS.has(normalizeBackend(value));
export const isRunNotFoundRpcError = err => err?.code === 'daemon-rpc-error' && String(err?.message ?? '').includes('run-not-found');
export const isUncertainPostSendError = err => UNCERTAIN_START_CODES.has(err?.code) && err?.unsent !== true;
export const sortEventsBySeq = events => [...(events ?? [])].sort((a, b) => (typeof a?.seq === 'number' ? a.seq : 0) - (typeof b?.seq === 'number' ? b.seq : 0));

export const controlFingerprint = ({ run_id, command, text, eof, approval_id, decision, reason, force }) => JSON.stringify({
  run_id, command, ...(command === 'input' ? { text, eof: eof === true } : {}),
  ...(command === 'approve' ? { approval_id, decision, reason: reason ?? '' } : {}),
  ...(command === 'interrupt' ? { force: force === true } : {}),
});

export const dispatchFingerprint = ({ environment_id, session_id, backend, model, reasoning_effort, prompt, argv, native_session_id, env }) => JSON.stringify({
  environment_id, session_id, backend, model, reasoning_effort, prompt: prompt ?? '', argv: argv ?? null,
  native_session_id: native_session_id ?? '', env: env ? Object.entries(env).sort(([a], [b]) => a.localeCompare(b)) : null,
});

/** Determine whether the caller's requested seq range (> reqFromSeq) actually lost events, independent of shared-cursor widening. */
export function isRangeTruncated(attached, reqFromSeq, wireFromSeq) {
  if (attached?.truncated !== true) return false;
  if (reqFromSeq <= wireFromSeq) return true;
  const seqs = (attached.events ?? []).map(e => e?.seq).filter(s => typeof s === 'number' && s > 0);
  if (seqs.length > 0) return Math.min(...seqs) > reqFromSeq + 1;
  return typeof attached.last_seq === 'number' ? reqFromSeq < attached.last_seq : true;
}

/** Merge version-bounded snapshot summary fields (native_session_id, model on truncation, exit_code, error) into an AgentRun. */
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

/** Apply initial startAgent summary metadata onto an AgentRun respecting monotonic model_seq / native_session_seq. */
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

/** Apply intra-backend switchModel confirmation metadata onto an AgentRun respecting monotonic model_seq. */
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

/** Durably bind (principal, environment_id, session_id, run_id) before startAgent so central restarts can safely rehydrate surviving runs (I11). */
export function saveRunBinding(store, principal, run) {
  const record = {
    run_id: run.id, principal_id: principal, environment_id: run.environment_id,
    session_id: run.session_id, backend: run.backend, model: run.model ?? '',
    reasoning_effort: run.reasoning_effort ?? '', native_session_id: run.native_session_id ?? '',
    created_at: run.created_at,
  };
  if (typeof store?.db?.prepare === 'function') {
    store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)')
      .run(`${RUN_BINDING_PREFIX}${run.id}`, JSON.stringify(record));
    return;
  }
  if (store && typeof store === 'object') {
    let map = FALLBACK_BINDINGS.get(store);
    if (!map) { map = new Map(); FALLBACK_BINDINGS.set(store, map); }
    map.set(run.id, record);
  }
}

/** Remove an unsubmitted run binding when startAgent failed strictly before writing to the transport. */
export function deleteRunBinding(store, run_id) {
  if (typeof store?.db?.prepare === 'function') {
    store.db.prepare('DELETE FROM deployment WHERE key=?').run(`${RUN_BINDING_PREFIX}${run_id}`);
    return;
  }
  if (store && typeof store === 'object') FALLBACK_BINDINGS.get(store)?.delete(run_id);
}

/** Load and verify the persisted (owner, environment, session, run_id) binding; never grants unbound daemon runs. */
export function loadVerifiedRunBinding(store, run_id, environment_id) {
  if (typeof run_id !== 'string' || !run_id || typeof environment_id !== 'string' || !environment_id) return null;
  let record = null;
  const hasDb = typeof store?.db?.prepare === 'function';
  if (hasDb) {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(`${RUN_BINDING_PREFIX}${run_id}`);
    if (row?.value) {
      try { record = JSON.parse(row.value); } catch (err) { console.warn('corrupt agent_run_binding row ignored', err); return null; }
    } else {
      const aud = store.db.prepare("SELECT principal_id, details_json, created_at FROM audit_events WHERE action='agent.dispatch' AND resource_id=? ORDER BY rowid DESC LIMIT 1").get(run_id);
      if (aud) {
        try {
          const d = JSON.parse(aud.details_json ?? '{}');
          record = {
            run_id, principal_id: aud.principal_id, environment_id: d.environment_id,
            session_id: d.session_id, backend: d.backend, model: d.model ?? '',
            reasoning_effort: d.reasoning_effort ?? '', native_session_id: d.native_session_id ?? '',
            created_at: aud.created_at,
          };
        } catch (err) {
          console.warn('corrupt agent.dispatch audit row ignored', err);
          return null;
        }
      }
    }
  } else if (store && typeof store === 'object') {
    record = FALLBACK_BINDINGS.get(store)?.get(run_id) ?? null;
  }

  if (!record || typeof record !== 'object') return null;
  if (record.run_id && record.run_id !== run_id) return null;
  if (typeof record.principal_id !== 'string' || !record.principal_id) return null;
  if (record.environment_id !== environment_id) return null;
  if (typeof record.session_id !== 'string' || !record.session_id) return null;
  const backend = normalizeBackend(record.backend);
  if (!VALID_BACKENDS.has(backend)) return null;

  if (hasDb) {
    const ws = store.db.prepare('SELECT principal_id, state FROM workspaces WHERE workspace_id=?').get(environment_id);
    if (ws && (ws.principal_id !== record.principal_id || ws.state === EnvironmentState.removed)) return null;
  }
  return { ...record, backend };
}
