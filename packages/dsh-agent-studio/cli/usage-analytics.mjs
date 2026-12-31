// v2.3 Daily / Project / Model Cost & Usage Trend Analytics + Soft Budget Alerts (P2-6B).
// Aggregates persisted SQLite RunJournal history (`run_history`) + live runs into daily series,
// workspace/project breakdowns, backend/model breakdowns, and configurable daily/monthly USD alerts.
import { requireThat, text } from '../store.mjs';
import { resolveReconciledHostIds } from './run-journal-buffer.mjs';
import { BudgetLedger, effectiveRunCostUsd } from './budget-ledger.mjs';

const BUDGET_KV_KEY = 'studio_usage_budget';
const DAY_MS = 86_400_000;

function roundUsd(n) {
  return Math.round((Number(n) || 0) * 1e6) / 1e6;
}

function posNum(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

function utcDayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function budgetKvKey(principal) {
  const scope = typeof principal === 'string' && principal.trim() ? principal.trim() : 'owner';
  return `${BUDGET_KV_KEY}:${scope}`;
}

function isDefaultOwner(store, principal) {
  const def = store?.principal ?? 'owner';
  return !principal || principal === def;
}

export function readUsageBudget(store, principal = undefined) {
  const empty = { daily_usd: 0, monthly_usd: 0, hard_daily_usd: 0, hard_monthly_usd: 0, enforce_hard_limit: false, updated_at: null };
  if (!store?.db) return empty;
  try {
    const row = (principal ? store.db.prepare('SELECT value FROM deployment WHERE key=?').get(budgetKvKey(principal)) : null)
      ?? (isDefaultOwner(store, principal) ? store.db.prepare('SELECT value FROM deployment WHERE key=?').get(BUDGET_KV_KEY) : null);
    if (!row?.value) return empty;
    const parsed = JSON.parse(row.value);
    const hardDaily = posNum(Number(parsed?.hard_daily_usd));
    const hardMonthly = posNum(Number(parsed?.hard_monthly_usd));
    const enforce = typeof parsed?.enforce_hard_limit === 'boolean'
      ? parsed.enforce_hard_limit
      : (hardDaily > 0 || hardMonthly > 0);
    return {
      daily_usd: posNum(Number(parsed?.daily_usd)),
      monthly_usd: posNum(Number(parsed?.monthly_usd)),
      hard_daily_usd: hardDaily,
      hard_monthly_usd: hardMonthly,
      enforce_hard_limit: enforce,
      updated_at: typeof parsed?.updated_at === 'string' ? parsed.updated_at : null,
    };
  } catch (err) {
    console.warn('agent-studio: usage budget read fallback:', err?.message ?? err);
    return empty;
  }
}

export function saveUsageBudget(principal, input, { store }) {
  requireThat(Boolean(store?.db), 'store-unavailable', 'SQLite store is not mounted');
  const prev = readUsageBudget(store, principal);
  const daily = input.daily_usd !== undefined ? Number(input.daily_usd) : prev.daily_usd;
  const monthly = input.monthly_usd !== undefined ? Number(input.monthly_usd) : prev.monthly_usd;
  const hardDaily = input.hard_daily_usd !== undefined ? Number(input.hard_daily_usd) : prev.hard_daily_usd;
  const hardMonthly = input.hard_monthly_usd !== undefined ? Number(input.hard_monthly_usd) : prev.hard_monthly_usd;
  requireThat(Number.isFinite(daily) && daily >= 0 && daily <= 100_000, 'invalid-input', 'daily_usd must be between 0 and 100000');
  requireThat(Number.isFinite(monthly) && monthly >= 0 && monthly <= 1_000_000, 'invalid-input', 'monthly_usd must be between 0 and 1000000');
  requireThat(Number.isFinite(hardDaily) && hardDaily >= 0 && hardDaily <= 100_000, 'invalid-input', 'hard_daily_usd must be between 0 and 100000');
  requireThat(Number.isFinite(hardMonthly) && hardMonthly >= 0 && hardMonthly <= 1_000_000, 'invalid-input', 'hard_monthly_usd must be between 0 and 1000000');
  const nextHardDaily = roundUsd(hardDaily);
  const nextHardMonthly = roundUsd(hardMonthly);
  const enforce = input.enforce_hard_limit !== undefined
    ? Boolean(input.enforce_hard_limit)
    : (input.hard_daily_usd !== undefined || input.hard_monthly_usd !== undefined
      ? (nextHardDaily > 0 || nextHardMonthly > 0)
      : prev.enforce_hard_limit);
  const next = {
    daily_usd: roundUsd(daily),
    monthly_usd: roundUsd(monthly),
    hard_daily_usd: nextHardDaily,
    hard_monthly_usd: nextHardMonthly,
    enforce_hard_limit: enforce,
    updated_at: new Date().toISOString(),
  };
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(budgetKvKey(principal), JSON.stringify(next));
  if (isDefaultOwner(store, principal)) store.db.prepare('DELETE FROM deployment WHERE key=?').run(BUDGET_KV_KEY);
  store?.audit?.(principal, 'usage.budget.set', 'global', 'done', {
    daily_usd: next.daily_usd, monthly_usd: next.monthly_usd,
    hard_daily_usd: next.hard_daily_usd, hard_monthly_usd: next.hard_monthly_usd, enforce_hard_limit: next.enforce_hard_limit,
  });
  return { budget: next };
}

/** Check whether hard daily/monthly (global or project) USD circuit-breaker should block new dispatches. */
export function checkBudgetCircuitBreaker(principal, { store, runLineage, coordinator, daemons, budgetLedger, projects, workspaces, project_id, environment_id, reserve_usd, source, ref_id, nowMsFn = () => Date.now() } = {}) {
  const ledger = budgetLedger ?? new BudgetLedger({ store, projects, workspaces, runLineage, coordinator, nowMsFn });
  if (budgetLedger && nowMsFn && !budgetLedger.hasCustomClock) {
    // Use shared ledger directly (holds concurrency reservations across callers).
  }
  const verdict = ledger.checkAndReserve(principal, { project_id, environment_id, reserve_usd, source, ref_id });
  return verdict;
}

function canonicalModelName(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return 'default';
  const parts = s.split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : s;
}

function collectRuns(principal, { runLineage, coordinator, daemons, envFilter, hostFilter, sinceIso = null }) {
  const byId = new Map();
  const rawLive = (typeof coordinator?.list === 'function' ? coordinator.list(principal) : coordinator?.listAgentRuns?.(principal)) ?? [];
  const live = typeof runLineage?.decorateRuns === 'function' ? runLineage.decorateRuns(rawLive, { includeJournal: false }) : rawLive;
  if (runLineage?.journal?.hasTables?.()) {
    const activeIds = new Set(live.filter(r => r?.state === 'running').map(r => r.run_id));
    const onlineHostIds = resolveReconciledHostIds(daemons ?? runLineage?.daemons);
    try { runLineage.journal.reconcileStaleRunning?.(principal, activeIds, { onlineHostIds }); }
    catch (err) { console.warn('usage.analytics reconcileStaleRunning skipped:', err?.message ?? err); }
    const hist = (sinceIso && typeof runLineage.journal.listSince === 'function')
      ? runLineage.journal.listSince(principal, sinceIso, {
        ...(envFilter ? { environment_id: envFilter } : {}),
        ...(hostFilter ? { host_id: hostFilter } : {}),
      })
      : runLineage.journal.listHistory(principal, {
        ...(envFilter ? { environment_id: envFilter } : {}),
        ...(hostFilter ? { host_id: hostFilter } : {}),
        include_read: true,
        limit: 500,
      });
    for (const r of hist ?? []) if (r?.run_id) byId.set(r.run_id, r);
  }
  for (const r of live) {
    if (!r?.run_id) continue;
    const prev = byId.get(r.run_id);
    const merged = {
      ...(prev ?? {}),
      ...r,
      usage_summary: r.usage_summary ?? prev?.usage_summary ?? null,
      host_id: r.host_id ?? prev?.host_id ?? null,
      started_at: r.started_at ?? prev?.started_at ?? null,
    };
    if (envFilter && merged.environment_id !== envFilter) continue;
    if (hostFilter && merged.host_id !== hostFilter) continue;
    byId.set(r.run_id, merged);
  }
  return [...byId.values()];
}

function extractUsage(run) {
  const u = run?.usage_summary ?? {};
  const tokens = posNum(u.total_tokens) || (posNum(u.input_tokens) + posNum(u.output_tokens));
  const reportedCost = posNum(u.cost_usd);
  const cost = effectiveRunCostUsd(run);
  const start = run?.started_at ? Date.parse(run.started_at) : 0;
  const end = run?.finished_at ? Date.parse(run.finished_at) : 0;
  const durationMs = posNum(u.duration_ms) || (start > 0 && end >= start ? (end - start) : 0);
  return { tokens, cost, reportedCost, durationMs };
}

/** Build daily trend series, workspace/project breakdown, backend/model breakdown & soft budget status. */
export function buildUsageAnalytics(principal, input, { store, workspaces, projects, budgetLedger, runLineage, coordinator, daemons, nowMsFn = () => Date.now() }) {
  const rawDays = Number(input?.days ?? 14);
  const days = [7, 14, 30].includes(rawDays) ? rawDays : Math.max(1, Math.min(90, Math.floor(rawDays) || 14));
  const envFilter = input?.workspace_id ? text(input.workspace_id, 'workspace_id') : '';
  const hostFilter = input?.host_id ? text(input.host_id, 'host_id') : '';
  const projectFilter = input?.project_id ? text(input.project_id, 'project_id', 128) : '';

  const nowMs = nowMsFn();
  const todayKey = utcDayKey(nowMs);
  const monthPrefix = todayKey.slice(0, 7);
  const startMs = Date.parse(`${todayKey}T00:00:00.000Z`) - (days - 1) * DAY_MS;
  const monthStartMs = Date.parse(`${monthPrefix}-01T00:00:00.000Z`);
  const sinceIso = new Date(Math.min(startMs, monthStartMs)).toISOString();

  const dailyMap = new Map();
  for (let i = 0; i < days; i++) {
    const k = utcDayKey(startMs + i * DAY_MS);
    dailyMap.set(k, { date: k, runs: 0, completed: 0, failed: 0, tokens: 0, cost_usd: 0 });
  }

  const wsNameById = new Map();
  for (const w of workspaces?.list?.(principal, { include_failed: true }) ?? []) {
    if (w?.workspace_id) wsNameById.set(w.workspace_id, w.name || w.workspace_id);
  }
  if (store?.db) {
    try {
      for (const row of store.db.prepare('SELECT workspace_id, name, state FROM workspaces WHERE principal_id=?').all(principal)) {
        if (row?.workspace_id && !wsNameById.has(row.workspace_id)) {
          wsNameById.set(row.workspace_id, row.name ? (row.state === 'removed' ? `${row.name} (removed)` : row.name) : row.workspace_id);
        }
      }
    } catch (err) {
      console.warn('agent-studio: usage analytics workspace lookup skipped:', err?.message ?? err);
    }
  }
  const projectNameById = new Map();
  for (const p of projects?.list?.(principal, { include_archived: true }) ?? []) {
    if (p?.project_id) projectNameById.set(p.project_id, p.name || p.project_id);
  }

  const allRuns = collectRuns(principal, { runLineage, coordinator, daemons, envFilter, hostFilter, sinceIso });
  const wsAgg = new Map();
  const modelAgg = new Map();
  const projectAgg = new Map();
  let totalRuns = 0, completedRuns = 0, failedRuns = 0, totalTokens = 0, totalCost = 0, unpricedTokens = 0;
  let todayCost = 0, monthCost = 0;

  const wsProjectCache = new Map();
  for (const r of allRuns) {
    const wsId = r.environment_id || 'unknown';
    let resolvedProj = null;
    if (projects?.resolveForWorkspace) {
      if (!wsProjectCache.has(wsId)) wsProjectCache.set(wsId, projects.resolveForWorkspace(principal, wsId, { workspaces }) ?? null);
      resolvedProj = wsProjectCache.get(wsId);
    }
    if (projectFilter && resolvedProj?.project_id !== projectFilter) continue;

    const ts = Date.parse(r.started_at || r.updated_at || r.finished_at || '') || 0;
    const dayKey = ts > 0 ? utcDayKey(ts) : '';
    const { tokens, cost, reportedCost, durationMs } = extractUsage(r);
    if (dayKey === todayKey) todayCost += cost;
    if (dayKey.startsWith(monthPrefix)) monthCost += cost;
    if (ts > 0 && ts < startMs) continue;

    totalRuns += 1;
    if (r.state === 'completed') completedRuns += 1;
    if (r.state === 'failed') failedRuns += 1;
    totalTokens += tokens;
    totalCost += cost;
    if (tokens > 0 && reportedCost === 0) unpricedTokens += tokens;

    const dBucket = dailyMap.get(dayKey);
    if (dBucket) {
      dBucket.runs += 1;
      if (r.state === 'completed') dBucket.completed += 1;
      if (r.state === 'failed') dBucket.failed += 1;
      dBucket.tokens += tokens;
      dBucket.cost_usd = roundUsd(dBucket.cost_usd + cost);
    }

    const fallbackWsLabel = r.diff_summary?.branch
      ? `${r.diff_summary.branch} (${wsId.slice(0, 11)})`
      : (wsId.length > 16 ? `${wsId.slice(0, 11)}…` : wsId);
    const wsCur = wsAgg.get(wsId) ?? { workspace_id: wsId, name: wsNameById.get(wsId) ?? fallbackWsLabel, runs: 0, failed: 0, tokens: 0, cost_usd: 0, unpriced_tokens: 0 };
    wsCur.runs += 1;
    if (r.state === 'failed') wsCur.failed += 1;
    wsCur.tokens += tokens;
    wsCur.cost_usd = roundUsd(wsCur.cost_usd + cost);
    if (tokens > 0 && reportedCost === 0) wsCur.unpriced_tokens += tokens;
    wsAgg.set(wsId, wsCur);

    if (resolvedProj) {
      const pCur = projectAgg.get(resolvedProj.project_id) ?? { project_id: resolvedProj.project_id, name: resolvedProj.name, runs: 0, tokens: 0, cost_usd: 0 };
      pCur.runs += 1;
      pCur.tokens += tokens;
      pCur.cost_usd = roundUsd(pCur.cost_usd + cost);
      projectAgg.set(resolvedProj.project_id, pCur);
    }

    const backend = r.backend || 'unknown';
    const rawModel = r.model || 'default';
    const model = canonicalModelName(rawModel);
    const mKey = `${backend}::${model}`;
    const mCur = modelAgg.get(mKey) ?? { backend, model, raw_models: new Set(), runs: 0, failed: 0, tokens: 0, cost_usd: 0, unpriced_tokens: 0, total_duration_ms: 0 };
    mCur.raw_models.add(rawModel);
    mCur.runs += 1;
    if (r.state === 'failed') mCur.failed += 1;
    mCur.tokens += tokens;
    mCur.cost_usd = roundUsd(mCur.cost_usd + cost);
    if (tokens > 0 && reportedCost === 0) mCur.unpriced_tokens += tokens;
    mCur.total_duration_ms += durationMs;
    modelAgg.set(mKey, mCur);
  }

  const ledger = budgetLedger ?? (store?.db ? new BudgetLedger({ store, projects, workspaces, runLineage, coordinator, nowMsFn }) : null);
  let ledgerMonthUsd = 0;
  const ledgerBySource = {};
  if (!envFilter && !hostFilter && ledger && typeof ledger.listEntriesSince === 'function') {
    const ledgerRows = ledger.listEntriesSince(principal, sinceIso, { project_id: projectFilter || null });
    for (const row of ledgerRows) {
      const cost = posNum(Number(row.cost_usd));
      const tokens = posNum(Number(row.input_tokens)) + posNum(Number(row.output_tokens))
        + posNum(Number(row.cache_read_tokens)) + posNum(Number(row.cache_write_tokens))
        + posNum(Number(row.reasoning_tokens));
      const ts = Date.parse(row.created_at || '') || 0;
      const dayKey = row.day_key || (ts > 0 ? utcDayKey(ts) : '');
      const monthKey = row.month_key || dayKey.slice(0, 7);
      if (dayKey === todayKey) todayCost += cost;
      if (monthKey === monthPrefix) {
        monthCost += cost;
        ledgerMonthUsd += cost;
        const src = row.source || 'central_llm';
        const cur = ledgerBySource[src] ?? { cost_usd: 0, count: 0, tokens: 0 };
        cur.cost_usd = roundUsd(cur.cost_usd + cost);
        cur.count += 1;
        cur.tokens += tokens;
        ledgerBySource[src] = cur;
      }
      if (ts > 0 && ts < startMs) continue;

      totalCost += cost;
      totalTokens += tokens;
      const dBucket = dailyMap.get(dayKey);
      if (dBucket) {
        dBucket.tokens += tokens;
        dBucket.cost_usd = roundUsd(dBucket.cost_usd + cost);
      }
      if (row.project_id) {
        const pName = projectNameById.get(row.project_id) ?? row.project_id;
        const pCur = projectAgg.get(row.project_id) ?? { project_id: row.project_id, name: pName, runs: 0, tokens: 0, cost_usd: 0 };
        pCur.tokens += tokens;
        pCur.cost_usd = roundUsd(pCur.cost_usd + cost);
        projectAgg.set(row.project_id, pCur);
      }
      const backend = row.source || 'central_llm';
      const rawModel = row.model || row.provider || 'default';
      const model = canonicalModelName(rawModel);
      const mKey = `${backend}::${model}`;
      const mCur = modelAgg.get(mKey) ?? { backend, model, raw_models: new Set(), runs: 0, failed: 0, tokens: 0, cost_usd: 0, unpriced_tokens: 0, total_duration_ms: 0 };
      mCur.raw_models.add(rawModel);
      mCur.runs += 1;
      mCur.tokens += tokens;
      mCur.cost_usd = roundUsd(mCur.cost_usd + cost);
      modelAgg.set(mKey, mCur);
    }
  }
  todayCost = roundUsd(todayCost);
  monthCost = roundUsd(monthCost);
  totalCost = roundUsd(totalCost);
  ledgerMonthUsd = roundUsd(ledgerMonthUsd);

  let budgetCfg = readUsageBudget(store, principal);
  if (projectFilter && projects?.get) {
    try {
      const proj = projects.get(principal, projectFilter);
      if (proj?.budget) {
        budgetCfg = { ...proj.budget, updated_at: proj.updated_at ?? null, scope: 'project', project_id: proj.project_id, project_name: proj.name };
      }
    } catch (err) {
      console.warn('agent-studio: project budget analytics lookup skipped:', err?.message ?? err);
    }
  }
  const dailyPct = budgetCfg.daily_usd > 0 ? Math.round((todayCost / budgetCfg.daily_usd) * 100) : 0;
  const monthlyPct = budgetCfg.monthly_usd > 0 ? Math.round((monthCost / budgetCfg.monthly_usd) * 100) : 0;
  const maxPct = Math.max(dailyPct, monthlyPct);
  const budgetStatus = (budgetCfg.daily_usd > 0 || budgetCfg.monthly_usd > 0)
    ? (maxPct >= 100 ? 'over' : maxPct >= 80 ? 'warn' : 'ok')
    : 'unset';
  const circuitDaily = budgetCfg.enforce_hard_limit && budgetCfg.hard_daily_usd > 0 && todayCost >= budgetCfg.hard_daily_usd;
  const circuitMonthly = budgetCfg.enforce_hard_limit && budgetCfg.hard_monthly_usd > 0 && monthCost >= budgetCfg.hard_monthly_usd;
  const circuitTripped = circuitDaily || circuitMonthly;
  const circuitPeriod = circuitDaily ? 'daily' : (circuitMonthly ? 'monthly' : null);

  const sortDesc = (a, b) => (b.cost_usd - a.cost_usd) || (b.tokens - a.tokens) || (b.runs - a.runs);
  const finishedCount = completedRuns + failedRuns;

  return {
    days,
    generated_at: new Date(nowMs).toISOString(),
    summary: {
      total_runs: totalRuns,
      completed_runs: completedRuns,
      failed_runs: failedRuns,
      success_rate_pct: finishedCount > 0 ? Math.round((completedRuns / finishedCount) * 100) : 100,
      total_tokens: totalTokens,
      total_cost_usd: roundUsd(totalCost),
      unpriced_tokens: unpricedTokens,
      today_cost_usd: roundUsd(todayCost),
      month_cost_usd: roundUsd(monthCost),
      central_and_verifier_month_usd: ledgerMonthUsd,
    },
    budget: {
      ...budgetCfg,
      daily_pct: dailyPct,
      monthly_pct: monthlyPct,
      status: budgetStatus,
      circuit_tripped: circuitTripped,
      circuit_period: circuitPeriod,
    },
    ledger_by_source: ledgerBySource,
    daily: [...dailyMap.values()],
    by_workspace: [...wsAgg.values()].sort(sortDesc).slice(0, 12),
    by_project: [...projectAgg.values()].sort(sortDesc).slice(0, 12),
    by_model: [...modelAgg.values()].sort(sortDesc).slice(0, 12).map(m => ({
      backend: m.backend,
      model: m.model,
      routes: [...m.raw_models].sort(),
      runs: m.runs,
      failed: m.failed,
      tokens: m.tokens,
      cost_usd: m.cost_usd,
      unpriced_tokens: m.unpriced_tokens,
      avg_duration_ms: m.runs > 0 ? Math.round(m.total_duration_ms / m.runs) : 0,
    })),
  };
}
