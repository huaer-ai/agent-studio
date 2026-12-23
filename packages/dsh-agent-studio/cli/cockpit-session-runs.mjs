// v1.6 Cross-Restart Session & Subagent Run Collector for Session Cockpit.
// Merges live in-memory AgentRunCoordinator runs with persisted Schema-19 run_history records
// (matching session_id, parent_session_id, and descendant root_run_id trees) so subagents survive restarts.

function toCockpitRun(d) {
  return {
    run_id: d.run_id,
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
  };
}

function runSortTs(r) {
  const iso = r?.started_at ?? r?.created_at ?? '';
  const ts = iso ? Date.parse(iso) : 0;
  return Number.isFinite(ts) ? ts : 0;
}

export function collectSessionRuns(principal, sessionId, coordinator, runLineage) {
  const rawAll = coordinator?.list?.(principal, {}) ?? [];
  const allLive = runLineage?.decorateRuns ? runLineage.decorateRuns(rawAll) : rawAll;
  const decorate = r => (r && runLineage?.decorateRun ? runLineage.decorateRun(r, { includeJournal: true }) : r);

  const byId = new Map();
  // 1. Seed with persisted SQLite run_history for this session & its delegated child runs.
  const journal = runLineage?.journal;
  if (journal?.hasTables?.()) {
    const directHist = journal.listHistory(principal, { session_id: sessionId, limit: 25 }) ?? [];
    const childHist = journal.listHistory(principal, { parent_session_id: sessionId, limit: 25 }) ?? [];
    for (const row of [...directHist, ...childHist]) {
      if (row?.run_id && !byId.has(row.run_id)) byId.set(row.run_id, decorate(row));
    }
    const rootIds = [...new Set([...byId.values()].map(r => r.root_run_id || r.run_id).filter(Boolean))].slice(0, 6);
    for (const rootId of rootIds) {
      const descendants = journal.listHistory(principal, { root_run_id: rootId, limit: 25 }) ?? [];
      for (const row of descendants) {
        if (row?.run_id && !byId.has(row.run_id)) byId.set(row.run_id, decorate(row));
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
    ?? ownRuns.find(r => r.state === 'running' || r.state === 'starting')
    ?? null;
  const activeRun = rawActive ? decorate(rawActive) : null;
  const latestRun = activeRun ?? ownRuns.at(-1) ?? merged.at(-1) ?? null;
  const sessionRuns = merged.slice(-20).map(r => toCockpitRun(
    r.run_id === activeRun?.run_id ? activeRun : (r.run_id === latestRun?.run_id ? latestRun : r),
  ));
  return { activeRun, latestRun, sessionRuns };
}
