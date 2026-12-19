// D6-A parent-child AgentRun lineage store, AsyncLocalStorage dispatch propagation,
// authoritative central principal verification on daemon reconnect replay, and live approval_seq/exit_seq tracking (M3).
import { AsyncLocalStorage } from 'node:async_hooks';
import { requireThat } from '../store.mjs';
import { storedSessionCwd } from './plugin-helpers.mjs';

const MAX_META_LEN = 200;
const MAX_TRACKED_RUNS = 1024;
const ASCII_CONTROL = /[\u0000-\u001f\u007f]/;

export function sanitizeLineageField(raw, fieldName) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  requireThat(typeof raw === 'string', 'invalid-input', `${fieldName} must be a string`);
  const trimmed = raw.trim();
  requireThat(trimmed.length > 0 && trimmed.length <= MAX_META_LEN && !ASCII_CONTROL.test(trimmed), 'invalid-input', `${fieldName} is invalid`);
  return trimmed;
}

function sanitizeUntrustedMeta(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_META_LEN || ASCII_CONTROL.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Default central session ownership verifier for single-owner central dsh:
 * rejects cross-principal claims and forged session IDs that do not exist in live sessions or sessionPersistence.
 */
export function createCentralSessionOwnerVerifier({ store, ctx, getSessionPersistence } = {}) {
  return async (principal, sessionId) => {
    if (!principal || !sessionId || typeof sessionId !== 'string') return false;
    if (store?.principal && principal !== store.principal) return false;
    if (ctx?.sessions?.get?.(sessionId)) return true;
    const persistence = typeof getSessionPersistence === 'function' ? getSessionPersistence() : null;
    if (persistence) {
      const cwd = await storedSessionCwd(persistence, sessionId);
      if (typeof cwd === 'string' && cwd.length > 0) return true;
      if (typeof persistence.get === 'function') {
        try { return Boolean(await persistence.get(sessionId)); }
        catch { return false; }
      }
    }
    return false;
  };
}

export class RunLineageStore {
  constructor({ coordinator, workspaces, store, verifySessionOwner } = {}) {
    this.coordinator = coordinator ?? null;
    this.workspaces = workspaces ?? null;
    this.store = store ?? null;
    this.verifySessionOwner = typeof verifySessionOwner === 'function' ? verifySessionOwner : null;
    this.dispatchStorage = new AsyncLocalStorage();
    this.entries = new Map(); // run_id -> { principal, environment_id, parent_session_id, parent_run_id, label, approval_seq, exit_seq, last_seq }
    this.order = [];
    this.runUnsubs = new Map();
    this.clientHooks = new WeakSet();
  }

  /** Validate optional dispatch lineage fields and enforce central principal ownership on parent references. */
  async validateDispatchLineage(principal, input) {
    const parent_session_id = sanitizeLineageField(input?.parent_session_id, 'parent_session_id');
    const parent_run_id = sanitizeLineageField(input?.parent_run_id, 'parent_run_id');
    const label = sanitizeLineageField(input?.label, 'label');
    if (parent_session_id && this.verifySessionOwner) {
      const owned = await this.verifySessionOwner(principal, parent_session_id);
      requireThat(owned === true, 'forbidden-parent-session', `parent_session_id ${parent_session_id} does not exist or is not owned by principal`);
    }
    if (parent_run_id && this.coordinator && typeof this.coordinator.get === 'function') {
      // Throws run-not-found if non-existent or owned by another principal.
      this.coordinator.get(principal, parent_run_id);
    }
    if (!parent_session_id && !parent_run_id && !label) return null;
    return {
      ...(parent_session_id ? { parent_session_id } : {}),
      ...(parent_run_id ? { parent_run_id } : {}),
      ...(label ? { label } : {}),
    };
  }

  /** Run an async dispatch inside AsyncLocalStorage so DaemonClient.startAgent picks up exact D6-A fields without races. */
  withDispatchMeta(meta, fn) {
    if (!meta) return fn();
    return this.dispatchStorage.run(meta, fn);
  }

  currentDispatchMeta() {
    return this.dispatchStorage.getStore() ?? null;
  }

  #ensureEntry(runId, principal, environmentId) {
    let rec = this.entries.get(runId);
    if (!rec) {
      rec = {
        principal: principal ?? null,
        environment_id: environmentId ?? null,
        parent_session_id: undefined,
        parent_run_id: undefined,
        label: undefined,
        approval_seq: 0,
        exit_seq: 0,
        last_seq: 0,
      };
      this.entries.set(runId, rec);
      this.order.push(runId);
      while (this.order.length > MAX_TRACKED_RUNS) {
        const drop = this.order.shift();
        if (drop && drop !== runId) {
          this.entries.delete(drop);
          const unsub = this.runUnsubs.get(drop);
          if (unsub) { unsub(); this.runUnsubs.delete(drop); }
        }
      }
    } else {
      if (principal && !rec.principal) rec.principal = principal;
      if (environmentId && !rec.environment_id) rec.environment_id = environmentId;
    }
    return rec;
  }

  /** Subscribe once to live coordinator events for runId so approval_seq and exit_seq track exact monotonic seqs. */
  trackRun(runId, principal, environmentId) {
    if (!runId) return null;
    const rec = this.#ensureEntry(runId, principal, environmentId);
    if (this.coordinator && typeof this.coordinator.subscribe === 'function' && !this.runUnsubs.has(runId)) {
      const unsub = this.coordinator.subscribe(runId, ev => {
        this.recordEvent(runId, ev);
      });
      if (typeof unsub === 'function') this.runUnsubs.set(runId, unsub);
    }
    return rec;
  }

  recordEvent(runId, ev) {
    if (!runId || !ev) return;
    const rec = this.#ensureEntry(runId);
    const seq = typeof ev.seq === 'number' && Number.isSafeInteger(ev.seq) && ev.seq > 0 ? ev.seq : 0;
    if (seq > rec.last_seq) rec.last_seq = seq;
    if (ev.kind === 'approval_request') {
      const nextSeq = seq > 0 ? seq : Math.max(rec.last_seq, 1);
      if (nextSeq > rec.approval_seq) rec.approval_seq = nextSeq;
    } else if (ev.kind === 'exited') {
      const nextSeq = seq > 0 ? seq : Math.max(rec.last_seq, 1);
      if (nextSeq > rec.exit_seq) rec.exit_seq = nextSeq;
    }
  }

  /** Record validated central dispatch lineage for a dispatched run. */
  recordDispatched(principal, runView, meta) {
    const runId = runView?.run_id;
    if (!runId) return;
    const rec = this.trackRun(runId, principal, runView.environment_id);
    if (meta) {
      if (meta.parent_session_id) rec.parent_session_id = meta.parent_session_id;
      if (meta.parent_run_id) rec.parent_run_id = meta.parent_run_id;
      if (meta.label) rec.label = meta.label;
    }
    if (typeof runView.last_seq === 'number' && runView.last_seq > rec.last_seq) rec.last_seq = runView.last_seq;
  }

  /**
   * Reconstruct D6-A parent-child lineage from Go Host Daemon attach/list replay after central restart/reconnect.
   * Authoritative Principal Check (M3 D6-A):
   * - Authoritative principal MUST come from central Environment.principal_id (never from daemon).
   * - Daemon-supplied parent_session_id is treated strictly as an untrusted hint and accepted ONLY after
   *   central verifySessionOwner confirms the session exists and belongs to that authoritative principal.
   */
  async ingestDaemonSummary({ env_id, summary, attached, principalOverride } = {}) {
    const runId = summary?.run_id ?? attached?.run_id;
    if (!runId) return { accepted: false, rejected_parent_session: false };

    let resolvedEnvId = env_id ?? summary?.env_id ?? (this.coordinator?.runs instanceof Map ? this.coordinator.runs.get(runId)?.environment_id : null) ?? null;
    let authoritativePrincipal = principalOverride ?? null;
    if ((!authoritativePrincipal || !resolvedEnvId) && this.store?.db) {
      const bindRow = this.store.db.prepare('SELECT value FROM deployment WHERE key=?').get(`agent_run_binding:${runId}`);
      if (bindRow?.value) {
        try {
          const parsed = JSON.parse(bindRow.value);
          if (!resolvedEnvId && typeof parsed?.environment_id === 'string') resolvedEnvId = parsed.environment_id;
          if (!authoritativePrincipal && typeof parsed?.principal_id === 'string') authoritativePrincipal = parsed.principal_id;
        } catch { /* ignore corrupt binding */ }
      }
    }
    if (!authoritativePrincipal && resolvedEnvId && this.store?.db) {
      const row = this.store.db.prepare('SELECT principal_id FROM workspaces WHERE workspace_id=?').get(resolvedEnvId);
      authoritativePrincipal = row?.principal_id ?? null;
    }
    if (!authoritativePrincipal && resolvedEnvId && this.workspaces && this.store?.principal) {
      try {
        const ws = this.workspaces.get(this.store.principal, resolvedEnvId);
        if (ws) authoritativePrincipal = this.store.principal;
      } catch { /* ignore */ }
    }
    if (!authoritativePrincipal) return { accepted: false, rejected_parent_session: false };

    const rec = this.trackRun(runId, authoritativePrincipal, resolvedEnvId);

    const hintSession = sanitizeUntrustedMeta(summary?.parent_session_id ?? attached?.parent_session_id);
    let rejectedParentSession = false;
    if (hintSession) {
      const verified = this.verifySessionOwner ? await this.verifySessionOwner(authoritativePrincipal, hintSession) : false;
      if (verified === true) {
        rec.parent_session_id = hintSession;
      } else {
        rejectedParentSession = true;
        this.store?.audit?.(authoritativePrincipal, 'agent.lineage_reject', runId, 'forbidden-parent-session', {
          env_id: env_id ?? null,
          parent_session_id: hintSession,
        });
      }
    }

    const hintParentRun = sanitizeUntrustedMeta(summary?.parent_run_id ?? attached?.parent_run_id);
    if (hintParentRun && hintParentRun !== runId) {
      const parentOwned = this.#isRunOwnedBy(authoritativePrincipal, hintParentRun);
      if (parentOwned) rec.parent_run_id = hintParentRun;
    }

    const hintLabel = sanitizeUntrustedMeta(summary?.label ?? attached?.label);
    if (hintLabel && !rec.label) rec.label = hintLabel;

    for (const seqVal of [summary?.last_seq, attached?.last_seq]) {
      if (typeof seqVal === 'number' && seqVal > rec.last_seq) rec.last_seq = seqVal;
    }
    for (const aSeq of [summary?.approval_seq, attached?.approval_seq]) {
      if (typeof aSeq === 'number' && aSeq > rec.approval_seq) rec.approval_seq = aSeq;
    }
    for (const eSeq of [summary?.exit_seq, attached?.exit_seq]) {
      if (typeof eSeq === 'number' && eSeq > rec.exit_seq) rec.exit_seq = eSeq;
    }
    if (Array.isArray(attached?.events)) {
      for (const ev of attached.events) this.recordEvent(runId, ev);
    }
    return { accepted: true, rejected_parent_session: rejectedParentSession };
  }

  #isRunOwnedBy(principal, runId) {
    const existing = this.entries.get(runId);
    if (existing && existing.principal === principal) return true;
    if (this.coordinator && typeof this.coordinator.get === 'function') {
      try { return Boolean(this.coordinator.get(principal, runId)); }
      catch { /* check durable binding below */ }
    }
    if (this.store?.db) {
      const row = this.store.db.prepare('SELECT value FROM deployment WHERE key=?').get(`agent_run_binding:${runId}`);
      if (row?.value) {
        try { return JSON.parse(row.value)?.principal_id === principal; }
        catch { return false; }
      }
    }
    return false;
  }

  /** Wire a DaemonDeployer so every connected DaemonClient sends dispatch meta and replays attached D6-A metadata. */
  hookDaemons(daemons) {
    if (!daemons) return () => {};
    const attachClient = client => {
      if (!client || this.clientHooks.has(client)) return;
      this.clientHooks.add(client);
      client.getStartMeta = () => this.currentDispatchMeta();
      client.onAttachedRun = (env_id, summary, attached) => this.ingestDaemonSummary({ env_id, summary, attached });
    };
    for (const client of daemons.clients?.values?.() ?? []) attachClient(client);
    const unsub = typeof daemons.onClient === 'function' ? daemons.onClient((_hostId, client) => attachClient(client)) : null;
    return () => { if (typeof unsub === 'function') unsub(); };
  }

  seqStateOf(runId) {
    const rec = this.entries.get(runId);
    return rec
      ? { approval_seq: rec.approval_seq, exit_seq: rec.exit_seq, last_seq: rec.last_seq }
      : { approval_seq: 0, exit_seq: 0, last_seq: 0 };
  }

  decorateRun(view) {
    if (!view || typeof view !== 'object') return view;
    const rec = this.entries.get(view.run_id);
    if (!rec) return view;
    return {
      ...view,
      ...(rec.parent_session_id ? { parent_session_id: rec.parent_session_id } : {}),
      ...(rec.parent_run_id ? { parent_run_id: rec.parent_run_id } : {}),
      ...(rec.label ? { label: rec.label } : {}),
      ...(rec.approval_seq > 0 ? { approval_seq: rec.approval_seq } : {}),
      ...(rec.exit_seq > 0 ? { exit_seq: rec.exit_seq } : {}),
    };
  }

  decorateRuns(list) {
    return Array.isArray(list) ? list.map(r => this.decorateRun(r)) : [];
  }

  pruneWorkspace(environmentId) {
    if (!environmentId) return;
    for (const [runId, rec] of this.entries) {
      if (rec.environment_id === environmentId) {
        this.entries.delete(runId);
        const unsub = this.runUnsubs.get(runId);
        if (unsub) { unsub(); this.runUnsubs.delete(runId); }
      }
    }
    this.order = this.order.filter(id => this.entries.has(id));
  }

  dispose() {
    for (const unsub of this.runUnsubs.values()) {
      try { unsub(); } catch { /* ignore */ }
    }
    this.runUnsubs.clear();
    this.entries.clear();
    this.order.length = 0;
  }
}
