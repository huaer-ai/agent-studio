// Durable run-ownership bindings, persisted dispatch/control idempotency records,
// monotonic dispatch ordering, replay range & metadata helpers for AgentRunCoordinator.
import { AgentBackend, EnvironmentState, StudioError, requireThat } from '../store.mjs';

const VALID_BACKENDS = new Set(Object.values(AgentBackend));
const UNCERTAIN_START_CODES = new Set(['daemon-disconnected', 'daemon-timeout', 'daemon-closed', 'daemon-unreachable', 'cancelled']);
const RUN_BINDING_PREFIX = 'agent_run_binding:';
const DISPATCH_OP_PREFIX = 'agent_dispatch_op:';
const CONTROL_OP_PREFIX = 'agent_control_op:';
const DISPATCH_SEQ_KEY = 'agent_run_dispatch_seq';
const FALLBACK_STATE = new WeakMap();

const fallbackFor = store => {
  if (!store || typeof store !== 'object') return null;
  let st = FALLBACK_STATE.get(store);
  if (!st) { st = { bindings: new Map(), dispatchOps: new Map(), controlOps: new Map(), nextDispatchSeq: 0 }; FALLBACK_STATE.set(store, st); }
  return st;
};
const hasDb = store => typeof store?.db?.prepare === 'function';
const runInTx = (store, fn) => typeof store?.transaction === 'function' ? store.transaction(fn) : fn();

export const normalizeBackend = value => value === 'claude' ? AgentBackend.claudeCode : value;
export const isValidBackend = value => VALID_BACKENDS.has(normalizeBackend(value));
export const isRunNotFoundRpcError = err => err?.code === 'daemon-rpc-error' && String(err?.message ?? '').includes('run-not-found');
export const isUncertainPostSendError = err => UNCERTAIN_START_CODES.has(err?.code) && err?.unsent !== true;
export const sortEventsBySeq = events => [...(events ?? [])].sort((a, b) => (typeof a?.seq === 'number' ? a.seq : 0) - (typeof b?.seq === 'number' ? b.seq : 0));

/** Deterministic oldest-to-newest total order across restarts (dispatch_seq, then created_at, then run_id tie-breaker). */
export function compareRunOrder(a, b) {
  const seqA = typeof a?.dispatch_seq === 'number' ? a.dispatch_seq : 0;
  const seqB = typeof b?.dispatch_seq === 'number' ? b.dispatch_seq : 0;
  if (seqA !== seqB) return seqA - seqB;
  const tsA = String(a?.created_at ?? '');
  const tsB = String(b?.created_at ?? '');
  if (tsA !== tsB) return tsA.localeCompare(tsB);
  return String(a?.id ?? a?.run_id ?? '').localeCompare(String(b?.id ?? b?.run_id ?? ''));
}

export const controlFingerprint = ({ run_id, command, text, eof, approval_id, decision, reason, force }) => JSON.stringify({
  run_id, command, ...(command === 'input' ? { text, eof: eof === true } : {}),
  ...(command === 'approve' ? { approval_id, decision, reason: reason ?? '' } : {}),
  ...(command === 'interrupt' ? { force: force === true } : {}),
});

export const dispatchFingerprint = ({ environment_id, session_id, backend, model, reasoning_effort, prompt, argv, native_session_id, env }) => JSON.stringify({
  environment_id, session_id, backend, model, reasoning_effort, prompt: prompt ?? '', argv: argv ?? null,
  native_session_id: native_session_id ?? '', env: env ? Object.entries(env).sort(([a], [b]) => a.localeCompare(b)) : null,
});

export function validateDispatchInput({ op_id, environment_id, session_id, backend }) {
  requireThat(typeof op_id === 'string' && op_id.length > 0 && op_id.length <= 200, 'invalid-input', 'op_id is required');
  const normBackend = normalizeBackend(backend);
  requireThat(VALID_BACKENDS.has(normBackend), 'invalid-backend', `unsupported backend: ${String(backend)}`);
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

export function recordUncertainInputError({ store, principal, op_id, run_id, fp, err, uncertainControls }) {
  const outErr = new StudioError('control-result-unknown', err?.message ?? String(err));
  outErr.cause = err; outErr.run_id = run_id;
  uncertainControls.set(`${principal}:${op_id}`, { fp, error: outErr });
  try { saveControlOp(store, principal, op_id, { op_id, principal_id: principal, run_id, command: 'input', fp, status: 'uncertain', error_message: outErr.message }); }
  catch (pErr) { console.warn('saveControlOp uncertain failed', pErr); }
  return outErr;
}

export function buildStartPayload({ run_id, environment_id, backend, resolved, argv, prompt, model, reasoning_effort, native_session_id, env }) {
  return {
    run_id, env_id: environment_id, backend, workdir: resolved.workdir,
    ...(resolved.container_id ? { container_id: resolved.container_id } : {}),
    ...(argv ? { argv } : {}), ...(prompt ? { prompt } : {}),
    ...(model ? { model } : {}), ...(reasoning_effort ? { reasoning_effort } : {}),
    ...(native_session_id ? { native_session_id } : {}), ...(env ? { env } : {}),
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

/** Atomically allocate monotonic dispatch_seq and persist both run binding and pending dispatch op BEFORE memory publish or startAgent. */
export function saveDispatchRegistration(store, principal, op_id, fp, run) {
  const makeBinding = seq => ({
    run_id: run.id, principal_id: principal, environment_id: run.environment_id,
    session_id: run.session_id, backend: run.backend, model: run.model ?? '',
    reasoning_effort: run.reasoning_effort ?? '', native_session_id: run.native_session_id ?? '',
    dispatch_seq: seq, created_at: run.created_at, evicted: false,
  });
  const opRecord = { op_id, principal_id: principal, fp, run_id: run.id, environment_id: run.environment_id, status: 'pending' };
  if (hasDb(store)) {
    return runInTx(store, () => {
      const cur = Number(store.db.prepare('SELECT value FROM deployment WHERE key=?').get(DISPATCH_SEQ_KEY)?.value ?? 0);
      const nextSeq = Number.isFinite(cur) && cur >= 0 ? cur + 1 : 1;
      const put = store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)');
      put.run(DISPATCH_SEQ_KEY, String(nextSeq));
      put.run(`${RUN_BINDING_PREFIX}${run.id}`, JSON.stringify(makeBinding(nextSeq)));
      put.run(`${DISPATCH_OP_PREFIX}${principal}:${op_id}`, JSON.stringify(opRecord));
      return nextSeq;
    });
  }
  const st = fallbackFor(store);
  if (!st) return 0;
  st.nextDispatchSeq += 1;
  st.bindings.set(run.id, makeBinding(st.nextDispatchSeq));
  st.dispatchOps.set(`${principal}:${op_id}`, opRecord);
  return st.nextDispatchSeq;
}

export function updateDispatchOp(store, principal, op_id, patch) {
  const key = `${DISPATCH_OP_PREFIX}${principal}:${op_id}`;
  if (hasDb(store)) {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(key);
    if (!row?.value) return;
    try {
      const next = { ...JSON.parse(row.value), ...patch };
      store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(key, JSON.stringify(next));
    } catch (err) { console.warn('updateDispatchOp failed', err); }
    return;
  }
  const st = fallbackFor(store);
  const prev = st?.dispatchOps.get(`${principal}:${op_id}`);
  if (prev) st.dispatchOps.set(`${principal}:${op_id}`, { ...prev, ...patch });
}

export function deleteDispatchRegistration(store, principal, op_id, run_id) {
  if (hasDb(store)) {
    runInTx(store, () => {
      const del = store.db.prepare('DELETE FROM deployment WHERE key=?');
      del.run(`${DISPATCH_OP_PREFIX}${principal}:${op_id}`);
      del.run(`${RUN_BINDING_PREFIX}${run_id}`);
    });
    return;
  }
  const st = fallbackFor(store);
  st?.dispatchOps.delete(`${principal}:${op_id}`);
  st?.bindings.delete(run_id);
}

export function loadDispatchOp(store, principal, op_id) {
  if (hasDb(store)) {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(`${DISPATCH_OP_PREFIX}${principal}:${op_id}`);
    if (!row?.value) return null;
    try { return JSON.parse(row.value); } catch (err) { console.warn('corrupt agent_dispatch_op ignored', err); return null; }
  }
  return fallbackFor(store)?.dispatchOps.get(`${principal}:${op_id}`) ?? null;
}

export function saveControlOp(store, principal, op_id, record) {
  if (hasDb(store)) {
    store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)')
      .run(`${CONTROL_OP_PREFIX}${principal}:${op_id}`, JSON.stringify(record));
    return;
  }
  fallbackFor(store)?.controlOps.set(`${principal}:${op_id}`, record);
}

export function deleteControlOp(store, principal, op_id) {
  if (hasDb(store)) {
    store.db.prepare('DELETE FROM deployment WHERE key=?').run(`${CONTROL_OP_PREFIX}${principal}:${op_id}`);
    return;
  }
  fallbackFor(store)?.controlOps.delete(`${principal}:${op_id}`);
}

export function loadControlOp(store, principal, op_id) {
  if (hasDb(store)) {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(`${CONTROL_OP_PREFIX}${principal}:${op_id}`);
    if (!row?.value) return null;
    try { return JSON.parse(row.value); } catch (err) { console.warn('corrupt agent_control_op ignored', err); return null; }
  }
  return fallbackFor(store)?.controlOps.get(`${principal}:${op_id}`) ?? null;
}

/** Resolve a persisted control op across central restarts: enforce payload fingerprint, replay completed, block uncertain/pending input. */
export function resolvePersistedControlOp({ store, principal, op_id, run_id, command, fp, runView, controlOps, uncertainControls }) {
  const persisted = loadControlOp(store, principal, op_id);
  if (!persisted) return null;
  requireThat(persisted.fp === fp, 'idempotency-key-conflict', `op_id ${op_id} conflicts with ${persisted.status || 'persisted'} control request`);
  const opKey = `${principal}:${op_id}`;
  if (persisted.status === 'completed' && persisted.result) {
    const res = { ...persisted.result, run: runView };
    controlOps.set(opKey, { fp, result: res });
    return res;
  }
  if (persisted.status === 'uncertain' || (persisted.status === 'pending' && command === 'input')) {
    const outErr = new StudioError('control-result-unknown', persisted.error_message || 'prior control input result unknown across restart');
    outErr.run_id = run_id;
    uncertainControls.set(opKey, { fp, error: outErr });
    throw outErr;
  }
  return null;
}

export function markRunBindingEvicted(store, run_id) {
  if (hasDb(store)) {
    const key = `${RUN_BINDING_PREFIX}${run_id}`;
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(key);
    if (!row?.value) return;
    try {
      const next = { ...JSON.parse(row.value), evicted: true };
      store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(key, JSON.stringify(next));
    } catch (err) { console.warn('markRunBindingEvicted failed', err); }
    return;
  }
  const prev = fallbackFor(store)?.bindings.get(run_id);
  if (prev) fallbackFor(store).bindings.set(run_id, { ...prev, evicted: true });
}

function verifyBindingRecord(store, record, run_id, environment_id) {
  if (!record || typeof record !== 'object') return null;
  if (record.run_id && record.run_id !== run_id) return null;
  if (typeof record.principal_id !== 'string' || !record.principal_id) return null;
  if (record.environment_id !== environment_id) return null;
  if (typeof record.session_id !== 'string' || !record.session_id) return null;
  const backend = normalizeBackend(record.backend);
  if (!VALID_BACKENDS.has(backend)) return null;
  if (hasDb(store)) {
    const ws = store.db.prepare('SELECT principal_id, state FROM workspaces WHERE workspace_id=?').get(environment_id);
    if (ws && (ws.principal_id !== record.principal_id || ws.state === EnvironmentState.removed)) return null;
  }
  return { ...record, backend };
}

/** Load and verify the persisted (owner, environment, session, run_id) binding; never grants unbound daemon runs. */
export function loadVerifiedRunBinding(store, run_id, environment_id) {
  if (typeof run_id !== 'string' || !run_id || typeof environment_id !== 'string' || !environment_id) return null;
  let record = null;
  if (hasDb(store)) {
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
            dispatch_seq: 0, created_at: aud.created_at, evicted: false,
          };
        } catch (err) { console.warn('corrupt agent.dispatch audit row ignored', err); return null; }
      }
    }
  } else {
    record = fallbackFor(store)?.bindings.get(run_id) ?? null;
  }
  return verifyBindingRecord(store, record, run_id, environment_id);
}

/** List all non-evicted verified durable run bindings for environment_id in deterministic dispatch order (for replay-only restart recovery). */
export function listVerifiedRunBindingsForEnv(store, environment_id) {
  if (typeof environment_id !== 'string' || !environment_id) return [];
  const raw = [];
  if (hasDb(store)) {
    const rows = store.db.prepare('SELECT key, value FROM deployment WHERE key LIKE ?').all(`${RUN_BINDING_PREFIX}%`);
    for (const row of rows) {
      try { raw.push({ id: row.key.slice(RUN_BINDING_PREFIX.length), rec: JSON.parse(row.value) }); }
      catch (err) { console.warn('corrupt agent_run_binding row skipped', err); }
    }
  } else {
    const map = fallbackFor(store)?.bindings;
    if (map) for (const [id, rec] of map) raw.push({ id, rec });
  }
  const verified = [];
  for (const { id, rec } of raw) {
    if (rec?.evicted === true) continue;
    const ok = verifyBindingRecord(store, rec, id, environment_id);
    if (ok) verified.push(ok);
  }
  return verified.sort(compareRunOrder);
}
