// Durable run-ownership bindings, atomic claim-scoped dispatch/control idempotency, and keyed HMAC-SHA256 migration.
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { EnvironmentState, StudioError, requireThat } from '../store.mjs';
import { compareRunOrder, isValidBackend, makeReceiptPersistError, normalizeBackend } from './agent-run-helpers.mjs';

const RUN_BINDING_PREFIX = 'agent_run_binding:';
const DISPATCH_OP_PREFIX = 'agent_dispatch_op:';
const CONTROL_OP_PREFIX = 'agent_control_op:';
const DISPATCH_SEQ_KEY = 'agent_run_dispatch_seq';
const FP_HMAC_KEY = 'agent_fp_hmac_key';
const HMAC_PREFIX = 'hmac-sha256:';
const OP_KEYS_SQL = "SELECT key, value FROM deployment WHERE key LIKE 'agent\\_dispatch\\_op:%' ESCAPE '\\' OR key LIKE 'agent\\_control\\_op:%' ESCAPE '\\'";
const FALLBACK_STATE = new WeakMap();

const fallbackFor = store => {
  if (!store || typeof store !== 'object') return null;
  let st = FALLBACK_STATE.get(store);
  if (!st) { st = { bindings: new Map(), dispatchOps: new Map(), controlOps: new Map(), nextDispatchSeq: 0, hmacKey: null }; FALLBACK_STATE.set(store, st); }
  return st;
};
const hasDb = store => typeof store?.db?.prepare === 'function';
const runInTx = (store, fn) => typeof store?.transaction === 'function' ? store.transaction(fn) : fn();
const getDep = (store, key) => store.db.prepare('SELECT value FROM deployment WHERE key=?').get(key)?.value ?? null;
const putDep = (store, key, val) => store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(key, val);
const delDep = (store, key) => store.db.prepare('DELETE FROM deployment WHERE key=?').run(key);
const parseJson = (raw, label) => {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (err) { console.warn(`corrupt ${label} ignored`, err); return null; }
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
/** Verify a stored fingerprint (keyed HMAC-SHA256 digest or legacy plaintext JSON) against the current canonical request. */
export function fingerprintMatches(store, storedFp, canonicalJson) {
  if (typeof storedFp !== 'string' || !storedFp) return false;
  if (!storedFp.startsWith(HMAC_PREFIX)) return storedFp === canonicalJson;
  const key = readHmacKey(store);
  if (!key) return false;
  const a = Buffer.from(storedFp, 'utf8'), b = Buffer.from(hmacHex(key, canonicalJson), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** One-shot transactional migration: rewrite all legacy plaintext JSON fp values (including unretried history) to keyed HMAC-SHA256 digests. */
export function migrateLegacyOpFingerprints(store) {
  if (hasDb(store)) {
    if (!store.db.prepare(OP_KEYS_SQL).all().some(r => isLegacyFp(parseJson(r.value, r.key)))) return 0;
    return runInTx(store, () => {
      const rows = store.db.prepare(OP_KEYS_SQL).all();
      const key = ensureHmacKey(store);
      const update = store.db.prepare('UPDATE deployment SET value=? WHERE key=?');
      let migrated = 0;
      for (const row of rows) {
        const rec = parseJson(row.value, row.key);
        if (!isLegacyFp(rec)) continue;
        rec.fp = hmacHex(key, rec.fp);
        update.run(JSON.stringify(rec), row.key);
        migrated += 1;
      }
      return migrated;
    });
  }
  const st = fallbackFor(store);
  if (!st) return 0;
  let migrated = 0;
  for (const map of [st.dispatchOps, st.controlOps]) {
    for (const [k, rec] of map) {
      if (isLegacyFp(rec)) { map.set(k, { ...rec, fp: digestFingerprint(store, rec.fp) }); migrated += 1; }
    }
  }
  return migrated;
}

/**
 * Atomically claim (principal, op_id) via conditional INSERT inside a single SQLite BEGIN IMMEDIATE transaction.
 * Only the single winning coordinator allocates claim_id + dispatch_seq and writes binding+op; losers receive { claimed: false, existing }.
 */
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
      const fp = digestFingerprint(store, rawFp);
      const opKey = `${DISPATCH_OP_PREFIX}${principal}:${op_id}`;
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
  const fp = digestFingerprint(store, rawFp);
  const existing = st.dispatchOps.get(`${principal}:${op_id}`);
  if (existing && existing.status !== 'unsent') return { claimed: false, existing };
  if (existing?.run_id) st.bindings.delete(existing.run_id);
  st.nextDispatchSeq += 1;
  st.bindings.set(run.id, makeBinding(st.nextDispatchSeq));
  st.dispatchOps.set(`${principal}:${op_id}`, { op_id, claim_id, principal_id: principal, fp, run_id: run.id, environment_id: run.environment_id, status: 'pending' });
  return { claimed: true, dispatchSeq: st.nextDispatchSeq, fp, claim_id };
}

export function updateDispatchOp(store, principal, op_id, patch, expectedClaimId) {
  const key = `${DISPATCH_OP_PREFIX}${principal}:${op_id}`;
  if (hasDb(store)) {
    try {
      return runInTx(store, () => {
        const cur = parseJson(getDep(store, key), key);
        if (!cur || (expectedClaimId && cur.claim_id !== expectedClaimId)) return false;
        putDep(store, key, JSON.stringify({ ...cur, ...patch }));
        return true;
      });
    } catch (err) { console.warn('updateDispatchOp failed', err); return false; }
  }
  const st = fallbackFor(store);
  const prev = st?.dispatchOps.get(`${principal}:${op_id}`);
  if (!prev || (expectedClaimId && prev.claim_id !== expectedClaimId)) return false;
  st.dispatchOps.set(`${principal}:${op_id}`, { ...prev, ...patch });
  return true;
}
/** Conditionally delete a dispatch claim only if (claim_id, run_id) matches; successor claims are preserved intact. */
export function deleteDispatchRegistration(store, principal, op_id, run_id, expectedClaimId) {
  const opKey = `${DISPATCH_OP_PREFIX}${principal}:${op_id}`;
  if (hasDb(store)) {
    return runInTx(store, () => {
      const cur = parseJson(getDep(store, opKey), opKey);
      if (cur) {
        const claimMatch = expectedClaimId ? cur.claim_id === expectedClaimId : cur.status === 'unsent';
        if (claimMatch && (!run_id || cur.run_id === run_id)) {
          delDep(store, opKey);
          if (cur.run_id) delDep(store, `${RUN_BINDING_PREFIX}${cur.run_id}`);
          return true;
        }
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
/** Look up persisted dispatch op status ('pending'|'completed'|'failed'|'uncertain'|'unsent'|null) for a run binding. */
export function loadDispatchOpStatusForBinding(store, binding) {
  if (!binding?.run_id || !binding?.principal_id) return null;
  if (typeof binding.op_id === 'string' && binding.op_id) {
    const op = loadDispatchOp(store, binding.principal_id, binding.op_id);
    if (op && op.run_id === binding.run_id) return op.status ?? null;
  }
  if (hasDb(store)) {
    for (const row of store.db.prepare('SELECT value FROM deployment WHERE key LIKE ?').all(`${DISPATCH_OP_PREFIX}${binding.principal_id}:%`)) {
      const rec = parseJson(row.value, 'agent_dispatch_op');
      if (rec?.run_id === binding.run_id) return rec.status ?? null;
    }
    return null;
  }
  const map = fallbackFor(store)?.dispatchOps;
  if (map) { for (const [k, rec] of map) { if (k.startsWith(`${binding.principal_id}:`) && rec?.run_id === binding.run_id) return rec.status ?? null; } }
  return null;
}

/** Atomically claim a control op via conditional INSERT; returns { claimed: true, fp, claim_id } or { claimed: false, existing }. */
export function claimControlOp(store, principal, op_id, { run_id, command, rawFp }) {
  const claim_id = randomUUID();
  if (hasDb(store)) {
    return runInTx(store, () => {
      const fp = digestFingerprint(store, rawFp);
      const key = `${CONTROL_OP_PREFIX}${principal}:${op_id}`;
      const existing = parseJson(getDep(store, key), key);
      if (existing) {
        if (existing.status === 'unsent') delDep(store, key);
        else return { claimed: false, existing };
      }
      const record = { op_id, claim_id, principal_id: principal, run_id, command, fp, status: 'pending' };
      const ins = store.db.prepare('INSERT OR IGNORE INTO deployment(key,value) VALUES(?,?)').run(key, JSON.stringify(record));
      if (ins.changes === 0) return { claimed: false, existing: parseJson(getDep(store, key), key) };
      return { claimed: true, fp, claim_id };
    });
  }
  const st = fallbackFor(store), fp = digestFingerprint(store, rawFp);
  if (!st) return { claimed: true, fp, claim_id };
  const existing = st.controlOps.get(`${principal}:${op_id}`);
  if (existing && existing.status !== 'unsent') return { claimed: false, existing };
  st.controlOps.set(`${principal}:${op_id}`, { op_id, claim_id, principal_id: principal, run_id, command, fp, status: 'pending' });
  return { claimed: true, fp, claim_id };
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
/** Conditionally delete a control op claim only if claim_id matches (or status==='unsent' when unscoped). */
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

/** Resolve an existing control op (pre-reconcile or post-claim-loss): verify fp, replay completed, block pending/uncertain for ALL commands. */
export function resolveExistingControlOp({ store, principal, op_id, run_id, command, rawFp, persisted, liveRunView, controlOps, uncertainControls }) {
  if (!persisted || persisted.status === 'unsent') return null;
  requireThat(fingerprintMatches(store, persisted.fp, rawFp), 'idempotency-key-conflict', `op_id ${op_id} conflicts with ${persisted.status || 'persisted'} control request`);
  const opKey = `${principal}:${op_id}`;
  if (persisted.status === 'completed' && persisted.result) {
    const res = liveRunView ? { ...persisted.result, run: liveRunView } : { ...persisted.result };
    controlOps.set(opKey, { fp: persisted.fp, result: res });
    return res;
  }
  if (persisted.status === 'uncertain' || persisted.status === 'pending') {
    const outErr = new StudioError('control-result-unknown', persisted.error_message || `prior control ${command} result ${persisted.status}`);
    outErr.run_id = run_id;
    // Cache permanently only for terminal 'uncertain'; 'pending' may still be committed by the winning coordinator!
    if (persisted.status === 'uncertain') uncertainControls.set(opKey, { fp: persisted.fp, error: outErr });
    throw outErr;
  }
  return null;
}
export function recordUncertainControlError({ store, principal, op_id, run_id, command, fp, claim_id, err, uncertainControls }) {
  const outErr = new StudioError('control-result-unknown', err?.message ?? String(err));
  outErr.cause = err; outErr.run_id = run_id;
  uncertainControls.set(`${principal}:${op_id}`, { fp, error: outErr });
  try { saveControlOp(store, principal, op_id, { op_id, claim_id, principal_id: principal, run_id, command, fp, status: 'uncertain', error_message: outErr.message }, claim_id); }
  catch (pErr) { console.warn('saveControlOp uncertain failed', pErr); }
  return outErr;
}
/** Persist completed control receipt BEFORE promising replayable success; claim-scoped to never overwrite a successor claim. */
export function persistCompletedControlReceipt({ store, principal, op_id, run_id, command, fp, claim_id, result, controlOps, uncertainControls }) {
  const opKey = `${principal}:${op_id}`;
  try { saveControlOp(store, principal, op_id, { op_id, claim_id, principal_id: principal, run_id, command, fp, status: 'completed', result }, claim_id); }
  catch (pErr) {
    const outErr = makeReceiptPersistError(pErr, run_id);
    uncertainControls.set(opKey, { fp, error: outErr });
    throw outErr;
  }
  controlOps.set(opKey, { fp, result });
}
/** Compensate an unsent dispatch failure with claim_id scoping; if DELETE fails, queue claim-scoped retry + best-effort 'unsent' status. */
export function compensateUnsentDispatch({ store, principal, op_id, run_id, claim_id, pendingUnsentCleanups }) {
  try { deleteDispatchRegistration(store, principal, op_id, run_id, claim_id); }
  catch (delErr) {
    pendingUnsentCleanups.set(`${principal}:${op_id}`, { run_id, claim_id });
    updateDispatchOp(store, principal, op_id, { status: 'unsent' }, claim_id);
    throw delErr;
  }
}
/** Compensate an unsent/definite-reject control failure with claim_id scoping; if DELETE fails, queue claim-scoped retry + best-effort 'unsent'. */
export function compensateUnsentControl({ store, principal, op_id, run_id, command, fp, claim_id, pendingUnsentControlCleanups }) {
  try { deleteControlOp(store, principal, op_id, claim_id); }
  catch (delErr) {
    pendingUnsentControlCleanups.set(`${principal}:${op_id}`, claim_id);
    try { saveControlOp(store, principal, op_id, { op_id, claim_id, principal_id: principal, run_id, command, fp, status: 'unsent' }, claim_id); }
    catch (uErr) { console.warn('mark control unsent failed', uErr); }
    throw delErr;
  }
}

export function markRunBindingEvicted(store, run_id) {
  if (hasDb(store)) {
    const key = `${RUN_BINDING_PREFIX}${run_id}`, cur = parseJson(getDep(store, key), key);
    if (!cur) return;
    try { putDep(store, key, JSON.stringify({ ...cur, evicted: true })); }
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
    const raw = getDep(store, `${RUN_BINDING_PREFIX}${run_id}`);
    if (raw) {
      record = parseJson(raw, 'agent_run_binding');
    } else {
      const aud = store.db.prepare("SELECT principal_id, details_json, created_at FROM audit_events WHERE action='agent.dispatch' AND resource_id=? ORDER BY rowid DESC LIMIT 1").get(run_id);
      const d = aud ? parseJson(aud.details_json ?? '{}', 'agent.dispatch audit') : null;
      if (aud && d) {
        record = {
          run_id, principal_id: aud.principal_id, environment_id: d.environment_id, session_id: d.session_id,
          backend: d.backend, model: d.model ?? '', reasoning_effort: d.reasoning_effort ?? '',
          native_session_id: d.native_session_id ?? '', dispatch_seq: 0, created_at: aud.created_at, evicted: false,
        };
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
      const rec = parseJson(row.value, 'agent_run_binding');
      if (rec) raw.push({ id: row.key.slice(RUN_BINDING_PREFIX.length), rec });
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
