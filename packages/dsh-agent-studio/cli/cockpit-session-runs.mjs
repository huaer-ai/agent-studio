// v1.6 Cross-Restart Session & Subagent Run Collector for Session Cockpit.
// Merges live in-memory AgentRunCoordinator runs with persisted Schema-19 run_history records
// (matching session_id, parent_session_id, and descendant root_run_id trees) so subagents survive restarts.

import { findCheckpointForRun } from '../git/checkpoint-ops.mjs';
import { resolveReconciledHostIds } from './run-journal-buffer.mjs';

const SAFE_URL_RE = /https:\/\/[^\s"'<>)\]]+/;

function classifyRunError(text) {
  const s = String(text ?? '').toLowerCase();
  if (!s) return 'generic';
  if (/eligib|verify your account|unauthorized|401|not logged in|token expired|invalid_grant|login/.test(s)) return 'auth';
  if (/429|rate.?limit|quota|freeusagelimit|too many requests|retry-after/.test(s)) return 'rate_limit';
  if (/not installed inside this sandbox|cli.*not installed|enoent|127/.test(s)) return 'cli_missing';
  if (/egress|ssrf|403.*policy|proxy/.test(s)) return 'egress';
  return 'generic';
}

function extractRunRecoveryMeta(journal, principal, run) {
  if (!run || !principal || !journal?.hasTables?.() || typeof journal.replayEvents !== 'function') return null;
  const runId = resolveRunId(run);
  if (!runId) return null;
  const isRunning = run.state === 'running' || run.state === 'starting';
  const isFailed = run.state === 'failed';
  if (!isRunning && !isFailed) return null;
  try {
    const afterSeq = Math.max(0, (run.last_seq ?? 0) - 25);
    const res = journal.replayEvents(principal, runId, { after_seq: afterSeq, limit: 25 });
    const evs = Array.isArray(res?.events) ? res.events : [];
    const lastEv = evs.at(-1);
    const lastEventAt = lastEv?.timestamp ?? lastEv?.created_at ?? lastEv?.ts ?? run.updated_at ?? run.started_at ?? null;
    if (!isFailed) return { last_event_at: lastEventAt };
    const chunks = [];
    for (const ev of evs) {
      const d = ev?.data ?? {};
      if (ev.kind === 'error' || ev.kind === 'stderr' || ev.kind === 'exited') {
        const raw = d.text ?? d.message ?? (typeof d.error === 'object' ? d.error?.message : d.error) ?? d.reason ?? '';
        const t = String(raw).trim();
        if (t) chunks.push(t);
      } else if (ev.kind === 'result' && d.result?.error) {
        const re = typeof d.result.error === 'object' ? d.result.error?.message : d.result.error;
        if (re) chunks.push(String(re).trim());
      }
    }
    if (chunks.length === 0 && run.error_code) chunks.push(String(run.error_code).trim());
    const combined = chunks.join('\n').trim();
    const urlMatch = SAFE_URL_RE.exec(combined);
    const cleanUrl = urlMatch ? urlMatch[0].replace(/[.,;]+$/, '') : null;
    const concise = combined.replace(/\s*\n+\s*/g, ' ').slice(0, 320);
    return {
      last_event_at: lastEventAt,
      ...(concise ? { error: concise, error_kind: classifyRunError(combined) } : {}),
      ...(cleanUrl ? { error_url: cleanUrl } : {}),
    };
  } catch (err) {
    if (err?.code !== 'run-not-found') console.warn('agent-studio: cockpit recovery meta probe skipped:', err?.message ?? err);
    return null;
  }
}

function resolveRunId(run) {
  const id = run?.run_id ?? run?.id;
  return typeof id === 'string' && id.trim() ? id.trim() : '';
}

function extractLatestStep(journal, principal, run) {
  if (!run || (run.state !== 'running' && run.state !== 'starting')) return null;
  const runId = resolveRunId(run);
  if (!runId || !principal) return null;
  if (!journal?.hasTables?.() || typeof journal.replayEvents !== 'function') return null;
  try {
    const afterSeq = Math.max(0, (run.last_seq ?? 0) - 25);
    const res = journal.replayEvents(principal, runId, { after_seq: afterSeq, limit: 25 });
    const evs = Array.isArray(res?.events) ? res.events : [];
    for (let i = evs.length - 1; i >= 0; i--) {
      const ev = evs[i];
      if (!ev || (ev.kind !== 'tool_call' && ev.kind !== 'tool_result')) continue;
      const d = ev.data ?? {};
      const part = d.part;
      const name = String(part?.tool ?? d.name ?? d.tool ?? d.type ?? 'tool');
      const rawSummary = part?.state?.title ?? d.summary ?? d.command ?? d.path ?? '';
      const summary = String(rawSummary).replace(/\s+/g, ' ').trim().slice(0, 72);
      const status = ev.kind === 'tool_result'
        ? (d.is_error || d.error || (typeof d.exit_code === 'number' && d.exit_code !== 0) ? 'error' : 'done')
        : String(part?.state?.status ?? d.status ?? 'running');
      return { kind: ev.kind, name, summary, status, seq: ev.seq ?? 0 };
    }
  } catch (err) {
    if (err?.code !== 'run-not-found') {
      console.warn('agent-studio: cockpit latest step probe skipped:', err?.message ?? err);
    }
  }
  return null;
}

function toCockpitRun(d, latestStep = null, recovery = null, checkpointId = null) {
  return {
    run_id: resolveRunId(d),
    session_id: d.session_id,
    parent_session_id: d.parent_session_id ?? null,
    parent_run_id: d.parent_run_id ?? null,
    root_run_id: d.root_run_id ?? null,
    backend: d.backend,
    model: d.model ?? '',
    label: d.label ?? '',
    state: d.state,
    exit_code: d.exit_code ?? null,
    started_at: d.started_at ?? d.created_at ?? null,
    finished_at: d.finished_at ?? null,
    last_seq: d.last_seq ?? 0,
    pending_approval_id: d.pending_approval_id ?? null,
    pending_approval: d.pending_approval ?? null,
    usage_summary: d.usage_summary ?? null,
    diff_summary: d.diff_summary ?? null,
    ...(latestStep ? { latest_step: latestStep } : {}),
    ...(recovery?.last_event_at ? { last_event_at: recovery.last_event_at } : {}),
    ...(recovery?.error ? { error: recovery.error, error_kind: recovery.error_kind ?? 'generic' } : {}),
    ...(recovery?.error_url ? { error_url: recovery.error_url } : {}),
    ...(checkpointId ? { checkpoint_id: checkpointId } : {}),
  };
}

function runSortTs(r) {
  const iso = r?.started_at ?? r?.created_at ?? '';
  const ts = iso ? Date.parse(iso) : 0;
  return Number.isFinite(ts) ? ts : 0;
}

export function collectSessionRuns(principal, sessionId, coordinator, runLineage, { store = null, workspaceId = null } = {}) {
  const rawAll = coordinator?.list?.(principal, {}) ?? [];
  const allLive = runLineage?.decorateRuns ? runLineage.decorateRuns(rawAll) : rawAll;
  const liveIds = new Set(allLive.map(resolveRunId).filter(Boolean));
  const normalize = r => {
    if (!r) return r;
    const rid = resolveRunId(r);
    return rid && !r.run_id ? { ...r, run_id: rid } : r;
  };
  const decorate = r => {
    const norm = normalize(r);
    return norm && runLineage?.decorateRun ? normalize(runLineage.decorateRun(norm, { includeJournal: true })) : norm;
  };

  const byId = new Map();
  // 1. Seed with persisted SQLite run_history for this session & its delegated child runs.
  const journal = runLineage?.journal;
  if (journal?.hasTables?.()) {
    const onlineHostIds = resolveReconciledHostIds(runLineage?.daemons);
    try { journal.reconcileStaleRunning?.(principal, liveIds, { onlineHostIds }); }
    catch (err) { console.warn('agent-studio: cockpit reconcileStaleRunning skipped:', err?.message ?? err); }
    const directHist = journal.listHistory(principal, { session_id: sessionId, limit: 25 }) ?? [];
    const childHist = journal.listHistory(principal, { parent_session_id: sessionId, limit: 25 }) ?? [];
    for (const row of [...directHist, ...childHist]) {
      if (row?.run_id && !byId.has(row.run_id)) {
        const dec = decorate(row);
        byId.set(row.run_id, (!liveIds.has(row.run_id) && (dec.state === 'running' || dec.state === 'starting')) ? { ...dec, state: 'interrupted' } : dec);
      }
    }
    const rootIds = [...new Set([...byId.values()].map(r => r.root_run_id || r.run_id).filter(Boolean))].slice(0, 6);
    for (const rootId of rootIds) {
      const descendants = journal.listHistory(principal, { root_run_id: rootId, limit: 25 }) ?? [];
      for (const row of descendants) {
        if (row?.run_id && !byId.has(row.run_id)) {
          const dec = decorate(row);
          byId.set(row.run_id, (!liveIds.has(row.run_id) && (dec.state === 'running' || dec.state === 'starting')) ? { ...dec, state: 'interrupted' } : dec);
        }
      }
    }
  }

  // 2. Overlay live in-memory runs (authoritative for running state & live pending_approval details).
  const liveDirect = allLive.filter(r => r.session_id === sessionId || r.parent_session_id === sessionId);
  for (const r of liveDirect) byId.set(r.run_id, decorate(r));
  for (const r of allLive) {
    if ((r.parent_run_id && byId.has(r.parent_run_id)) || (r.root_run_id && byId.has(r.root_run_id))) {
      byId.set(r.run_id, decorate(r));
    }
  }

  const merged = [...byId.values()].sort((a, b) => {
    const ta = runSortTs(a);
    const tb = runSortTs(b);
    return ta > 0 && tb > 0 ? ta - tb : 0;
  });
  const ownRuns = merged.filter(r => r.session_id === sessionId);
  const rawActive = coordinator?.activeForSession?.(principal, sessionId)
    ?? ownRuns.find(r => liveIds.has(r.run_id) && (r.state === 'running' || r.state === 'starting'))
    ?? null;
  const rawActiveObj = rawActive ? decorate(rawActive) : null;
  const activeStep = rawActiveObj ? extractLatestStep(journal, principal, rawActiveObj) : null;
  const cpFor = r => (store && workspaceId && r ? (findCheckpointForRun(store, workspaceId, resolveRunId(r))?.id ?? null) : null);
  const activeRecovery = rawActiveObj ? extractRunRecoveryMeta(journal, principal, rawActiveObj) : null;
  const activeRun = rawActiveObj ? toCockpitRun(rawActiveObj, activeStep, activeRecovery, cpFor(rawActiveObj)) : null;
  const rawLatest = activeRun ? null : (ownRuns.at(-1) ?? merged.at(-1) ?? null);
  const latestRecovery = rawLatest ? extractRunRecoveryMeta(journal, principal, rawLatest) : null;
  const latestRun = activeRun ?? (rawLatest ? toCockpitRun(rawLatest, null, latestRecovery, cpFor(rawLatest)) : null);
  const sessionRuns = merged.slice(-20).map(r => {
    const rid = resolveRunId(r);
    if (rid && rid === activeRun?.run_id) return activeRun;
    if (rid && rid === latestRun?.run_id) return latestRun;
    const step = extractLatestStep(journal, principal, r);
    const rec = extractRunRecoveryMeta(journal, principal, r);
    return toCockpitRun(r, step, rec, cpFor(r));
  });
  return { activeRun, latestRun, sessionRuns };
}
