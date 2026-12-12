// Durable run-ownership bindings, atomic claim-scoped dispatch/control idempotency, interrupt leases, and HMAC migration.
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { EnvironmentState, StudioError, migrateLegacyOpFingerprintsDb, requireThat } from '../store.mjs';
import {
  CURRENT_HOST_BOOT, DEFAULT_INTERRUPT_LEASE_MS, compareRunOrder, isStaleInterruptPending, isStalePreSendControlPending,
  isValidBackend, makeDispatchReceiptPersistError, makeDispatchStatePersistError,
  makeReceiptPersistError, makeStatePersistError, normalizeBackend,
} from './agent-run-helpers.mjs';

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
export const hasDurableStore = store => typeof store?.db?.prepare === 'function';
const hasDb = hasDurableStore;
const runInTx = (store, fn) => typeof store?.transaction === 'function' ? store.transaction(fn) : fn();
const getDep = (store, key) => store.db.prepare('SELECT value FROM deployment WHERE key=?').get(key)?.value ?? null;
const putDep = (store, key, val) => store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(key, val);
const delDep = (store, key) => store.db.prepare('DELETE FROM deployment WHERE key=?').run(key);
const parseJson = (raw, label) => {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (err) { console.warn(`corrupt ${label} ignored (${err?.name ?? 'Error'})`); return null; }
};
const isLegacyFp = rec => Boolean(rec && typeof rec.fp === 'string' && rec.fp && !rec.fp.startsWith(HMAC_PREFIX));
const hmacHex = (key, canonicalJson) => `${HMAC_PREFIX}${createHmac('sha256', key).update(canonicalJson).digest('hex')}`;

function readHmacKey(store) { return hasDb(store) ? getDep(store, FP_HMAC_KEY) : (fallbackFor(store)?.hmacKey ?? null); }
function ensureHmacKey(store) {
  if (hasDb(store)) {
    let key = getDep(store, FP_HMAC_KEY);
    if (!key) { store.db.prepare('INSERT OR IGNORE INTO deployment(key,value) VALUES(?,?)').run(FP_HMAC_KEY, randomBytes(32).toString('hex')); key = getDep(store, FP_HMAC_KEY); }
    return key;
  }
  const st = fallbackFor(store);
  if (!st) return randomBytes(32).toString('hex');
  if (!st.hmacKey) st.hmacKey = randomBytes(32).toString('hex');
  return st.hmacKey;
}
export function digestFingerprint(store, canonicalJson) { return hmacHex(ensureHmacKey(store), canonicalJson); }
export function fingerprintMatches(store, storedFp, canonicalJson) {
  if (typeof storedFp !== 'string' || !storedFp) return false;
  if (!storedFp.startsWith(HMAC_PREFIX)) return storedFp === canonicalJson;
  const key = readHmacKey(store);
  if (!key) return false;
  const a = Buffer.from(storedFp, 'utf8'), b = Buffer.from(hmacHex(key, canonicalJson), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function migrateLegacyOpFingerprints(store) {
  if (hasDb(store)) return migrateLegacyOpFingerprintsDb(store.db);
  const st = fallbackFor(store);
  if (!st) return 0;
  let migrated = 0;
  for (const map of [st.dispatchOps, st.controlOps]) {
    for (const [k, rec] of map) if (isLegacyFp(rec)) { map.set(k, { ...rec, fp: digestFingerprint(store, rec.fp) }); migrated += 1; }
  }
  return migrated;
}

export function claimDispatchRegistration(store, principal, op_id, rawFp, run) {
  const claim_id = randomUUID();
  const makeBinding = seq => ({
    run_id: run.id, op_id, principal_id: principal, environment_id: run.environment_id,
    session_id: run.session_id, backend: run.backend, model: run.model ?? '',
    reasoning_effort: run.reasoning_effort ?? '', native_session_id: run.native_session_id ?? '',
    dispatch_seq: seq, created_at: run.created_at, evicted: false,
  });
  if (hasDb(store)) {
    return runInTx(store, () => {
      const fp = digestFingerprint(store, rawFp), opKey = `${DISPATCH_OP_PREFIX}${principal}:${op_id}`;
      const existing = parseJson(getDep(store, opKey), opKey);
      if (existing) {
        if (existing.status === 'unsent') { delDep(store, opKey); if (existing.run_id) delDep(store, `${RUN_BINDING_PREFIX}${existing.run_id}`); }
        else return { claimed: false, existing };
      }
      const opRecord = { op_id, claim_id, principal_id: principal, fp, run_id: run.id, environment_id: run.environment_id, status: 'pending' };
      const ins = store.db.prepare('INSERT OR IGNORE INTO deployment(key,value) VALUES(?,?)').run(opKey, JSON.stringify(opRecord));
      if (ins.changes === 0) return { claimed: false, existing: parseJson(getDep(store, opKey), opKey) };
      const cur = Number(getDep(store, DISPATCH_SEQ_KEY) ?? 0);
      const nextSeq = Number.isFinite(cur) && cur >= 0 ? cur + 1 : 1;
      putDep(store, DISPATCH_SEQ_KEY, String(nextSeq));
      putDep(store, `${RUN_BINDING_PREFIX}${run.id}`, JSON.stringify(makeBinding(nextSeq)));
      return { claimed: true, dispatchSeq: nextSeq, fp, claim_id };
    });
  }
  const st = fallbackFor(store);
  if (!st) return { claimed: true, dispatchSeq: 0, fp: rawFp, claim_id };
  const fp = digestFingerprint(store, rawFp), existing = st.dispatchOps.get(`${principal}:${op_id}`);
  if (existing && existing.status !== 'unsent') return { claimed: false, existing };
  if (existing?.run_id) st.bindings.delete(existing.run_id);
  st.nextDispatchSeq += 1;
  st.bindings.set(run.id, makeBinding(st.nextDispatchSeq));
  st.dispatchOps.set(`${principal}:${op_id}`, { op_id, claim_id, principal_id: principal, fp, run_id: run.id, environment_id: run.environment_id, status: 'pending' });
  return { claimed: true, dispatchSeq: st.nextDispatchSeq, fp, claim_id };
}

function writeDispatchOpClaim(store, principal, op_id, patch, expectedClaimId) {
  const key = `${DISPATCH_OP_PREFIX}${principal}:${op_id}`;
  if (hasDb(store)) {
    return runInTx(store, () => {
      const cur = parseJson(getDep(store, key), key);
      if (!cur || (expectedClaimId && cur.claim_id !== expectedClaimId)) return false;
      putDep(store, key, JSON.stringify({ ...cur, ...patch }));
      return true;
    });
  }
  const st = fallbackFor(store), prev = st?.dispatchOps.get(`${principal}:${op_id}`);
  if (!prev || (expectedClaimId && prev.claim_id !== expectedClaimId)) return false;
  st.dispatchOps.set(`${principal}:${op_id}`, { ...prev, ...patch });
  return true;
}
export function updateDispatchOp(store, principal, op_id, patch, expectedClaimId) {
  try { return writeDispatchOpClaim(store, principal, op_id, patch, expectedClaimId); }
  catch (err) { console.warn('updateDispatchOp failed', err); return false; }
}
export function persistFailedDispatchOp({ store, principal, op_id, run_id, claim_id, error_code, error_message, err, pendingDispatchTransitions }) {
  const patch = { status: 'failed', error_code, error_message, updated_at: Date.now() };
  try { writeDispatchOpClaim(store, principal, op_id, patch, claim_id); }
  catch (pErr) {
    pendingDispatchTransitions.set(`${principal}:${op_id}`, { run_id, claim_id, patch, makeError: e => makeDispatchStatePersistError(e, err, run_id) });
    throw makeDispatchStatePersistError(pErr, err, run_id);
  }
}
export function persistCompletedDispatchOp({ store, principal, op_id, run_id, claim_id, pendingDispatchTransitions }) {
  const patch = { status: 'completed', updated_at: Date.now() };
  try {
    const ok = writeDispatchOpClaim(store, principal, op_id, patch, claim_id);
    if (!ok && hasDb(store)) {
      const cur = loadDispatchOp(store, principal, op_id);
      if (!(cur?.status === 'completed' && cur.run_id === run_id)) throw makeDispatchReceiptPersistError(new StudioError('dispatch-claim-superseded', `op_id ${op_id} claim superseded`), run_id);
    }
  } catch (pErr) {
    if (pErr?.code === 'dispatch-receipt-persist-failed') throw pErr;
    pendingDispatchTransitions.set(`${principal}:${op_id}`, { run_id, claim_id, patch, makeError: e => makeDispatchReceiptPersistError(e, run_id) });
    throw makeDispatchReceiptPersistError(pErr, run_id);
  }
}
export function flushPendingDispatchTransition({ store, principal, op_id, pendingDispatchTransitions }) {
  const opKey = `${principal}:${op_id}`, pend = pendingDispatchTransitions.get(opKey);
  if (!pend) return;
  try { writeDispatchOpClaim(store, principal, op_id, pend.patch, pend.claim_id); pendingDispatchTransitions.delete(opKey); }
  catch (pErr) { throw pend.makeError(pErr); }
}
export function deleteDispatchRegistration(store, principal, op_id, run_id, expectedClaimId) {
  const opKey = `${DISPATCH_OP_PREFIX}${principal}:${op_id}`;
  if (hasDb(store)) {
    return runInTx(store, () => {
      const cur = parseJson(getDep(store, opKey), opKey);
      if (cur) {
        const claimMatch = expectedClaimId ? cur.claim_id === expectedClaimId : cur.status === 'unsent';
        if (claimMatch && (!run_id || cur.run_id === run_id)) { delDep(store, opKey); if (cur.run_id) delDep(store, `${RUN_BINDING_PREFIX}${cur.run_id}`); return true; }
        if (run_id && cur.run_id !== run_id) delDep(store, `${RUN_BINDING_PREFIX}${run_id}`);
        return false;
      }
      if (run_id) delDep(store, `${RUN_BINDING_PREFIX}${run_id}`);
      return false;
    });
  }
  const st = fallbackFor(store);
  if (!st) return false;
  const k = `${principal}:${op_id}`, cur = st.dispatchOps.get(k);
  if (cur) {
    const claimMatch = expectedClaimId ? cur.claim_id === expectedClaimId : cur.status === 'unsent';
    if (claimMatch && (!run_id || cur.run_id === run_id)) { st.dispatchOps.delete(k); if (cur.run_id) st.bindings.delete(cur.run_id); return true; }
    if (run_id && cur.run_id !== run_id) st.bindings.delete(run_id);
    return false;
  }
  if (run_id) st.bindings.delete(run_id);
  return false;
}
export function loadDispatchOp(store, principal, op_id) {
  if (hasDb(store)) return parseJson(getDep(store, `${DISPATCH_OP_PREFIX}${principal}:${op_id}`), 'agent_dispatch_op');
  return fallbackFor(store)?.dispatchOps.get(`${principal}:${op_id}`) ?? null;
}
/** Promote an `uncertain` dispatch op to `completed` once daemon execution is conclusively observed (#4816889643). */
export function confirmUncertainDispatchOp({ store, principal, run, dispatchOps, allowPending = false }) {
  if (!run) return false; run.executionObserved = true;
  if (!principal || run.dispatchOpConfirmed) return false;
  const binding = loadVerifiedRunBinding(store, run.id, run.environment_id);
  if (!binding?.op_id) { run.dispatchOpConfirmed = true; return false; }
  const prior = loadDispatchOp(store, principal, binding.op_id);
  if (!prior || prior.run_id !== run.id || prior.status === 'completed' || prior.status === 'failed') { run.dispatchOpConfirmed = true; return false; }
  if (prior.status !== 'uncertain' && !(allowPending && prior.status === 'pending')) return false;
  const ok = updateDispatchOp(store, principal, binding.op_id, { status: 'completed', error_code: null, error_message: null }, prior.claim_id);
  if (ok) { run.dispatchOpConfirmed = true; const opKey = `${principal}:${binding.op_id}`; if (dispatchOps?.has(opKey)) dispatchOps.set(opKey, { ...dispatchOps.get(opKey), status: 'completed', error_code: null, error_message: null }); }
  return ok;
}
export function loadDispatchOpStatusIndex(store, bindings) {
  const statusByRunId = new Map(), legacyPrincipals = new Set();
  for (const b of bindings ?? []) {
    if (!b?.run_id || !b?.principal_id) continue;
    if (typeof b.op_id === 'string' && b.op_id) {
      const op = loadDispatchOp(store, b.principal_id, b.op_id);
      if (op && op.run_id === b.run_id) { statusByRunId.set(b.run_id, op.status ?? null); continue; }
    }
    legacyPrincipals.add(b.principal_id);
  }
  for (const principal of legacyPrincipals) {
    if (hasDb(store)) {
      const esc = `${DISPATCH_OP_PREFIX}${principal}:`.replace(/[\\%_]/g, '\\$&');
      for (const row of store.db.prepare("SELECT value FROM deployment WHERE key LIKE ? ESCAPE '\\'").all(`${esc}%`)) {
        const rec = parseJson(row.value, 'agent_dispatch_op');
        if (rec?.run_id && !statusByRunId.has(rec.run_id)) statusByRunId.set(rec.run_id, rec.status ?? null);
      }
    } else {
      const map = fallbackFor(store)?.dispatchOps;
      if (map) for (const [k, rec] of map) if (k.startsWith(`${principal}:`) && rec?.run_id && !statusByRunId.has(rec.run_id)) statusByRunId.set(rec.run_id, rec.status ?? null);
    }
  }
  return statusByRunId;
}

export function claimControlOp(store, principal, op_id, { run_id, command, rawFp, owner_id = '', nowMs = Date.now(), leaseMs = DEFAULT_INTERRUPT_LEASE_MS, fallbackExpiry = null }) {
  const claim_id = randomUUID();
  const leaseMeta = { owner_id, owner_pid: process.pid, owner_host_boot: CURRENT_HOST_BOOT, lease_expires_at: nowMs + leaseMs, ...(command === 'interrupt' ? {} : { pre_send: true }) };
  const canReclaim = existing => existing?.command === command && fingerprintMatches(store, existing.fp, rawFp)
    && (command === 'interrupt' ? (existing.status === 'retryable' || isStaleInterruptPending(existing, nowMs, fallbackExpiry)) : isStalePreSendControlPending(existing, nowMs));
  if (hasDb(store)) {
    return runInTx(store, () => {
      const fp = digestFingerprint(store, rawFp), key = `${CONTROL_OP_PREFIX}${principal}:${op_id}`;
      const existing = parseJson(getDep(store, key), key);
      if (existing) {
        if (existing.status === 'unsent') delDep(store, key);
        else if (canReclaim(existing)) {
          putDep(store, key, JSON.stringify({ op_id, claim_id, principal_id: principal, run_id, command, fp: existing.fp, status: 'pending', ...(command === 'interrupt' ? { ever_sent: true } : {}), ...leaseMeta }));
          return { claimed: true, fp: existing.fp, claim_id, everSent: command === 'interrupt' };
        } else return { claimed: false, existing };
      }
      const record = { op_id, claim_id, principal_id: principal, run_id, command, fp, status: 'pending', ...leaseMeta };
      const ins = store.db.prepare('INSERT OR IGNORE INTO deployment(key,value) VALUES(?,?)').run(key, JSON.stringify(record));
      if (ins.changes === 0) return { claimed: false, existing: parseJson(getDep(store, key), key) };
      return { claimed: true, fp, claim_id, everSent: false };
    });
  }
  const st = fallbackFor(store), fp = digestFingerprint(store, rawFp);
  if (!st) return { claimed: true, fp, claim_id, everSent: false };
  const existing = st.controlOps.get(`${principal}:${op_id}`);
  if (existing && existing.status !== 'unsent') {
    if (canReclaim(existing)) {
      st.controlOps.set(`${principal}:${op_id}`, { op_id, claim_id, principal_id: principal, run_id, command, fp: existing.fp, status: 'pending', ...(command === 'interrupt' ? { ever_sent: true } : {}), ...leaseMeta });
      return { claimed: true, fp: existing.fp, claim_id, everSent: command === 'interrupt' };
    }
    return { claimed: false, existing };
  }
  st.controlOps.set(`${principal}:${op_id}`, { op_id, claim_id, principal_id: principal, run_id, command, fp, status: 'pending', ...leaseMeta });
  return { claimed: true, fp, claim_id, everSent: false };
}
export function markControlOpSending(store, principal, op_id, claim_id) {
  const key = `${CONTROL_OP_PREFIX}${principal}:${op_id}`;
  if (hasDb(store)) {
    return runInTx(store, () => {
      const cur = parseJson(getDep(store, key), key);
      if (!cur || cur.claim_id !== claim_id || cur.status !== 'pending') return false;
      putDep(store, key, JSON.stringify({ ...cur, pre_send: false }));
      return true;
    });
  }
  const st = fallbackFor(store), cur = st?.controlOps.get(`${principal}:${op_id}`);
  if (!cur || cur.claim_id !== claim_id || cur.status !== 'pending') return false;
  st.controlOps.set(`${principal}:${op_id}`, { ...cur, pre_send: false });
  return true;
}
export function renewInterruptLease(store, principal, op_id, claim_id, leaseExpiresAt) {
  const key = `${CONTROL_OP_PREFIX}${principal}:${op_id}`;
  if (hasDb(store)) {
    return runInTx(store, () => {
      const cur = parseJson(getDep(store, key), key);
      if (!cur || cur.claim_id !== claim_id || cur.status !== 'pending') return false;
      putDep(store, key, JSON.stringify({ ...cur, lease_expires_at: leaseExpiresAt }));
      return true;
    });
  }
  const st = fallbackFor(store), cur = st?.controlOps.get(`${principal}:${op_id}`);
  if (!cur || cur.claim_id !== claim_id || cur.status !== 'pending') return false;
  st.controlOps.set(`${principal}:${op_id}`, { ...cur, lease_expires_at: leaseExpiresAt });
  return true;
}
export function saveControlOp(store, principal, op_id, record, expectedClaimId) {
  const payload = expectedClaimId ? { ...record, claim_id: expectedClaimId } : record;
  const key = `${CONTROL_OP_PREFIX}${principal}:${op_id}`;
  if (hasDb(store)) {
    return runInTx(store, () => {
      if (expectedClaimId) {
        const cur = parseJson(getDep(store, key), key);
        if (cur?.claim_id && cur.claim_id !== expectedClaimId) throw new StudioError('control-claim-superseded', `op_id ${op_id} claim superseded`);
      }
      putDep(store, key, JSON.stringify(payload));
    });
  }
  const st = fallbackFor(store);
  if (!st) return;
  const k = `${principal}:${op_id}`, cur = st.controlOps.get(k);
  if (expectedClaimId && cur?.claim_id && cur.claim_id !== expectedClaimId) throw new StudioError('control-claim-superseded', `op_id ${op_id} claim superseded`);
  st.controlOps.set(k, payload);
}
export function deleteControlOp(store, principal, op_id, expectedClaimId) {
  const key = `${CONTROL_OP_PREFIX}${principal}:${op_id}`;
  if (hasDb(store)) {
    return runInTx(store, () => {
      const cur = parseJson(getDep(store, key), key);
      if (!cur || !(expectedClaimId ? cur.claim_id === expectedClaimId : cur.status === 'unsent')) return false;
      delDep(store, key);
      return true;
    });
  }
  const st = fallbackFor(store), k = `${principal}:${op_id}`, cur = st?.controlOps.get(k);
  if (!cur || !(expectedClaimId ? cur.claim_id === expectedClaimId : cur.status === 'unsent')) return false;
  st.controlOps.delete(k);
  return true;
}
export function loadControlOp(store, principal, op_id) {
  if (hasDb(store)) return parseJson(getDep(store, `${CONTROL_OP_PREFIX}${principal}:${op_id}`), 'agent_control_op');
  return fallbackFor(store)?.controlOps.get(`${principal}:${op_id}`) ?? null;
}

export function resolveExistingControlOp({ store, principal, op_id, run_id, command, rawFp, persisted, liveRunView, controlOps, uncertainControls, nowMs = Date.now(), fallbackExpiry = null }) {
  if (!persisted || persisted.status === 'unsent') return null;
  requireThat(fingerprintMatches(store, persisted.fp, rawFp), 'idempotency-key-conflict', `op_id ${op_id} conflicts with ${persisted.status || 'persisted'} control request`);
  if (persisted.command === command && (command === 'interrupt' ? (persisted.status === 'retryable' || isStaleInterruptPending(persisted, nowMs, fallbackExpiry)) : isStalePreSendControlPending(persisted, nowMs))) return null;
  const opKey = `${principal}:${op_id}`;
  if (persisted.status === 'completed' && persisted.result) {
    const res = liveRunView ? { ...persisted.result, run: liveRunView } : { ...persisted.result };
    controlOps.set(opKey, { fp: persisted.fp, result: res });
    return res;
  }
  if (persisted.status === 'uncertain' || persisted.status === 'pending' || persisted.status === 'retryable') {
    const outErr = new StudioError('control-result-unknown', persisted.error_message || `prior control ${command} result ${persisted.status}`);
    outErr.run_id = run_id;
    const expiry = typeof persisted.lease_expires_at === 'number' ? persisted.lease_expires_at : (persisted.command === 'interrupt' ? fallbackExpiry : null);
    if (typeof expiry === 'number') outErr.lease_expires_at = expiry;
    if (persisted.status === 'uncertain') uncertainControls.set(opKey, { fp: persisted.fp, error: outErr });
    throw outErr;
  }
  return null;
}
export function markInterruptRetryable({ store, principal, op_id, run_id, fp, claim_id, err, pendingRetryableTransitions }) {
  const errMsg = err?.message ?? String(err);
  try {
    saveControlOp(store, principal, op_id, {
      op_id, claim_id, principal_id: principal, run_id, command: 'interrupt', fp, status: 'retryable', ever_sent: true, error_message: errMsg,
    }, claim_id);
  } catch (pErr) {
    pendingRetryableTransitions.set(`${principal}:${op_id}`, { run_id, fp, claim_id, error_message: errMsg });
    throw makeStatePersistError(pErr, err, run_id);
  }
}
export function flushPendingRetryableTransition({ store, principal, op_id, pendingRetryableTransitions }) {
  const opKey = `${principal}:${op_id}`, pend = pendingRetryableTransitions.get(opKey);
  if (!pend) return;
  try {
    saveControlOp(store, principal, op_id, {
      op_id, claim_id: pend.claim_id, principal_id: principal, run_id: pend.run_id,
      command: 'interrupt', fp: pend.fp, status: 'retryable', ever_sent: true, error_message: pend.error_message,
    }, pend.claim_id);
    pendingRetryableTransitions.delete(opKey);
  } catch (pErr) {
    if (pErr?.code === 'control-claim-superseded') { pendingRetryableTransitions.delete(opKey); return; }
    throw pErr;
  }
}
export function recordUncertainControlError({ store, principal, op_id, run_id, command, fp, claim_id, err, uncertainControls }) {
  const outErr = new StudioError('control-result-unknown', err?.message ?? String(err));
  outErr.cause = err; outErr.run_id = run_id;
  uncertainControls.set(`${principal}:${op_id}`, { fp, error: outErr });
  try { saveControlOp(store, principal, op_id, { op_id, claim_id, principal_id: principal, run_id, command, fp, status: 'uncertain', error_message: outErr.message }, claim_id); }
  catch (pErr) { console.warn('saveControlOp uncertain failed', pErr); }
  return outErr;
}
export function persistCompletedControlReceipt({ store, principal, op_id, run_id, command, fp, claim_id, result, controlOps, uncertainControls }) {
  const opKey = `${principal}:${op_id}`;
  try { saveControlOp(store, principal, op_id, { op_id, claim_id, principal_id: principal, run_id, command, fp, status: 'completed', result, updated_at: Date.now() }, claim_id); }
  catch (pErr) {
    if (pErr?.code === 'control-claim-superseded') {
      const current = loadControlOp(store, principal, op_id);
      if (current?.status === 'completed' && current.result) {
        const res = result?.run ? { ...current.result, run: result.run } : { ...current.result };
        controlOps.set(opKey, { fp: current.fp, result: res });
        return res;
      }
      const outErr = new StudioError('control-result-unknown', current?.error_message || `op_id ${op_id} claim superseded`);
      outErr.cause = pErr; outErr.run_id = run_id;
      throw outErr;
    }
    const outErr = makeReceiptPersistError(pErr, run_id);
    uncertainControls.set(opKey, { fp, error: outErr });
    throw outErr;
  }
  controlOps.set(opKey, { fp, result });
  return result;
}
export function compensateUnsentDispatch({ store, principal, op_id, run_id, claim_id, pendingUnsentCleanups }) {
  try { deleteDispatchRegistration(store, principal, op_id, run_id, claim_id); }
  catch (delErr) { pendingUnsentCleanups.set(`${principal}:${op_id}`, { run_id, claim_id }); updateDispatchOp(store, principal, op_id, { status: 'unsent' }, claim_id); throw delErr; }
}
export function compensateUnsentControl({ store, principal, op_id, run_id, command, fp, claim_id, pendingUnsentControlCleanups }) {
  try { deleteControlOp(store, principal, op_id, claim_id); }
  catch (delErr) {
    pendingUnsentControlCleanups.set(`${principal}:${op_id}`, claim_id);
    try { saveControlOp(store, principal, op_id, { op_id, claim_id, principal_id: principal, run_id, command, fp, status: 'unsent' }, claim_id); }
    catch (uErr) { console.warn('mark control unsent failed', uErr); }
    throw delErr;
  }
}

export function markRunBindingEvicted(store, run_id) { markRunBindingsEvicted(store, [run_id]); }
export function markRunBindingsEvicted(store, runIds) {
  if (!Array.isArray(runIds) || runIds.length === 0) return;
  if (hasDb(store)) {
    try { runInTx(store, () => { for (const id of runIds) { const k = `${RUN_BINDING_PREFIX}${id}`, c = parseJson(getDep(store, k), k); if (c && c.evicted !== true) putDep(store, k, JSON.stringify({ ...c, evicted: true })); } }); }
    catch (err) { console.warn('markRunBindingsEvicted failed', err); }
    return;
  }
  const bindings = fallbackFor(store)?.bindings;
  if (bindings) for (const run_id of runIds) { const prev = bindings.get(run_id); if (prev) bindings.set(run_id, { ...prev, evicted: true }); }
}

function verifyBindingRecord(store, record, run_id, environment_id) {
  if (!record || typeof record !== 'object' || (record.run_id && record.run_id !== run_id)) return null;
  if (typeof record.principal_id !== 'string' || !record.principal_id || record.environment_id !== environment_id || typeof record.session_id !== 'string' || !record.session_id) return null;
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
    const raw = getDep(store, `${RUN_BINDING_PREFIX}${run_id}`);
    if (raw) record = parseJson(raw, 'agent_run_binding');
    else {
      const aud = store.db.prepare("SELECT principal_id, details_json, created_at FROM audit_events WHERE action='agent.dispatch' AND resource_id=? ORDER BY rowid DESC LIMIT 1").get(run_id);
      const d = aud ? parseJson(aud.details_json ?? '{}', 'agent.dispatch audit') : null;
      if (aud && d) record = { run_id, principal_id: aud.principal_id, environment_id: d.environment_id, session_id: d.session_id, backend: d.backend, model: d.model ?? '', reasoning_effort: d.reasoning_effort ?? '', native_session_id: d.native_session_id ?? '', dispatch_seq: 0, created_at: aud.created_at, evicted: false };
    }
  } else record = fallbackFor(store)?.bindings.get(run_id) ?? null;
  return verifyBindingRecord(store, record, run_id, environment_id);
}
export function listVerifiedRunBindingsForEnv(store, environment_id) {
  if (typeof environment_id !== 'string' || !environment_id) return [];
  const raw = hasDb(store)
    ? store.db.prepare('SELECT key, value FROM deployment WHERE key LIKE ?').all(`${RUN_BINDING_PREFIX}%`).map(r => ({ id: r.key.slice(RUN_BINDING_PREFIX.length), rec: parseJson(r.value, 'agent_run_binding') })).filter(x => x.rec)
    : [...(fallbackFor(store)?.bindings ?? [])].map(([id, rec]) => ({ id, rec }));
  return raw.filter(x => x.rec?.evicted !== true).map(x => verifyBindingRecord(store, x.rec, x.id, environment_id)).filter(Boolean).sort(compareRunOrder);
}
