// Unified full-stack BudgetLedger (Q16): single SQLite `budget_ledger_entries` + full-window
// remote run aggregation (no LIMIT 1000 cap, includes estimated_cost_usd & fail-closed floor) +
// global & per-Project hard caps with pre-flight concurrency reservation holds.
import { StudioError, id } from '../store.mjs';
import { estimateBudgetCostUsd, summarizeRunUsage } from './run-usage.mjs';
import {
  createSessionEnvScopeResolver, createSessionProjectResolver, effectiveRunCostUsd, formatBudgetExceededMessage,
  getLoadedLlmErrorCtor, installCentralBudgetGuard, isStudioRemoteProvider, makeBudgetExceededError,
  posInt, posNum, readGlobalBudgetConfig, readyLlmErrorCtor, resolveSessionWorkspaceAndProject, roundUsd,
  utcDayKey, utcMonthKey, withCentralBudgetScope,
} from './budget-guard-dsh.mjs';

export {
  createSessionEnvScopeResolver, createSessionProjectResolver, effectiveRunCostUsd, formatBudgetExceededMessage,
  getLoadedLlmErrorCtor, installCentralBudgetGuard, isStudioRemoteProvider, makeBudgetExceededError,
  readGlobalBudgetConfig, readyLlmErrorCtor, resolveSessionWorkspaceAndProject, withCentralBudgetScope,
};
export const DEFAULT_RESERVE_USD = 0.05;
const RESERVATION_STALE_MS = 30 * 60_000;

export function ensureBudgetLedgerTable(store) {
  if (!store?.db || typeof store.db.exec !== 'function') return false;
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS budget_ledger_entries(
      entry_id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL,
      project_id TEXT,
      source TEXT NOT NULL,
      ref_id TEXT,
      provider TEXT,
      model TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      estimated INTEGER NOT NULL DEFAULT 0,
      day_key TEXT NOT NULL,
      month_key TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS budget_ledger_principal_day ON budget_ledger_entries(principal_id, day_key);
    CREATE INDEX IF NOT EXISTS budget_ledger_principal_month ON budget_ledger_entries(principal_id, month_key);
    CREATE INDEX IF NOT EXISTS budget_ledger_project_day ON budget_ledger_entries(project_id, day_key);
    CREATE INDEX IF NOT EXISTS budget_ledger_project_month ON budget_ledger_entries(project_id, month_key);
  `);
  return true;
}

export class BudgetLedger {
  #store;
  #projects;
  #workspaces;
  #runLineage;
  #coordinator;
  #nowMsFn;
  #ready = false;
  #reservations = new Map();

  constructor({ store, projects = null, workspaces = null, runLineage = null, coordinator = null, nowMsFn = () => Date.now() } = {}) {
    this.#store = store;
    this.#projects = projects;
    this.#workspaces = workspaces;
    this.#runLineage = runLineage;
    this.#coordinator = coordinator;
    this.#nowMsFn = nowMsFn;
    if (store?.db) this.#ensure();
    this.#wireLineageProjectResolver();
  }

  #wireLineageProjectResolver() {
    if (this.#runLineage?.setProjectResolver && this.#projects?.resolveForWorkspace) {
      this.#runLineage.setProjectResolver((p, envId) => this.#projects.resolveForWorkspace(p, envId, { workspaces: this.#workspaces })?.project_id ?? null);
    }
  }

  bindRuntime({ projects, workspaces, runLineage, coordinator } = {}) {
    if (projects !== undefined) this.#projects = projects;
    if (workspaces !== undefined) this.#workspaces = workspaces;
    if (runLineage !== undefined) this.#runLineage = runLineage;
    if (coordinator !== undefined) this.#coordinator = coordinator;
    this.#wireLineageProjectResolver();
  }

  #ensure() {
    if (this.#ready) return true;
    if (!this.#store?.db || typeof this.#store.db.exec !== 'function') return false;
    ensureBudgetLedgerTable(this.#store);
    this.#ready = true;
    return true;
  }

  #isRunStillActive(principal, runId) {
    if (!runId || !this.#coordinator) return false;
    try {
      if (typeof this.#coordinator.get === 'function') {
        const r = this.#coordinator.get(principal, runId);
        return Boolean(r && r.state === 'running');
      }
      if (typeof this.#coordinator.list === 'function') {
        return (this.#coordinator.list(principal) ?? []).some(r => r?.run_id === runId && r.state === 'running');
      }
    } catch (err) {
      if (err?.code !== 'run-not-found') {
        console.warn('agent-studio: reservation run status check failed:', err?.message ?? err);
      }
      return false;
    }
    return false;
  }

  #pruneStaleReservations(nowMs) {
    for (const [key, hold] of this.#reservations) {
      if (hold.runId) {
        if (!this.#isRunStillActive(hold.principal, hold.runId)) {
          this.#reservations.delete(key);
        }
        continue;
      }
      if (nowMs - hold.createdAtMs > RESERVATION_STALE_MS) {
        this.#reservations.delete(key);
      }
    }
  }

  #reservedTotals(principal, projectId, nowMs) {
    this.#pruneStaleReservations(nowMs);
    let globalUsd = 0;
    let projectUsd = 0;
    for (const hold of this.#reservations.values()) {
      if (hold.principal !== principal) continue;
      globalUsd += hold.usd;
      if (projectId && hold.projectId === projectId) projectUsd += hold.usd;
    }
    return { globalUsd: roundUsd(globalUsd), projectUsd: roundUsd(projectUsd), count: this.#reservations.size };
  }

  resolveProjectId(principal, { project_id, environment_id, strict = false } = {}) {
    const explicitId = typeof project_id === 'string' && project_id.trim() ? project_id.trim() : null;
    let envProjectId = null;
    if (environment_id && this.#projects?.resolveForWorkspace) {
      try {
        envProjectId = this.#projects.resolveForWorkspace(principal, environment_id, { workspaces: this.#workspaces })?.project_id ?? null;
      } catch (err) {
        console.warn('agent-studio: project resolution skipped:', err?.message ?? err);
      }
    }
    if (explicitId) {
      if (strict && this.#projects?.get) {
        const proj = this.#projects.get(principal, explicitId);
        if (proj.state === 'archived') {
          throw new StudioError('project-archived', `project ${explicitId} is archived`);
        }
        if (environment_id && envProjectId !== explicitId) {
          throw new StudioError('cross-project-forbidden', `workspace ${environment_id} is outside project ${explicitId} boundary (Q16)`);
        }
      } else if (envProjectId && envProjectId !== explicitId) {
        // Never allow an invalid/foreign project_id to mask an environment's real owning project cap.
        return envProjectId;
      }
      return explicitId;
    }
    return envProjectId;
  }

  /** Record a settled ledger charge (central DSH turn, auxiliary triage, verifier, etc.). */
  recordUsage(principal, entry = {}) {
    if (!this.#ensure()) return null;
    const nowMs = this.#nowMsFn();
    const dayKey = utcDayKey(nowMs);
    const monthKey = utcMonthKey(nowMs);
    const projectId = this.resolveProjectId(principal, { project_id: entry.project_id, environment_id: entry.environment_id });
    const reported = posNum(entry.cost_usd);
    const computedCost = reported > 0 ? roundUsd(reported) : estimateBudgetCostUsd({
      model: entry.model ?? '',
      input_tokens: entry.input_tokens,
      output_tokens: entry.output_tokens,
      cache_read_tokens: entry.cache_read_tokens,
      cache_write_tokens: entry.cache_write_tokens,
      reasoning_tokens: entry.reasoning_tokens,
      total_tokens: entry.total_tokens,
    });
    const entryId = entry.entry_id || id('bl');
    const createdAt = entry.created_at || new Date(nowMs).toISOString();
    this.#store.db.prepare(`
      INSERT INTO budget_ledger_entries(
        entry_id, principal_id, project_id, source, ref_id, provider, model,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
        cost_usd, estimated, day_key, month_key, created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      entryId, principal, projectId, String(entry.source || 'central_llm').slice(0, 64),
      entry.ref_id ? String(entry.ref_id).slice(0, 200) : null,
      entry.provider ? String(entry.provider).slice(0, 120) : null,
      entry.model ? String(entry.model).slice(0, 160) : null,
      posInt(entry.input_tokens), posInt(entry.output_tokens),
      posInt(entry.cache_read_tokens), posInt(entry.cache_write_tokens), posInt(entry.reasoning_tokens),
      computedCost, reported > 0 ? 0 : 1, dayKey, monthKey, createdAt,
    );
    return { entry_id: entryId, project_id: projectId, cost_usd: computedCost, estimated: reported <= 0, day_key: dayKey, month_key: monthKey };
  }

  /** Sum settled non-run_history ledger entries (central_llm / auxiliary_triage / verifier) for today, month, and all-time. */
  getLedgerSpend(principal, { project_id = null, nowMs = this.#nowMsFn(), includeBreakdown = true } = {}) {
    if (!this.#ensure()) {
      return { today_usd: 0, month_usd: 0, all_time_usd: 0, tokens_today: 0, tokens_month: 0, by_source: {} };
    }
    const dayKey = utcDayKey(nowMs);
    const monthKey = utcMonthKey(nowMs);
    const whereProject = project_id ? ' AND project_id=?' : '';
    const baseParams = project_id ? [principal, project_id] : [principal];
    const agg = this.#store.db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN day_key=? THEN cost_usd ELSE 0 END),0) AS day_usd,
        COALESCE(SUM(CASE WHEN day_key=? THEN input_tokens+output_tokens+cache_read_tokens+cache_write_tokens+reasoning_tokens ELSE 0 END),0) AS day_tok,
        COALESCE(SUM(CASE WHEN month_key=? THEN cost_usd ELSE 0 END),0) AS month_usd,
        COALESCE(SUM(CASE WHEN month_key=? THEN input_tokens+output_tokens+cache_read_tokens+cache_write_tokens+reasoning_tokens ELSE 0 END),0) AS month_tok,
        COALESCE(SUM(cost_usd),0) AS all_usd
      FROM budget_ledger_entries WHERE principal_id=?${whereProject}
    `).get(dayKey, dayKey, monthKey, monthKey, ...baseParams);
    const bySource = {};
    if (includeBreakdown) {
      const sourceRows = this.#store.db.prepare(
        `SELECT source, COALESCE(SUM(cost_usd),0) AS usd, COUNT(*) AS count, COALESCE(SUM(input_tokens+output_tokens+cache_read_tokens+cache_write_tokens+reasoning_tokens),0) AS tok FROM budget_ledger_entries WHERE principal_id=?${whereProject} AND month_key=? GROUP BY source`,
      ).all(...baseParams, monthKey);
      for (const r of sourceRows) {
        bySource[r.source] = { cost_usd: roundUsd(r.usd), count: Number(r.count) || 0, tokens: Number(r.tok) || 0 };
      }
    }
    return {
      today_usd: roundUsd(agg?.day_usd),
      month_usd: roundUsd(agg?.month_usd),
      all_time_usd: roundUsd(agg?.all_usd),
      tokens_today: Number(agg?.day_tok) || 0,
      tokens_month: Number(agg?.month_tok) || 0,
      by_source: bySource,
    };
  }

  /** List raw settled ledger rows since `sinceIso` (for accurate sliding-window analytics & breakdowns). */
  listEntriesSince(principal, sinceIso, { project_id = null } = {}) {
    if (!this.#ensure()) return [];
    const whereProject = project_id ? ' AND project_id=?' : '';
    const params = project_id ? [principal, project_id, sinceIso] : [principal, sinceIso];
    return this.#store.db.prepare(
      `SELECT entry_id, project_id, source, ref_id, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd, estimated, day_key, month_key, created_at FROM budget_ledger_entries WHERE principal_id=?${whereProject} AND created_at>=? ORDER BY created_at ASC`,
    ).all(...params);
  }

  /** Collect merged monthly remote runs once so global & project spend share a single DB/coordinator scan (P0-2). */
  #collectMonthlyRemoteRuns(principal, nowMs) {
    const monthKey = utcMonthKey(nowMs);
    const monthStartIso = `${monthKey}-01T00:00:00.000Z`;
    const byId = new Map();
    if (this.#runLineage?.journal?.hasTables?.()) {
      const rows = typeof this.#runLineage.journal.listSince === 'function'
        ? this.#runLineage.journal.listSince(principal, monthStartIso)
        : this.#runLineage.journal.listHistory(principal, { include_read: true, limit: 500 });
      for (const r of rows ?? []) if (r?.run_id) byId.set(r.run_id, r);
    }
    const rawLive = (typeof this.#coordinator?.list === 'function'
      ? this.#coordinator.list(principal)
      : this.#coordinator?.listAgentRuns?.(principal)) ?? [];
    const live = typeof this.#runLineage?.decorateRuns === 'function'
      ? this.#runLineage.decorateRuns(rawLive, { includeJournal: false })
      : rawLive;
    for (const r of live) {
      if (!r?.run_id) continue;
      const prev = byId.get(r.run_id);
      byId.set(r.run_id, {
        ...(prev ?? {}), ...r,
        project_id: prev?.project_id || r.project_id || null,
        usage_summary: r.usage_summary ?? prev?.usage_summary ?? null,
        started_at: r.started_at ?? prev?.started_at ?? r.created_at ?? null,
      });
    }
    return [...byId.values()];
  }

  #sumRemoteRuns(principal, runs, { project_id = null, nowMs }) {
    const dayKey = utcDayKey(nowMs);
    const monthKey = utcMonthKey(nowMs);
    const envProjectCache = new Map();
    let todayUsd = 0;
    let monthUsd = 0;
    for (const r of runs) {
      if (project_id) {
        let runProjectId = (typeof r.project_id === 'string' && r.project_id) ? r.project_id : null;
        if (!runProjectId && r.environment_id) {
          if (!envProjectCache.has(r.environment_id)) {
            envProjectCache.set(r.environment_id, this.resolveProjectId(principal, { environment_id: r.environment_id }));
          }
          runProjectId = envProjectCache.get(r.environment_id);
        }
        if (runProjectId !== project_id) continue;
      }
      // Prefer updated_at/finished_at so long-lived sessions crossing UTC midnight still count toward today's cap (F7).
      const ts = Date.parse(r.updated_at || r.finished_at || r.started_at || '') || 0;
      const rDay = ts > 0 ? utcDayKey(ts) : dayKey;
      const cost = effectiveRunCostUsd(r);
      if (rDay === dayKey) todayUsd += cost;
      if (rDay.startsWith(monthKey)) monthUsd += cost;
    }
    return { today_usd: roundUsd(todayUsd), month_usd: roundUsd(monthUsd) };
  }

  /** Sum ALL remote runs in current UTC month (no LIMIT 1000 cap!) + live coordinator runs, with estimated_cost_usd included. */
  getRemoteRunSpend(principal, { project_id = null, nowMs = this.#nowMsFn() } = {}) {
    return this.#sumRemoteRuns(principal, this.#collectMonthlyRemoteRuns(principal, nowMs), { project_id, nowMs });
  }

  #lookupProject(principal, projectId) {
    if (!projectId || !this.#projects?.get) return null;
    try { return this.#projects.get(principal, projectId); }
    catch (err) { console.warn('agent-studio: project budget lookup skipped:', err?.message ?? err); return null; }
  }

  #evaluateScope({ scope, project, cfg, todayUsd, monthUsd, heldUsd, explicitReserve, globalCfg }) {
    const req = explicitReserve ?? 0;
    const effDaily = roundUsd(todayUsd + heldUsd);
    const effMonthly = roundUsd(monthUsd + heldUsd);
    const extra = project ? { project_id: project.project_id, project_name: project.name } : {};
    if (cfg.hard_daily_usd > 0 && (effDaily >= cfg.hard_daily_usd || (explicitReserve !== null && effDaily + req > cfg.hard_daily_usd))) {
      return {
        blocked: true, scope, ...extra, period: 'daily',
        spent_usd: todayUsd, reserved_usd: heldUsd, effective_usd: effDaily,
        limit_usd: cfg.hard_daily_usd, today_cost_usd: todayUsd, month_cost_usd: monthUsd,
        release: () => {}, ...globalCfg,
      };
    }
    if (cfg.hard_monthly_usd > 0 && (effMonthly >= cfg.hard_monthly_usd || (explicitReserve !== null && effMonthly + req > cfg.hard_monthly_usd))) {
      return {
        blocked: true, scope, ...extra, period: 'monthly',
        spent_usd: monthUsd, reserved_usd: heldUsd, effective_usd: effMonthly,
        limit_usd: cfg.hard_monthly_usd, today_cost_usd: todayUsd, month_cost_usd: monthUsd,
        release: () => {}, ...globalCfg,
      };
    }
    let headroom = Infinity;
    if (cfg.hard_daily_usd > 0) headroom = Math.min(headroom, cfg.hard_daily_usd - effDaily);
    if (cfg.hard_monthly_usd > 0) headroom = Math.min(headroom, cfg.hard_monthly_usd - effMonthly);
    return { blocked: false, headroom };
  }

  /**
   * Synchronously check global & project hard USD caps (settled ledger + remote runs + active reservations)
   * and atomically acquire a concurrency reservation hold when allowed.
   */
  checkAndReserve(principal, { project_id = null, environment_id = null, reserve_usd = undefined, source = 'remote_run', ref_id = null, dryRun = false } = {}) {
    const nowMs = this.#nowMsFn();
    const resolvedProjectId = this.resolveProjectId(principal, { project_id, environment_id, strict: Boolean(project_id) });
    const globalCfg = readGlobalBudgetConfig(this.#store, principal);
    const projectObj = this.#lookupProject(principal, resolvedProjectId);
    const projectCfg = projectObj?.budget ?? null;
    const globalEnforced = Boolean(globalCfg.enforce_hard_limit && (globalCfg.hard_daily_usd > 0 || globalCfg.hard_monthly_usd > 0));
    const projectEnforced = Boolean(projectCfg?.enforce_hard_limit && (projectCfg.hard_daily_usd > 0 || projectCfg.hard_monthly_usd > 0));
    const explicitReserve = reserve_usd !== undefined ? posNum(Number(reserve_usd)) : null;
    const held = this.#reservedTotals(principal, resolvedProjectId, nowMs);

    const makePass = (holdUsd, extra = {}) => {
      if (dryRun || holdUsd <= 0) return { blocked: false, scope: null, period: null, spent_usd: 0, reserved_usd: held.globalUsd, limit_usd: 0, release: () => {}, attachRun: () => {}, ...extra };
      const holdId = id('rsv');
      const holdRecord = { principal, projectId: resolvedProjectId, usd: holdUsd, source, refId: ref_id, runId: null, createdAtMs: nowMs };
      this.#reservations.set(holdId, holdRecord);
      let released = false;
      return {
        blocked: false, scope: null, period: null, spent_usd: 0,
        reserved_usd: roundUsd(held.globalUsd + holdUsd), limit_usd: 0, reservation_id: holdId,
        release: () => { if (!released) { released = true; this.#reservations.delete(holdId); } },
        attachRun: runId => { if (!released && typeof runId === 'string' && runId.trim()) holdRecord.runId = runId.trim(); },
        ...extra,
      };
    };

    if (!globalEnforced && !projectEnforced) return makePass(0, { today_cost_usd: 0, month_cost_usd: 0, ...globalCfg });

    let minHeadroom = Infinity;
    let globalToday = 0;
    let globalMonth = 0;
    const monthlyRuns = this.#collectMonthlyRemoteRuns(principal, nowMs);

    if (globalEnforced) {
      const ledgerSpend = this.getLedgerSpend(principal, { nowMs, includeBreakdown: false });
      const remoteSpend = this.#sumRemoteRuns(principal, monthlyRuns, { nowMs });
      globalToday = roundUsd(ledgerSpend.today_usd + remoteSpend.today_usd);
      globalMonth = roundUsd(ledgerSpend.month_usd + remoteSpend.month_usd);
      const ev = this.#evaluateScope({ scope: 'global', cfg: globalCfg, todayUsd: globalToday, monthUsd: globalMonth, heldUsd: held.globalUsd, explicitReserve, globalCfg });
      if (ev.blocked) return ev;
      minHeadroom = Math.min(minHeadroom, ev.headroom);
    }

    if (projectEnforced && resolvedProjectId) {
      const pLedger = this.getLedgerSpend(principal, { project_id: resolvedProjectId, nowMs, includeBreakdown: false });
      const pRemote = this.#sumRemoteRuns(principal, monthlyRuns, { project_id: resolvedProjectId, nowMs });
      const pToday = roundUsd(pLedger.today_usd + pRemote.today_usd);
      const pMonth = roundUsd(pLedger.month_usd + pRemote.month_usd);
      const ev = this.#evaluateScope({ scope: 'project', project: projectObj, cfg: projectCfg, todayUsd: pToday, monthUsd: pMonth, heldUsd: held.projectUsd, explicitReserve, globalCfg });
      if (ev.blocked) return ev;
      minHeadroom = Math.min(minHeadroom, ev.headroom);
    }

    const holdUsd = explicitReserve !== null
      ? explicitReserve
      : (Number.isFinite(minHeadroom) ? roundUsd(Math.min(DEFAULT_RESERVE_USD, Math.max(0.0001, minHeadroom))) : DEFAULT_RESERVE_USD);
    return makePass(holdUsd, { today_cost_usd: globalToday, month_cost_usd: globalMonth, ...globalCfg });
  }

  /** Build a pure-JS budgetGuard port suitable for injecting into zero-DSH `extensions` (Autopilot / Verifier). */
  createExtensionPort(principal) {
    return {
      checkAndReserve: (opts = {}) => {
        const res = this.checkAndReserve(principal, opts);
        if (res.blocked) {
          this.#store?.audit?.(principal, 'budget.blocked', opts.environment_id || opts.project_id || 'global', 'blocked', {
            source: opts.source || 'extension', scope: res.scope, period: res.period,
            spent_usd: res.spent_usd, reserved_usd: res.reserved_usd, limit_usd: res.limit_usd,
          });
          throw new StudioError('budget-limit-exceeded', formatBudgetExceededMessage(res));
        }
        return res;
      },
      recordUsage: (entry = {}) => this.recordUsage(principal, entry),
      summarizeAndRecordEvents: ({ source = 'verifier', ref_id, environment_id, project_id, model, events = [] } = {}) => {
        const summary = summarizeRunUsage({ model, events });
        if (!summary || !summary.has_usage) return null;
        return this.recordUsage(principal, {
          source, ref_id, environment_id, project_id, model,
          input_tokens: summary.input_tokens, output_tokens: summary.output_tokens,
          cache_read_tokens: summary.cache_read_tokens, cache_write_tokens: summary.cache_write_tokens,
          total_tokens: summary.total_tokens, cost_usd: summary.cost_usd,
        });
      },
    };
  }
}
