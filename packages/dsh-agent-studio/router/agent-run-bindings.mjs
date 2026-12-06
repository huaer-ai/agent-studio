// Durable run-ownership bindings & atomic conditional-claim dispatch/control idempotency with keyed HMAC-SHA256 digests.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { EnvironmentState, StudioError, requireThat } from '../store.mjs';
import { compareRunOrder, isValidBackend, makeReceiptPersistError, normalizeBackend } from './agent-run-helpers.mjs';

const RUN_BINDING_PREFIX = 'agent_run_binding:';
const DISPATCH_OP_PREFIX = 'agent_dispatch_op:';
const CONTROL_OP_PREFIX = 'agent_control_op:';
const DISPATCH_SEQ_KEY = 'agent_run_dispatch_seq';
const FP_HMAC_KEY = 'agent_fp_hmac_key';
const HMAC_PREFIX = 'hmac-sha256:';
const FALLBACK_STATE = new WeakMap();

const fallbackFor = store => {
  if (!store || typeof store !== 'object') return null;
  let st = FALLBACK_STATE.get(store);
  if (!st) { st = { bindings: new Map(), dispatchOps: new Map(), controlOps: new Map(), nextDispatchSeq: 0, hmacKey: null }; FALLBACK_STATE.set(store, st); }
  return st;
};
const hasDb = store => typeof store?.db?.prepare === 'function';
const runInTx = (store, fn) => typeof store?.transaction === 'function' ? store.transaction(fn) : fn();

function readHmacKey(store) {
  if (hasDb(store)) return store.db.prepare('SELECT value FROM deployment WHERE key=?').get(FP_HMAC_KEY)?.value ?? null;
  return fallbackFor(store)?.hmacKey ?? null;
}
function ensureHmacKey(store) {
  if (hasDb(store)) {
    let key = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(FP_HMAC_KEY)?.value;
    if (!key) {
      store.db.prepare('INSERT OR IGNORE INTO deployment(key,value) VALUES(?,?)').run(FP_HMAC_KEY, randomBytes(32).toString('hex'));
      key = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(FP_HMAC_KEY)?.value;
    }
    return key;
  }
  const st = fallbackFor(store);
  if (!st) return randomBytes(32).toString('hex');
  if (!st.hmacKey) st.hmacKey = randomBytes(32).toString('hex');
  return st.hmacKey;
}
export function digestFingerprint(store, canonicalJson) {
  return `${HMAC_PREFIX}${createHmac('sha256', ensureHmacKey(store)).update(canonicalJson).digest('hex')}`;
}
/** Verify a stored fingerprint (keyed HMAC-SHA256 digest or legacy plaintext JSON) against the current canonical request. */
export function fingerprintMatches(store, storedFp, canonicalJson) {
  if (typeof storedFp !== 'string' || !storedFp) return false;
  if (!storedFp.startsWith(HMAC_PREFIX)) return storedFp === canonicalJson;
  const key = readHmacKey(store);
  if (!key) return false;
  const expected = `${HMAC_PREFIX}${createHmac('sha256', key).update(canonicalJson).digest('hex')}`;
  const a = Buffer.from(storedFp, 'utf8'), b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Atomically claim (principal, op_id) via conditional INSERT inside a single SQLite BEGIN IMMEDIATE transaction.
 * Only the single winning coordinator allocates dispatch_seq and writes binding+op; losers receive { claimed: false, existing }.
 */
export function claimDispatchRegistration(store, principal, op_id, rawFp, run) {
  const makeBinding = seq => ({
    run_id: run.id, principal_id: principal, environment_id: run.environment_id,
    session_id: run.session_id, backend: run.backend, model: run.model ?? '',
    reasoning_effort: run.reasoning_effort ?? '', native_session_id: run.native_session_id ?? '',
    dispatch_seq: seq, created_at: run.created_at, evicted: false,
  });
  if (hasDb(store)) {
    return runInTx(store, () => {
      const fp = digestFingerprint(store, rawFp);
      const opKey = `${DISPATCH_OP_PREFIX}${principal}:${op_id}`;
      const existingRow = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(opKey);
      if (existingRow?.value) {
        const existing = JSON.parse(existingRow.value);
        if (existing?.status === 'unsent') {
          const del = store.db.prepare('DELETE FROM deployment WHERE key=?');
          del.run(opKey);
          if (existing.run_id) del.run(`${RUN_BINDING_PREFIX}${existing.run_id}`);
        } else {
          return { claimed: false, existing };
        }
      }
      const opRecord = { op_id, principal_id: principal, fp, run_id: run.id, environment_id: run.environment_id, status: 'pending' };
      const ins = store.db.prepare('INSERT OR IGNORE INTO deployment(key,value) VALUES(?,?)').run(opKey, JSON.stringify(opRecord));
      if (ins.changes === 0) {
        const won = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(opKey);
        return { claimed: false, existing: won?.value ? JSON.parse(won.value) : null };
      }
      const cur = Number(store.db.prepare('SELECT value FROM deployment WHERE key=?').get(DISPATCH_SEQ_KEY)?.value ?? 0);
      const nextSeq = Number.isFinite(cur) && cur >= 0 ? cur + 1 : 1;
      const put = store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)');
      put.run(DISPATCH_SEQ_KEY, String(nextSeq));
      put.run(`${RUN_BINDING_PREFIX}${run.id}`, JSON.stringify(makeBinding(nextSeq)));
      return { claimed: true, dispatchSeq: nextSeq, fp };
    });
  }
  const st = fallbackFor(store);
  if (!st) return { claimed: true, dispatchSeq: 0, fp: rawFp };
  const fp = digestFingerprint(store, rawFp);
  const existing = st.dispatchOps.get(`${principal}:${op_id}`);
  if (existing && existing.status !== 'unsent') return { claimed: false, existing };
  if (existing?.run_id) st.bindings.delete(existing.run_id);
  st.nextDispatchSeq += 1;
  st.bindings.set(run.id, makeBinding(st.nextDispatchSeq));
  st.dispatchOps.set(`${principal}:${op_id}`, { op_id, principal_id: principal, fp, run_id: run.id, environment_id: run.environment_id, status: 'pending' });
  return { claimed: true, dispatchSeq: st.nextDispatchSeq, fp };
}

export function updateDispatchOp(store, principal, op_id, patch) {
  const key = `${DISPATCH_OP_PREFIX}${principal}:${op_id}`;
  if (hasDb(store)) {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(key);
    if (!row?.value) return;
    try {
      store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(key, JSON.stringify({ ...JSON.parse(row.value), ...patch }));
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
      if (run_id) del.run(`${RUN_BINDING_PREFIX}${run_id}`);
    });
    return;
  }
  const st = fallbackFor(store);
  st?.dispatchOps.delete(`${principal}:${op_id}`);
  if (run_id) st?.bindings.delete(run_id);
}
export function loadDispatchOp(store, principal, op_id) {
  if (hasDb(store)) {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(`${DISPATCH_OP_PREFIX}${principal}:${op_id}`);
    if (!row?.value) return null;
    try { return JSON.parse(row.value); } catch (err) { console.warn('corrupt agent_dispatch_op ignored', err); return null; }
  }
  return fallbackFor(store)?.dispatchOps.get(`${principal}:${op_id}`) ?? null;
}

/** Atomically claim a control op via conditional INSERT; returns { claimed: true, fp } or { claimed: false, existing }. */
export function claimControlOp(store, principal, op_id, { run_id, command, rawFp }) {
  if (hasDb(store)) {
    return runInTx(store, () => {
      const fp = digestFingerprint(store, rawFp);
      const key = `${CONTROL_OP_PREFIX}${principal}:${op_id}`;
      const existingRow = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(key);
      if (existingRow?.value) {
        const existing = JSON.parse(existingRow.value);
        if (existing?.status === 'unsent') store.db.prepare('DELETE FROM deployment WHERE key=?').run(key);
        else return { claimed: false, existing };
      }
      const record = { op_id, principal_id: principal, run_id, command, fp, status: 'pending' };
      const ins = store.db.prepare('INSERT OR IGNORE INTO deployment(key,value) VALUES(?,?)').run(key, JSON.stringify(record));
      if (ins.changes === 0) {
        const won = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(key);
        return { claimed: false, existing: won?.value ? JSON.parse(won.value) : null };
      }
      return { claimed: true, fp };
    });
  }
  const st = fallbackFor(store);
  const fp = digestFingerprint(store, rawFp);
  if (!st) return { claimed: true, fp };
  const existing = st.controlOps.get(`${principal}:${op_id}`);
  if (existing && existing.status !== 'unsent') return { claimed: false, existing };
  st.controlOps.set(`${principal}:${op_id}`, { op_id, principal_id: principal, run_id, command, fp, status: 'pending' });
  return { claimed: true, fp };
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

/** Resolve an existing control op (pre-reconcile or post-claim-loss): check HMAC/legacy fp, replay completed, block pending/uncertain input. */
export function resolveExistingControlOp({ store, principal, op_id, run_id, command, rawFp, persisted, liveRunView, controlOps, uncertainControls }) {
  if (!persisted) return null;
  if (persisted.status === 'unsent') { deleteControlOp(store, principal, op_id); return null; }
  requireThat(fingerprintMatches(store, persisted.fp, rawFp), 'idempotency-key-conflict', `op_id ${op_id} conflicts with ${persisted.status || 'persisted'} control request`);
  const opKey = `${principal}:${op_id}`;
  if (persisted.status === 'completed' && persisted.result) {
    const res = liveRunView ? { ...persisted.result, run: liveRunView } : { ...persisted.result };
    controlOps.set(opKey, { fp: persisted.fp, result: res });
    return res;
  }
  if (persisted.status === 'uncertain' || (persisted.status === 'pending' && command === 'input')) {
    const outErr = new StudioError('control-result-unknown', persisted.error_message || 'prior control input result unknown');
    outErr.run_id = run_id;
    // Cache permanently only for terminal 'uncertain'; 'pending' may still be committed by an overlapping coordinator!
    if (persisted.status === 'uncertain') uncertainControls.set(opKey, { fp: persisted.fp, error: outErr });
    throw outErr;
  }
  return null;
}
export function recordUncertainInputError({ store, principal, op_id, run_id, fp, err, uncertainControls }) {
  const outErr = new StudioError('control-result-unknown', err?.message ?? String(err));
  outErr.cause = err; outErr.run_id = run_id;
  uncertainControls.set(`${principal}:${op_id}`, { fp, error: outErr });
  try { saveControlOp(store, principal, op_id, { op_id, principal_id: principal, run_id, command: 'input', fp, status: 'uncertain', error_message: outErr.message }); }
  catch (pErr) { console.warn('saveControlOp uncertain failed', pErr); }
  return outErr;
}
/** Persist completed control receipt BEFORE promising replayable success; distinguishes daemon-confirmed from receipt-persisted. */
export function persistCompletedControlReceipt({ store, principal, op_id, run_id, command, fp, result, controlOps, uncertainControls }) {
  const opKey = `${principal}:${op_id}`;
  try {
    saveControlOp(store, principal, op_id, { op_id, principal_id: principal, run_id, command, fp, status: 'completed', result });
  } catch (pErr) {
    const outErr = makeReceiptPersistError(pErr, run_id);
    if (command === 'input') uncertainControls.set(opKey, { fp, error: outErr });
    throw outErr;
  }
  controlOps.set(opKey, { fp, result });
}
/** Compensate an unsent dispatch failure in SQLite; if DELETE fails, record a retryable cleanup entry + best-effort 'unsent' status. */
export function compensateUnsentDispatch({ store, principal, op_id, run_id, pendingUnsentCleanups }) {
  const opKey = `${principal}:${op_id}`;
  try { deleteDispatchRegistration(store, principal, op_id, run_id); }
  catch (delErr) {
    pendingUnsentCleanups.set(opKey, { run_id });
    try { updateDispatchOp(store, principal, op_id, { status: 'unsent' }); }
    catch (uErr) { console.warn('mark dispatch unsent failed', uErr); }
    throw delErr;
  }
}
/** Compensate an unsent/definite-reject control failure in SQLite; if DELETE fails, mark retryable cleanup + best-effort 'unsent'. */
export function compensateUnsentControl({ store, principal, op_id, run_id, command, fp, pendingUnsentControlCleanups }) {
  const opKey = `${principal}:${op_id}`;
  try { deleteControlOp(store, principal, op_id); }
  catch (delErr) {
    pendingUnsentControlCleanups.add(opKey);
    try { saveControlOp(store, principal, op_id, { op_id, principal_id: principal, run_id, command, fp, status: 'unsent' }); }
    catch (uErr) { console.warn('mark control unsent failed', uErr); }
    throw delErr;
  }
}

export function markRunBindingEvicted(store, run_id) {
  if (hasDb(store)) {
    const key = `${RUN_BINDING_PREFIX}${run_id}`;
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(key);
    if (!row?.value) return;
    try { store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(key, JSON.stringify({ ...JSON.parse(row.value), evicted: true })); }
    catch (err) { console.warn('markRunBindingEvicted failed', err); }
    return;
  }
  const prev = fallbackFor(store)?.bindings.get(run_id);
  if (prev) fallbackFor(store).bindings.set(run_id, { ...prev, evicted: true });
}

function verifyBindingRecord(store, record, run_id, environment_id) {
  if (!record || typeof record !== 'object' || (record.run_id && record.run_id !== run_id)) return null;
  if (typeof record.principal_id !== 'string' || !record.principal_id || record.environment_id !== environment_id) return null;
  if (typeof record.session_id !== 'string' || !record.session_id) return null;
  const backend = normalizeBackend(record.backend);
  if (!isValidBackend(backend)) return null;
  if (hasDb(store)) {
    const ws = store.db.prepare('SELECT principal_id, state FROM workspaces WHERE workspace_id=?').get(environment_id);
    if (ws && (ws.principal_id !== record.principal_id || ws.state === EnvironmentState.removed)) return null;
  }
  return { ...record, backend };
}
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
            run_id, principal_id: aud.principal_id, environment_id: d.environment_id, session_id: d.session_id,
            backend: d.backend, model: d.model ?? '', reasoning_effort: d.reasoning_effort ?? '',
            native_session_id: d.native_session_id ?? '', dispatch_seq: 0, created_at: aud.created_at, evicted: false,
          };
        } catch (err) { console.warn('corrupt agent.dispatch audit row ignored', err); return null; }
      }
    }
  } else {
    record = fallbackFor(store)?.bindings.get(run_id) ?? null;
  }
  return verifyBindingRecord(store, record, run_id, environment_id);
}
export function listVerifiedRunBindingsForEnv(store, environment_id) {
  if (typeof environment_id !== 'string' || !environment_id) return [];
  const raw = [];
  if (hasDb(store)) {
    for (const row of store.db.prepare('SELECT key, value FROM deployment WHERE key LIKE ?').all(`${RUN_BINDING_PREFIX}%`)) {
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
