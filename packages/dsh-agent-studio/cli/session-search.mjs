// v3.0 Cross-Host Session Search, Session Pinning & Real Context-Window Usage Meter.
// Zero kernel edits; persists pinned sessions in SQLite deployment KV table.
import { StudioError, fields, requireThat, text } from '../store.mjs';
import { defaultContextWindowForModel } from './dsh-llm-bridge-format.mjs';
import { inspectSession } from './session-inspect.mjs';

export const SESSION_SEARCH_RPC_METHODS = Object.freeze([
  'session.search',
  'session.inspect',
  'session.pin',
]);

const PIN_KV_PREFIX = 'pinned_sessions:';
const MAX_PINNED = 100;
const MAX_SEARCH_LIMIT = 60;

function pinKey(principal) {
  return `${PIN_KV_PREFIX}${principal}`;
}

export function readPinnedSessionIds(store, principal) {
  if (!store?.db || !principal) return [];
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(pinKey(principal));
    if (!row?.value) return [];
    const parsed = JSON.parse(row.value);
    return Array.isArray(parsed) ? parsed.filter(id => typeof id === 'string' && id.trim().length > 0) : [];
  } catch (err) {
    console.warn('agent-studio: pinned sessions read fallback:', err?.message ?? err);
    return [];
  }
}

export function isSessionPinned(store, principal, sessionId) {
  if (!sessionId) return false;
  return readPinnedSessionIds(store, principal).includes(sessionId);
}

function writePinnedSessionIds(store, principal, ids) {
  requireThat(Boolean(store?.db), 'store-unavailable', 'SQLite store is not mounted');
  const unique = [...new Set(ids.filter(id => typeof id === 'string' && id.trim().length > 0))].slice(0, MAX_PINNED);
  if (unique.length === 0) {
    store.db.prepare('DELETE FROM deployment WHERE key=?').run(pinKey(principal));
    return [];
  }
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(pinKey(principal), JSON.stringify(unique));
  return unique;
}

export function toggleSessionPin(principal, input, { store }) {
  fields(input, ['session_id', 'pinned'], ['session_id']);
  const sessionId = text(input.session_id, 'session_id', 160);
  const current = readPinnedSessionIds(store, principal);
  const currentlyPinned = current.includes(sessionId);
  const nextPinned = typeof input.pinned === 'boolean' ? input.pinned : !currentlyPinned;
  const nextList = nextPinned
    ? [sessionId, ...current.filter(id => id !== sessionId)]
    : current.filter(id => id !== sessionId);
  const pinnedIds = writePinnedSessionIds(store, principal, nextList);
  return { session_id: sessionId, pinned: pinnedIds.includes(sessionId), pinned_ids: pinnedIds };
}

function findCatalogContextWindow(codeAgentsCatalog, backend, model) {
  if (!model) return null;
  const normBackend = String(backend ?? '').toLowerCase();
  const bare = model.includes('/') ? model.split('/').pop() : model;
  const agents = Array.isArray(codeAgentsCatalog?.agents)
    ? codeAgentsCatalog.agents
    : (Array.isArray(codeAgentsCatalog?.code_agents) ? codeAgentsCatalog.code_agents : []);
  for (const ag of agents) {
    const agId = String(ag?.id ?? '').toLowerCase();
    if (normBackend && agId && agId !== normBackend && !(normBackend === 'claude' && agId === 'claude-code')) continue;
    for (const m of (Array.isArray(ag?.models) ? ag.models : [])) {
      const mid = typeof m === 'string' ? m : (m?.id ?? '');
      if (mid === model || mid === bare || mid.endsWith(`/${bare}`)) {
        const cw = Number(m?.contextWindow ?? m?.context?.contextWindow ?? 0);
        if (Number.isInteger(cw) && cw > 0) return cw;
      }
    }
  }
  return null;
}

/**
 * Compute real context-window utilization meter from session runs & active model metadata.
 * Uses latest run's prompt/context token footprint when available so multi-turn chats reflect actual context fill.
 */
export function computeSessionContextMeter({ sessionRuns = [], activeRun = null, latestRun = null, sessionPolicy = null, codeAgentsCatalog = null } = {}) {
  const runs = Array.isArray(sessionRuns) ? sessionRuns : [];
  const primary = activeRun ?? latestRun ?? runs[0] ?? null;
  const backend = sessionPolicy?.backend ?? primary?.backend ?? 'dsh';
  const model = sessionPolicy?.model ?? primary?.model ?? '';
  const contextWindow = findCatalogContextWindow(codeAgentsCatalog, backend, model)
    ?? defaultContextWindowForModel(backend, model);

  let sessionTotalTokens = 0;
  let totalCostUsd = 0;
  for (const r of runs) {
    const u = r?.usage_summary;
    if (!u || typeof u !== 'object') continue;
    const t = ((u.input_tokens ?? 0) + (u.output_tokens ?? 0)) || (u.total_tokens ?? 0);
    if (Number.isFinite(t) && t > 0) sessionTotalTokens += t;
    if (typeof u.cost_usd === 'number' && Number.isFinite(u.cost_usd) && u.cost_usd > 0) totalCostUsd += u.cost_usd;
  }

  let usedTokens = 0;
  for (const candidate of [activeRun, latestRun, ...runs]) {
    const u = candidate?.usage_summary;
    if (!u || typeof u !== 'object') continue;
    const latestFootprint = ((u.input_tokens ?? 0) + (u.output_tokens ?? 0)) || (u.total_tokens ?? 0);
    if (Number.isFinite(latestFootprint) && latestFootprint > 0) {
      usedTokens = latestFootprint;
      break;
    }
  }

  const pct = contextWindow > 0 ? Math.min(100, Math.round((usedTokens / contextWindow) * 100)) : 0;
  const level = pct >= 85 ? 'bad' : pct >= 65 ? 'warn' : 'ok';
  return {
    used_tokens: usedTokens,
    session_total_tokens: sessionTotalTokens,
    context_window: contextWindow,
    pct,
    level,
    total_cost_usd: Number(totalCostUsd.toFixed(6)),
    backend,
    model: model || null,
  };
}

function isoMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val) {
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function extractTitleText(raw) {
  if (typeof raw === 'string' && raw.trim()) return raw.trim().slice(0, 140);
  if (raw && typeof raw === 'object') {
    for (const k of ['title', 'text', 'value', 'name']) {
      if (typeof raw[k] === 'string' && raw[k].trim()) return raw[k].trim().slice(0, 140);
    }
  }
  return '';
}

function shortSessionTag(sid) {
  const clean = String(sid ?? '').replace(/^session[-_]/i, '');
  return (clean || String(sid ?? '')).slice(0, 8);
}

function extractSessionTitle(snap, liveSess) {
  const h = liveSess?.header ?? snap?.header ?? {};
  for (const cand of [h.title, snap?.title, h.name, h.firstPrompt, h.summary]) {
    const t = extractTitleText(cand);
    if (t) return t;
  }
  return '';
}

export async function searchCrossHostSessions(principal, input, {
  ctx, router, hosts, workspaces, coordinator, runLineage, store, projects, getSessionPersistence,
}) {
  fields(input, ['query', 'host_id', 'workspace_id', 'environment_id', 'project_id', 'pinned_only', 'limit'], []);
  const query = typeof input.query === 'string' ? input.query.trim().toLowerCase() : '';
  const filterHostId = input.host_id ? text(input.host_id, 'host_id') : '';
  const rawWsId = input.workspace_id ?? input.environment_id;
  const filterWsId = rawWsId ? text(rawWsId, 'workspace_id') : '';
  const filterProjectId = input.project_id ? text(input.project_id, 'project_id', 128) : '';
  const pinnedOnly = input.pinned_only === true;
  const limit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, Number(input.limit) || 25));

  const pinnedList = readPinnedSessionIds(store, principal);
  const pinnedSet = new Set(pinnedList);
  const hostList = hosts?.list ? hosts.list(principal) : [];
  const hostById = new Map(hostList.map(h => [h.host_id, h]));
  const wsList = workspaces?.list ? workspaces.list(principal, { includeRemoved: false }) : [];
  const wsById = new Map(wsList.map(w => [w.workspace_id, w]));
  const wsByAnchor = new Map(wsList.filter(w => w.anchor_path).map(w => [w.anchor_path, w]));
  const projectByWsId = new Map();
  const projList = projects?.list ? projects.list(principal, { includeArchived: true }) : [];
  for (const p of (Array.isArray(projList) ? projList : [])) {
    for (const wid of (Array.isArray(p?.workspace_ids) ? p.workspace_ids : [])) {
      projectByWsId.set(wid, { project_id: p.project_id, project_name: p.name ?? p.project_id });
    }
  }

  const bySession = new Map();
  const ensureEntry = sid => {
    let e = bySession.get(sid);
    if (!e) {
      e = {
        session_id: sid, title: '', pinned: pinnedSet.has(sid), cwd: null,
        workspace_id: null, dsh_workspace_id: null, workspace_name: null,
        project_id: null, project_name: null,
        host_id: null, host_name: null, kind: null, branch: null,
        backend: null, model: null, run_state: null, run_count: 0,
        pending_approval: false, is_super_agent: false, labels: [], updated_ms: 0,
      };
      bySession.set(sid, e);
    }
    return e;
  };

  const attachWorkspace = (entry, cwd, envId) => {
    let ws = envId ? wsById.get(envId) : null;
    if (!ws && cwd) {
      const hit = router?.locate?.(cwd);
      if (hit?.anchor) {
        ws = workspaces?.byAnchor?.(principal, hit.anchor) ?? wsByAnchor.get(hit.anchor) ?? null;
      }
    }
    if (!ws) return;
    const host = hostById.get(ws.host_id);
    const proj = projectByWsId.get(ws.workspace_id) ?? null;
    entry.workspace_id = ws.workspace_id;
    entry.dsh_workspace_id = ws.dsh_workspace_id ?? null;
    entry.workspace_name = ws.name ?? null;
    entry.project_id = proj?.project_id ?? null;
    entry.project_name = proj?.project_name ?? null;
    entry.host_id = ws.host_id ?? null;
    entry.host_name = host?.name ?? ws.host_id ?? null;
    entry.kind = ws.kind ?? null;
    entry.branch = ws.worktree?.branch ?? null;
  };

  // 1. Persisted DSH sessions (header snapshots, zero log disk reads)
  const sp = getSessionPersistence?.();
  if (sp && typeof sp.list === 'function') {
    try {
      const stored = await sp.list();
      for (const snap of (Array.isArray(stored) ? stored : [])) {
        const sid = snap?.id ?? snap?.sessionId ?? snap?.header?.id;
        if (!sid || String(sid).startsWith('subagent-')) continue;
        const entry = ensureEntry(sid);
        const cwd = snap?.header?.cwd ?? snap?.cwd ?? null;
        if (cwd && !entry.cwd) entry.cwd = cwd;
        const title = extractSessionTitle(snap, null);
        if (title) entry.title = title;
        if (snap?.header?.agent === 'agent-studio-super-agent' || snap?.header?.agentPreset === 'super-agent') entry.is_super_agent = true;
        const ts = Math.max(isoMs(snap?.updatedAt), isoMs(snap?.header?.updatedAt), isoMs(snap?.header?.createdAt));
        if (ts > entry.updated_ms) entry.updated_ms = ts;
        attachWorkspace(entry, cwd, null);
      }
    } catch (err) {
      console.warn('agent-studio: sessionPersistence.list skipped:', err?.message ?? err);
    }
  }

  // 2. Live in-memory DSH sessions
  if (ctx?.sessions && typeof ctx.sessions.entries === 'function') {
    for (const [sid, liveSess] of ctx.sessions.entries()) {
      if (!sid || String(sid).startsWith('subagent-')) continue;
      const entry = ensureEntry(sid);
      const cwd = liveSess?.header?.cwd ?? null;
      if (cwd) entry.cwd = cwd;
      const title = extractSessionTitle(null, liveSess);
      if (title) entry.title = title;
      if (liveSess?.header?.agent === 'agent-studio-super-agent' || liveSess?.agent === 'agent-studio-super-agent') entry.is_super_agent = true;
      const ts = Math.max(isoMs(liveSess?.updatedAt), isoMs(liveSess?.header?.updatedAt), isoMs(liveSess?.header?.createdAt));
      if (ts > entry.updated_ms) entry.updated_ms = ts;
      attachWorkspace(entry, cwd, null);
    }
  }

  // 3. Enrich with live + persisted AgentRuns (backend, model, state, labels, pending approvals)
  const allRuns = [];
  if (coordinator?.list) allRuns.push(...coordinator.list(principal));
  if (runLineage?.journal?.hasTables?.()) {
    try { allRuns.push(...runLineage.journal.listHistory(principal, { limit: 200 })); }
    catch (err) { console.warn('agent-studio: session search run history skipped:', err?.message ?? err); }
  }
  const seenRunIds = new Set();
  for (const r of allRuns) {
    if (!r?.run_id || seenRunIds.has(r.run_id)) continue;
    seenRunIds.add(r.run_id);
    const sid = r.parent_session_id || (r.session_id && !String(r.session_id).startsWith('subagent-') ? r.session_id : null);
    if (!sid) continue;
    const entry = ensureEntry(sid);
    entry.run_count += 1;
    if (r.pending_approval_id) entry.pending_approval = true;
    if (r.label && entry.labels.length < 4 && !entry.labels.includes(r.label)) entry.labels.push(r.label);
    const ts = Math.max(isoMs(r.finished_at), isoMs(r.started_at), isoMs(r.updated_at));
    if (ts >= entry.updated_ms) {
      entry.updated_ms = ts;
      if (r.backend) entry.backend = r.backend;
      if (r.model) entry.model = r.model;
      if (r.state) entry.run_state = r.state;
    } else if (r.state === 'running' || r.state === 'starting') {
      entry.run_state = r.state;
    }
    if (!entry.workspace_id && r.environment_id) attachWorkspace(entry, null, r.environment_id);
  }

  // 4. Hydrate durable DSH session titles via ctx.sessionQuery.readTitleSnapshots (and live ctx.sessionTitle)
  const sessionQuery = ctx?.get?.('sessionQuery') ?? ctx?.sessionQuery;
  const sessionTitleSvc = ctx?.get?.('sessionTitle') ?? ctx?.sessionTitle;
  const candidateEntries = [...bySession.values()].filter(e => e.workspace_id || e.is_super_agent || e.run_count > 0 || e.pinned);
  if (sessionTitleSvc && typeof sessionTitleSvc.get === 'function' && ctx?.sessions) {
    for (const e of candidateEntries) {
      if (e.title) continue;
      const liveSess = ctx.sessions.get?.(e.session_id);
      if (!liveSess) continue;
      try {
        const t = extractTitleText(sessionTitleSvc.get(liveSess));
        if (t) e.title = t;
      } catch (err) { console.warn('agent-studio: sessionTitle.get skipped:', err?.message ?? err); }
    }
  }
  const untitledIds = candidateEntries.filter(e => !e.title).map(e => e.session_id).slice(0, 80);
  if (untitledIds.length > 0 && sessionQuery && typeof sessionQuery.readTitleSnapshots === 'function') {
    try {
      const snaps = await sessionQuery.readTitleSnapshots(untitledIds);
      if (Array.isArray(snaps)) {
        snaps.forEach((res, idx) => {
          const sid = res?.value?.session?.id ?? untitledIds[idx];
          const entry = sid ? bySession.get(sid) : null;
          if (!entry || entry.title) return;
          const t = extractTitleText(res?.status === 'fulfilled' ? res.value?.title : res?.title);
          if (t) entry.title = t;
        });
      }
    } catch (err) {
      console.warn('agent-studio: sessionQuery.readTitleSnapshots skipped:', err?.message ?? err);
    }
  }

  const tokens = query ? query.split(/\s+/).filter(Boolean) : [];
  const results = [];
  for (const e of candidateEntries) {
    if (filterHostId && e.host_id !== filterHostId) continue;
    if (filterWsId && e.workspace_id !== filterWsId) continue;
    if (filterProjectId === '__none__' && (e.project_id || e.is_super_agent)) continue;
    if (filterProjectId && filterProjectId !== '__none__' && e.project_id !== filterProjectId) continue;
    if (pinnedOnly && !e.pinned) continue;
    if (tokens.length > 0) {
      const hay = [
        e.title, e.session_id, e.workspace_name, e.project_name, e.host_name, e.kind, e.branch,
        e.backend, e.model, e.run_state, ...e.labels, e.is_super_agent ? 'super-agent' : '',
      ].filter(Boolean).join(' ').toLowerCase();
      if (!tokens.every(tok => hay.includes(tok))) continue;
    }
    results.push({
      session_id: e.session_id,
      title: e.title || (e.is_super_agent ? 'Super Agent Session' : (e.workspace_name ? `${e.workspace_name} · ${shortSessionTag(e.session_id)}` : shortSessionTag(e.session_id))),
      pinned: e.pinned,
      workspace_id: e.workspace_id,
      dsh_workspace_id: e.dsh_workspace_id,
      workspace_name: e.workspace_name,
      project_id: e.project_id,
      project_name: e.project_name,
      host_id: e.host_id,
      host_name: e.host_name,
      kind: e.kind,
      branch: e.branch,
      backend: e.backend,
      model: e.model,
      run_state: e.run_state,
      run_count: e.run_count,
      pending_approval: e.pending_approval,
      is_super_agent: e.is_super_agent,
      updated_at: e.updated_ms > 0 ? new Date(e.updated_ms).toISOString() : null,
      _sort_ms: e.updated_ms,
    });
  }

  results.sort((a, b) => {
    const score = x => (x.pending_approval ? 40 : 0) + (x.run_state === 'running' ? 20 : 0) + (x.pinned ? 10 : 0);
    const diff = score(b) - score(a);
    return diff !== 0 ? diff : (b._sort_ms - a._sort_ms);
  });

  const sessions = results.slice(0, limit).map(({ _sort_ms: _ignored, ...rest }) => rest);
  return { sessions, total: results.length, pinned_ids: pinnedList };
}

export async function dispatchSessionSearchRpc(method, input, principal, deps) {
  switch (method) {
    case 'session.search': return searchCrossHostSessions(principal, input, deps);
    case 'session.inspect': return inspectSession(principal, input, deps);
    case 'session.pin': return toggleSessionPin(principal, input, deps);
    default: throw new StudioError('unknown-method');
  }
}
