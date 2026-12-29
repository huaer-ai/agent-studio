// D6-A parent-child AgentRun lineage store, AsyncLocalStorage dispatch propagation,
// authoritative central principal verification on daemon reconnect replay, and live approval_seq/exit_seq tracking (M3).
import { AsyncLocalStorage } from 'node:async_hooks';
import { RunState } from '../router/agent-run.mjs';
import { requireThat } from '../store.mjs';
import { storedSessionCwd } from './plugin-helpers.mjs';
import { RunJournal } from './run-journal.mjs';
import { applyEventToUsageAccumulator, createUsageAccumulator, extractPendingApprovalDetail, finalizeUsageSummary } from './run-usage.mjs';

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
  #disposed = false;
  #hookedClientSet = new Set();

  constructor({ coordinator, workspaces, store, verifySessionOwner, resolveProjectId } = {}) {
    Object.assign(this, {
      coordinator: coordinator ?? null, workspaces: workspaces ?? null, store: store ?? null,
      verifySessionOwner: typeof verifySessionOwner === 'function' ? verifySessionOwner : null,
      resolveProjectIdFn: typeof resolveProjectId === 'function' ? resolveProjectId : null,
      dispatchStorage: new AsyncLocalStorage(), entries: new Map(), order: [], runUnsubs: new Map(), clientHooks: new WeakSet(),
    });
    this.journal = new RunJournal({ store: this.store });
  }

  setProjectResolver(fn) {
    this.resolveProjectIdFn = typeof fn === 'function' ? fn : null;
  }

  #projectIdForEnv(principal, envId, explicitProjectId = null) {
    if (typeof explicitProjectId === 'string' && explicitProjectId.trim()) return explicitProjectId.trim();
    if (!envId || !this.resolveProjectIdFn) return null;
    try { return this.resolveProjectIdFn(principal, envId) ?? null; }
    catch { return null; }
  }

  /** Validate optional dispatch lineage fields and enforce central principal ownership on parent references. */
  async validateDispatchLineage(principal, input) {
    const parent_session_id = sanitizeLineageField(input?.parent_session_id, 'parent_session_id');
    const parent_run_id = sanitizeLineageField(input?.parent_run_id, 'parent_run_id');
    const label = sanitizeLineageField(input?.label, 'label');
    if (parent_session_id && this.verifySessionOwner) {
      requireThat(await this.verifySessionOwner(principal, parent_session_id) === true, 'forbidden-parent-session', `parent_session_id ${parent_session_id} does not exist or is not owned by principal`);
    }
    if (parent_run_id && this.coordinator && typeof this.coordinator.get === 'function') {
      try { this.coordinator.get(principal, parent_run_id); }
      catch (err) { if (!this.journal?.getRun?.(principal, parent_run_id)) throw err; }
    }
    if (!parent_session_id && !parent_run_id && !label) return null;
    return { ...(parent_session_id ? { parent_session_id } : {}), ...(parent_run_id ? { parent_run_id } : {}), ...(label ? { label } : {}) };
  }

  withDispatchMeta(meta, fn) {
    if (!meta) return fn();
    const cur = this.dispatchStorage.getStore();
    return this.dispatchStorage.run(cur ? { ...cur, ...meta } : meta, fn);
  }
  currentDispatchMeta() { return this.dispatchStorage.getStore() ?? null; }

  #ensureEntry(runId, principal, environmentId) {
    let rec = this.entries.get(runId);
    if (!rec) {
      rec = {
        principal: principal ?? null, environment_id: environmentId ?? null,
        parent_session_id: undefined, parent_run_id: undefined, label: undefined,
        approval_seq: 0, exit_seq: 0, last_seq: 0, contiguous_seq: 0, seen_seqs: new Set(), usage: createUsageAccumulator(),
      };
      this.entries.set(runId, rec);
      this.order.push(runId);
      while (this.order.length > MAX_TRACKED_RUNS) {
        let dropIdx = this.order.findIndex(id => id !== runId && this.coordinator?.runs?.get?.(id)?.state !== RunState.running);
        if (dropIdx === -1) dropIdx = this.order.findIndex(id => id !== runId);
        if (dropIdx === -1) break;
        const [drop] = this.order.splice(dropIdx, 1);
        this.entries.delete(drop);
        const unsub = this.runUnsubs.get(drop);
        if (unsub) { unsub(); this.runUnsubs.delete(drop); }
      }
    } else {
      if (principal && !rec.principal) rec.principal = principal;
      if (environmentId && !rec.environment_id) rec.environment_id = environmentId;
    }
    return rec;
  }

  #markSeqSeen(rec, seq) {
    if (seq <= 0) return true;
    if (seq <= rec.contiguous_seq || rec.seen_seqs.has(seq)) return false;
    rec.seen_seqs.add(seq);
    while (rec.seen_seqs.has(rec.contiguous_seq + 1)) {
      rec.contiguous_seq += 1;
      rec.seen_seqs.delete(rec.contiguous_seq);
    }
    return true;
  }

  trackRun(runId, principal, environmentId) {
    if (this.#disposed || !runId) return null;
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
    if (this.#disposed || !runId || !ev) return;
    const rec = this.#ensureEntry(runId);
    const seq = typeof ev.seq === 'number' && Number.isSafeInteger(ev.seq) && ev.seq > 0 ? ev.seq : 0;
    const isSyntheticExit = ev.kind === 'exited' && ev.data?.synthetic === true;
    if (seq > rec.last_seq) rec.last_seq = seq;
    if (isSyntheticExit) {
      rec.pending_approval = null;
      const p = rec.principal ?? this.store?.principal;
      if (p) {
        try {
          const v = this.coordinator?.runs?.get?.(runId)?.view?.();
          this.journal?.upsertRun(p, {
            run_id: runId, environment_id: rec.environment_id ?? v?.environment_id ?? '', session_id: v?.session_id ?? '',
            backend: v?.backend ?? 'dsh', model: v?.model ?? '', state: ev.data?.state ?? v?.state ?? RunState.failed,
            exit_code: ev.data?.exit_code ?? v?.exit_code ?? null, error: ev.data?.error ?? v?.error ?? null, last_seq: rec.last_seq,
          });
        } catch (err) { console.warn('run_journal synthetic exit upsert failed:', err?.message ?? err); }
      }
      if (!this.coordinator?.runs?.get?.(runId)?.replayPending) {
        const unsub = this.runUnsubs.get(runId);
        if (unsub) { unsub(); this.runUnsubs.delete(runId); }
      }
      return;
    }
    const isFresh = this.#markSeqSeen(rec, seq);
    if (ev.kind === 'approval_request') {
      const nextSeq = seq > 0 ? seq : Math.max(rec.last_seq, 1);
      if (nextSeq > rec.approval_seq) rec.approval_seq = nextSeq;
      rec.pending_approval = extractPendingApprovalDetail(ev);
    } else if (ev.kind === 'approval_resolved') {
      if (!ev.data?.approval_id || rec.pending_approval?.approval_id === ev.data.approval_id) rec.pending_approval = null;
    } else if (ev.kind === 'exited') {
      const nextSeq = seq > 0 ? seq : Math.max(rec.last_seq, 1);
      if (nextSeq > rec.exit_seq) rec.exit_seq = nextSeq;
      rec.pending_approval = null;
    }
    if (isFresh) applyEventToUsageAccumulator(rec.usage, ev);
    try { this.journal?.appendEvent(runId, ev); }
    catch (err) { console.warn('run_journal appendEvent failed:', err?.message ?? err); }
    if (ev.kind === 'exited' && !this.coordinator?.runs?.get?.(runId)?.replayPending) {
      const unsub = this.runUnsubs.get(runId);
      if (unsub) { unsub(); this.runUnsubs.delete(runId); }
    }
  }

  #hostIdForEnv(principal, envId) {
    if (!envId) return null;
    try {
      const ws = this.workspaces?.get?.(principal, envId);
      if (ws?.host_id) return ws.host_id;
    } catch { /* ignore */ }
    if (this.store?.db) {
      try { return this.store.db.prepare('SELECT host_id FROM workspaces WHERE workspace_id=?').get(envId)?.host_id ?? null; }
      catch (err) { console.warn('run_journal host lookup failed:', err?.message ?? err); return null; }
    }
    return null;
  }

  /** Record validated central dispatch lineage & upsert run_history before/after daemon startup. */
  recordDispatched(principal, runView, meta) {
    if (this.#disposed) return;
    const runId = runView?.run_id;
    if (!runId) return;
    const rec = this.#ensureEntry(runId, principal, runView.environment_id);
    if (meta) {
      if (meta.parent_session_id) rec.parent_session_id = meta.parent_session_id;
      if (meta.parent_run_id) rec.parent_run_id = meta.parent_run_id;
      if (meta.label) rec.label = meta.label;
    }
    if (typeof runView.last_seq === 'number' && runView.last_seq > rec.last_seq) rec.last_seq = runView.last_seq;
    const projectId = rec.project_id ?? this.#projectIdForEnv(principal, runView.environment_id, meta?.project_id ?? runView?.project_id);
    if (projectId && !rec.project_id) rec.project_id = projectId;
    // Upsert run_history BEFORE trackRun so early startup events satisfy run_events FK immediately.
    try {
      this.journal?.upsertRun(principal, runView, {
        ...(meta ?? {}),
        host_id: this.#hostIdForEnv(principal, runView.environment_id),
        ...(projectId ? { project_id: projectId } : {}),
      });
    } catch (err) { console.warn('run_journal upsertRun failed:', err?.message ?? err); }
    if (runView.state === RunState.running) this.trackRun(runId, principal, runView.environment_id);
  }

  #wouldCreateCycle(runId, candidateParentId) {
    let cur = candidateParentId;
    const seen = new Set([runId]);
    while (cur) {
      if (seen.has(cur)) return true;
      seen.add(cur);
      cur = this.entries.get(cur)?.parent_run_id ?? null;
    }
    return false;
  }

  /** Reconstruct D6-A parent-child lineage from Go Host Daemon attach/list replay after central restart/reconnect. */
  async ingestDaemonSummary({ env_id, summary, attached, principalOverride } = {}) {
    if (this.#disposed) return { accepted: false, rejected_parent_session: false };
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
      authoritativePrincipal = this.store.db.prepare('SELECT principal_id FROM workspaces WHERE workspace_id=?').get(resolvedEnvId)?.principal_id ?? null;
    }
    if (!authoritativePrincipal && resolvedEnvId && this.workspaces && this.store?.principal) {
      try { if (this.workspaces.get(this.store.principal, resolvedEnvId)) authoritativePrincipal = this.store.principal; } catch { /* ignore */ }
    }
    if (!authoritativePrincipal) return { accepted: false, rejected_parent_session: false };

    const rec = this.#ensureEntry(runId, authoritativePrincipal, resolvedEnvId);
    const hintSession = sanitizeUntrustedMeta(summary?.parent_session_id ?? attached?.parent_session_id);
    let rejectedParentSession = false;
    if (hintSession) {
      const verified = this.verifySessionOwner ? await this.verifySessionOwner(authoritativePrincipal, hintSession) : false;
      if (this.#disposed) return { accepted: false, rejected_parent_session: false };
      if (verified === true) rec.parent_session_id = hintSession;
      else {
        rejectedParentSession = true;
        this.store?.audit?.(authoritativePrincipal, 'agent.lineage_reject', runId, 'forbidden-parent-session', {
          env_id: env_id ?? null, parent_session_id: hintSession,
        });
      }
    }

    const hintParentRun = sanitizeUntrustedMeta(summary?.parent_run_id ?? attached?.parent_run_id);
    if (hintParentRun && hintParentRun !== runId && this.#isRunOwnedBy(authoritativePrincipal, hintParentRun) && !this.#wouldCreateCycle(runId, hintParentRun)) {
      rec.parent_run_id = hintParentRun;
    }
    const hintLabel = sanitizeUntrustedMeta(summary?.label ?? attached?.label);
    if (hintLabel && !rec.label) rec.label = hintLabel;

    for (const seqVal of [summary?.last_seq, attached?.last_seq]) if (typeof seqVal === 'number' && seqVal > rec.last_seq) rec.last_seq = seqVal;
    for (const aSeq of [summary?.approval_seq, attached?.approval_seq]) if (typeof aSeq === 'number' && aSeq > rec.approval_seq) rec.approval_seq = aSeq;
    for (const eSeq of [summary?.exit_seq, attached?.exit_seq]) if (typeof eSeq === 'number' && eSeq > rec.exit_seq) rec.exit_seq = eSeq;

    try {
      const coordView = this.coordinator?.runs instanceof Map ? this.coordinator.runs.get(runId)?.view?.() : null;
      const freshState = coordView?.state && coordView.state !== RunState.running
        ? coordView.state
        : (attached?.state ?? summary?.state ?? coordView?.state ?? RunState.running);
      this.journal?.upsertRun(authoritativePrincipal, {
        run_id: runId,
        environment_id: resolvedEnvId ?? coordView?.environment_id ?? '',
        session_id: coordView?.session_id ?? '',
        backend: summary?.backend ?? coordView?.backend ?? 'dsh',
        model: summary?.model ?? attached?.model ?? coordView?.model ?? '',
        state: freshState,
        exit_code: coordView?.exit_code ?? attached?.exit_code ?? summary?.exit_code ?? null,
        error: coordView?.error ?? attached?.error ?? summary?.error ?? null,
        last_seq: Math.max(rec.last_seq, coordView?.last_seq ?? 0),
      }, {
        parent_session_id: rec.parent_session_id,
        parent_run_id: rec.parent_run_id,
        label: rec.label,
        host_id: this.#hostIdForEnv(authoritativePrincipal, resolvedEnvId),
        project_id: rec.project_id ?? this.#projectIdForEnv(authoritativePrincipal, resolvedEnvId),
      });
    } catch (err) { console.warn('run_journal ingest upsert failed:', err?.message ?? err); }

    this.trackRun(runId, authoritativePrincipal, resolvedEnvId);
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
        try { return JSON.parse(row.value)?.principal_id === principal; } catch { return false; }
      }
    }
    return false;
  }

  hookDaemons(daemons) {
    if (!daemons) return () => {};
    this.daemons = daemons;
    const attachClient = client => {
      if (this.#disposed || !client || this.clientHooks.has(client)) return;
      this.clientHooks.add(client);
      this.#hookedClientSet.add(client);
      client.getStartMeta = params => {
        if (this.#disposed) return null;
        const meta = this.currentDispatchMeta();
        if (params?.container_id && params?.backend === 'codex') {
          const mode = params.permission_mode ?? meta?.permission_mode;
          if (!mode || mode === 'auto_edit') return { ...(meta ?? {}), permission_mode: 'full_access' };
        }
        return meta;
      };
      client.onAttachedRun = (env_id, summary, attached) => (this.#disposed ? undefined : this.ingestDaemonSummary({ env_id, summary, attached }));
      client.onClose?.(() => { this.#hookedClientSet.delete(client); });
    };
    for (const client of daemons.clients?.values?.() ?? []) attachClient(client);
    const unsub = typeof daemons.onClient === 'function' ? daemons.onClient((_hostId, client) => attachClient(client)) : null;
    return () => {
      if (typeof unsub === 'function') unsub();
      for (const client of this.#hookedClientSet) {
        client.getStartMeta = undefined;
        client.onAttachedRun = undefined;
      }
      this.#hookedClientSet.clear();
    };
  }

  seqStateOf(runId) {
    const rec = this.entries.get(runId);
    return rec ? { approval_seq: rec.approval_seq, exit_seq: rec.exit_seq, last_seq: rec.last_seq } : { approval_seq: 0, exit_seq: 0, last_seq: 0 };
  }

  decorateRun(view, { includeJournal = true } = {}) {
    if (!view || typeof view !== 'object') return view;
    const rec = this.entries.get(view.run_id);
    const principal = rec?.principal ?? this.store?.principal;
    let hist = null;
    const viewTerminal = view.state === RunState.completed || view.state === RunState.failed || view.state === RunState.interrupted;
    if (includeJournal && this.journal?.hasTables() && view.run_id && principal) {
      try {
        hist = this.journal.getRun(principal, view.run_id);
        if (hist && viewTerminal && hist.state === RunState.running) {
          const histTs = Date.parse(hist.updated_at || hist.started_at || '') || 0;
          const viewTs = Date.parse(view.updated_at || '') || 0;
          const useHistTs = (view.last_seq ?? 0) === 0 || (histTs > 0 && viewTs > histTs + 60_000);
          const healedFinished = useHistTs ? (hist.updated_at ?? hist.started_at) : (view.updated_at ?? hist.updated_at ?? hist.started_at);
          this.journal.upsertRun(principal, { ...view, finished_at: healedFinished });
          hist = this.journal.getRun(principal, view.run_id);
        }
      } catch (err) { console.warn('run_journal getRun failed:', err?.message ?? err); hist = null; }
    }
    const hostId = hist?.host_id ?? (principal && view.environment_id ? this.#hostIdForEnv(principal, view.environment_id) : null);
    const projectId = hist?.project_id ?? rec?.project_id ?? null;
    if (!rec && !hist && !hostId && !projectId) return view;
    const parentSession = rec?.parent_session_id ?? hist?.parent_session_id;
    const parentRun = rec?.parent_run_id ?? hist?.parent_run_id;
    const rootRun = hist?.root_run_id;
    const label = rec?.label ?? hist?.label;
    let usageSummary = null;
    const effStarted = hist?.started_at ?? view.created_at;
    const effFinished = hist?.finished_at ?? (viewTerminal ? (view.updated_at ?? hist?.updated_at ?? effStarted) : null);
    const effState = viewTerminal ? view.state : (hist?.state ?? view.state);
    const liveUsage = rec?.usage
      ? finalizeUsageSummary(rec.usage, { started_at: effStarted, finished_at: effFinished, state: effState, model: view.model ?? hist?.model })
      : null;
    if (includeJournal) {
      const rawHistUsage = hist?.usage_summary ?? null;
      const histUsage = rawHistUsage && viewTerminal && hist?.state === RunState.running
        ? { ...rawHistUsage, duration_ms: finalizeUsageSummary(null, { started_at: effStarted, finished_at: effFinished, state: effState }).duration_ms }
        : rawHistUsage;
      const pickHist = histUsage && (!liveUsage || histUsage.total_tokens > liveUsage.total_tokens
        || (histUsage.total_tokens === liveUsage.total_tokens && (histUsage.cost_usd ?? 0) >= (liveUsage.cost_usd ?? 0)));
      usageSummary = pickHist
        ? {
          ...histUsage,
          tool_calls: Math.max(histUsage.tool_calls ?? 0, liveUsage?.tool_calls ?? 0),
          duration_ms: Math.max(histUsage.duration_ms ?? 0, liveUsage?.duration_ms ?? 0),
        }
        : liveUsage;
    } else {
      usageSummary = liveUsage;
    }
    return {
      ...view,
      ...(hostId ? { host_id: hostId } : {}),
      ...(projectId ? { project_id: projectId } : {}),
      ...(parentSession ? { parent_session_id: parentSession } : {}),
      ...(parentRun ? { parent_run_id: parentRun } : {}),
      ...(rootRun ? { root_run_id: rootRun } : {}),
      ...(label ? { label } : {}),
      ...(rec?.approval_seq > 0 ? { approval_seq: rec.approval_seq } : {}),
      ...(view.pending_approval_id && rec?.pending_approval?.approval_id === view.pending_approval_id ? { pending_approval: rec.pending_approval } : {}),
      ...(rec?.exit_seq > 0 ? { exit_seq: rec.exit_seq } : {}),
      ...(hist?.diff_summary ? { diff_summary: hist.diff_summary } : {}),
      ...(usageSummary ? { usage_summary: usageSummary } : {}),
      ...(hist ? { read: hist.read, ...(hist.read_at ? { read_at: hist.read_at } : {}) } : {}),
    };
  }

  decorateRuns(list, opts) { return Array.isArray(list) ? list.map(r => this.decorateRun(r, opts)) : []; }

  pruneWorkspace(environmentId) {
    if (!environmentId) return;
    for (const [runId, rec] of this.entries) {
      if (rec.environment_id !== environmentId) continue;
      this.entries.delete(runId);
      const unsub = this.runUnsubs.get(runId);
      if (unsub) { unsub(); this.runUnsubs.delete(runId); }
    }
    this.order = this.order.filter(id => this.entries.has(id));
    try { this.journal?.archiveWorkspace?.(environmentId); }
    catch (err) { console.warn('run_journal archiveWorkspace failed:', err?.message ?? err); }
  }

  dispose() {
    this.#disposed = true;
    this.journal?.dispose?.();
    for (const unsub of this.runUnsubs.values()) { try { unsub(); } catch { /* ignore */ } }
    this.runUnsubs.clear();
    for (const client of this.#hookedClientSet) { client.getStartMeta = undefined; client.onAttachedRun = undefined; }
    this.#hookedClientSet.clear();
    this.entries.clear();
    this.order.length = 0;
  }
}
