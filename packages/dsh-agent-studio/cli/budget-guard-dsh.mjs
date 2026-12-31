// Zero-fork DSH 0.4 `llm/stream` synchronous budget guard + global budget config helpers (Q16).
import { AsyncLocalStorage } from 'node:async_hooks';
import { StudioError } from '../store.mjs';
import { estimateBudgetCostUsd } from './run-usage.mjs';
import { storedSessionCwd } from './plugin-helpers.mjs';

const BUDGET_KV_KEY = 'studio_usage_budget';
const budgetScopeStorage = new AsyncLocalStorage();
const remoteHoldStorage = new AsyncLocalStorage();

/** Claim the concurrency reservation acquired synchronously in `llm/stream` for a `studio:*` remote turn (CP-08). */
export function consumeRemoteBudgetHold() {
  const box = remoteHoldStorage.getStore();
  if (!box || box.claimed || !box.hold) return null;
  box.claimed = true;
  return box.hold;
}
let cachedDshLlmErrorCtor = null;
const dshLlmErrorLoadPromise = import('@deepseek-ai/dsh-llm')
  .then(mod => { if (typeof mod?.LlmError === 'function') cachedDshLlmErrorCtor = mod.LlmError; return cachedDshLlmErrorCtor; })
  .catch(err => { if (process.env.AGENT_STUDIO_DEBUG) console.debug('agent-studio: optional @deepseek-ai/dsh-llm unavailable:', err?.message ?? err); return null; });

/** True for all Agent Studio remote sandbox/host code-agent providers (including M8 declarative harnesses). */
export function isStudioRemoteProvider(provider) {
  const p = String(provider ?? '').trim().toLowerCase();
  return p.startsWith('studio:') || p === 'studio-harness' || p.startsWith('studio-harness:');
}

export function getLoadedLlmErrorCtor() {
  return cachedDshLlmErrorCtor;
}

export function readyLlmErrorCtor() {
  return dshLlmErrorLoadPromise;
}

/** Propagate project_id / environment_id / source into `llm/stream` budget metering without mutating DSH wire options. */
export function withCentralBudgetScope(scopeMeta, fn) {
  return budgetScopeStorage.run(scopeMeta ?? {}, fn);
}

export function roundUsd(n) {
  return Math.round((Number(n) || 0) * 1e6) / 1e6;
}

export function posNum(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

export function posInt(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
}

export function utcDayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function utcMonthKey(ms) {
  return utcDayKey(ms).slice(0, 7);
}

function budgetKvKey(principal) {
  const scope = typeof principal === 'string' && principal.trim() ? principal.trim() : 'owner';
  return `${BUDGET_KV_KEY}:${scope}`;
}

function isDefaultOwner(store, principal) {
  const def = store?.principal ?? 'owner';
  return !principal || principal === def;
}

/** Read global daily/monthly budget configuration from bindings.sqlite deployment table. */
export function readGlobalBudgetConfig(store, principal = undefined) {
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
    console.warn('agent-studio: budget config read fallback:', err?.message ?? err);
    return empty;
  }
}

/** Extract effective USD cost of a remote AgentRun (reported cost_usd, else estimated_cost_usd, else fail-closed floor). */
export function effectiveRunCostUsd(run) {
  const u = run?.usage_summary ?? {};
  const reported = posNum(u.cost_usd);
  if (reported > 0) return roundUsd(reported);
  const preEstimated = posNum(u.estimated_cost_usd);
  if (preEstimated > 0) return roundUsd(preEstimated);
  const tokens = posNum(u.total_tokens) || (posNum(u.input_tokens) + posNum(u.output_tokens));
  if (tokens <= 0) return 0;
  return estimateBudgetCostUsd({
    model: run?.model ?? '',
    input_tokens: u.input_tokens,
    output_tokens: u.output_tokens,
    cache_read_tokens: u.cache_read_tokens,
    cache_write_tokens: u.cache_write_tokens,
    reasoning_tokens: u.reasoning_tokens,
    total_tokens: tokens,
  });
}

export function formatBudgetExceededMessage(verdict) {
  const scopeLabel = verdict?.scope === 'project'
    ? `project "${verdict.project_name || verdict.project_id}" ${verdict.period}`
    : `${verdict?.period || 'global'}`;
  const eff = Number(verdict?.effective_usd ?? verdict?.spent_usd ?? 0);
  const lim = Number(verdict?.limit_usd ?? 0);
  return `${scopeLabel} hard budget cap reached ($${eff.toFixed(4)} / $${lim.toFixed(2)}); raise cap in Budget settings to continue`;
}

function normalizeUsageChunk(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const input_tokens = posInt(raw.inputTokens ?? raw.input_tokens ?? raw.prompt_tokens);
  const output_tokens = posInt(raw.outputTokens ?? raw.output_tokens ?? raw.completion_tokens);
  const cache_read_tokens = posInt(raw.cacheReadTokens ?? raw.cache_read_tokens);
  const cache_write_tokens = posInt(raw.cacheWriteTokens ?? raw.cache_write_tokens);
  const reasoning_tokens = posInt(raw.reasoningTokens ?? raw.reasoning_tokens);
  const total_tokens = posInt(raw.totalTokens ?? raw.total_tokens)
    || (input_tokens + output_tokens + cache_read_tokens + cache_write_tokens + reasoning_tokens);
  if (total_tokens <= 0 && cache_read_tokens <= 0 && cache_write_tokens <= 0 && reasoning_tokens <= 0 && posNum(raw.cost_usd ?? raw.costUsd) <= 0) {
    return null;
  }
  return {
    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens,
    cost_usd: posNum(raw.cost_usd ?? raw.costUsd),
  };
}

export function createSessionProjectResolver({ ctx, router, workspaces, projects, principal } = {}) {
  return sessionId => {
    if (!sessionId || !ctx?.sessions || !router || !workspaces || !projects) return null;
    try {
      const live = ctx.sessions.get(sessionId);
      const cwd = live ? (ctx.workingDirectory?.get?.(live) ?? live.header?.cwd) : null;
      const hit = cwd ? router.locate(cwd) : null;
      const ws = hit ? workspaces.byAnchor(principal, hit.anchor) : null;
      return ws ? (projects.resolveForWorkspace(principal, ws.workspace_id, { workspaces })?.project_id ?? null) : null;
    } catch (err) {
      ctx?.logger?.debug?.('agent-studio: session project resolve skipped: %s', err?.message ?? err);
      return null;
    }
  };
}

export function createSessionEnvScopeResolver({ ctx, router, workspaces, projects, principal } = {}) {
  return sessionId => {
    if (!sessionId || !ctx?.sessions || !router || !workspaces) return { environment_id: null, project_id: null };
    try {
      const live = ctx.sessions.get(sessionId);
      const cwd = live ? (ctx.workingDirectory?.get?.(live) ?? live.header?.cwd) : null;
      const hit = cwd ? router.locate(cwd) : null;
      const ws = hit ? workspaces.byAnchor(principal, hit.anchor) : null;
      if (!ws) return { environment_id: null, project_id: null };
      const projectId = projects?.resolveForWorkspace
        ? (projects.resolveForWorkspace(principal, ws.workspace_id, { workspaces })?.project_id ?? null)
        : null;
      return { environment_id: ws.workspace_id, project_id: projectId };
    } catch (err) {
      ctx?.logger?.debug?.('agent-studio: session env scope resolve skipped: %s', err?.message ?? err);
      return { environment_id: null, project_id: null };
    }
  };
}

/** Resolve managed workspace + owning project for live OR cold persisted DSH sessions (Q14/Q16). */
export async function resolveSessionWorkspaceAndProject({ ctx, router, workspaces, projects, principal, sessionPersistence } = {}, sessionId) {
  if (!sessionId || !router || !workspaces) return { knownSession: false, cwd: null, workspace: null, projectId: null };
  let live = null;
  try { live = ctx?.sessions?.get?.(sessionId) ?? null; }
  catch (err) { ctx?.logger?.debug?.('agent-studio: session lookup skipped: %s', err?.message ?? err); }
  let cwd = live ? (ctx?.workingDirectory?.get?.(live) ?? live.header?.cwd ?? null) : null;
  let knownSession = Boolean(live);
  if (!cwd) {
    const persistence = typeof sessionPersistence === 'function' ? sessionPersistence() : sessionPersistence;
    if (persistence?.stat) {
      try {
        cwd = (await storedSessionCwd(persistence, sessionId)) ?? null;
        if (cwd !== null) knownSession = true;
      } catch (err) {
        ctx?.logger?.debug?.('agent-studio: cold session stat skipped: %s', err?.message ?? err);
      }
    }
  }
  const hit = cwd ? router.locate(cwd) : null;
  const workspace = hit ? workspaces.byAnchor(principal, hit.anchor) : null;
  const projectId = workspace && projects?.resolveForWorkspace
    ? (projects.resolveForWorkspace(principal, workspace.workspace_id, { workspaces })?.project_id ?? null)
    : null;
  return { knownSession, cwd, workspace, projectId };
}

export function makeBudgetExceededError(LlmErrorCtor, msg) {
  const Ctor = typeof LlmErrorCtor === 'function' ? LlmErrorCtor : cachedDshLlmErrorCtor;
  if (typeof Ctor === 'function') return new Ctor(msg, 'BUDGET_EXCEEDED');
  // Preserve DSH LlmError failure snapshot shape even in pure unit tests without @deepseek-ai/dsh-llm.
  const err = new StudioError('BUDGET_EXCEEDED', msg);
  err.failure = { code: 'BUDGET_EXCEEDED', message: msg };
  return err;
}

/**
 * Install zero-fork DSH 0.4 `llm/stream` middleware (Q16):
 * - For `studio:*` / `studio-harness` remote providers: synchronously dry-checks BudgetLedger BEFORE `started = true`
 *   so cap breaches throw `LlmError(..., 'BUDGET_EXCEEDED')` without persisting an empty attempt or double-reserving/double-counting.
 * - For central/auxiliary providers: synchronously checks BudgetLedger + holds a concurrency reservation BEFORE returning an iterable,
 *   and settles usage in BudgetLedger with DSH `BlockAssembler` cumulative snapshot semantics.
 */
export function installCentralBudgetGuard(scope, {
  ledger, principal, store, resolveProjectId = () => null, resolveSessionScope = null, LlmErrorCtor = null, logger = console,
} = {}) {
  if (!scope || typeof scope.on !== 'function' || !ledger) return { dispose() {} };
  let resolvedLlmError = typeof LlmErrorCtor === 'function' ? LlmErrorCtor : cachedDshLlmErrorCtor;
  if (!resolvedLlmError) {
    void dshLlmErrorLoadPromise.then(Ctor => { if (typeof Ctor === 'function') resolvedLlmError = Ctor; });
  }

  const off = scope.on('llm/stream', (options, next) => {
    const provider = String(options?.provider ?? '');
    if (isStudioRemoteProvider(provider)) {
      const envScope = typeof resolveSessionScope === 'function'
        ? (resolveSessionScope(options?.sessionId) ?? {})
        : { environment_id: null, project_id: resolveProjectId(options?.sessionId) ?? null };
      // CP-08: acquire a REAL concurrency reservation synchronously in llm/stream (no dryRun race window)
      // and hand it off to DshLlmBridgeAdapter via remoteHoldStorage (releasing automatically if unclaimed).
      const hold = ledger.checkAndReserve(principal, {
        project_id: envScope.project_id ?? null,
        environment_id: envScope.environment_id ?? null,
        source: 'remote_run',
        ref_id: options?.sessionId ?? null,
      });
      if (hold.blocked) {
        const msg = formatBudgetExceededMessage(hold);
        store?.audit?.(principal, 'budget.remote_llm_blocked', envScope.environment_id || envScope.project_id || 'global', 'blocked', {
          source: 'remote_run', provider, model: options?.model ?? '', scope: hold.scope, period: hold.period,
          spent_usd: hold.spent_usd, reserved_usd: hold.reserved_usd, limit_usd: hold.limit_usd,
        });
        throw makeBudgetExceededError(resolvedLlmError, msg);
      }
      const holder = { hold, claimed: false };
      const onPreIterAbort = () => { if (!holder.claimed) hold.release?.(); };
      if (options?.signal?.aborted) {
        onPreIterAbort();
      } else {
        options?.signal?.addEventListener?.('abort', onPreIterAbort, { once: true });
      }
      let inner;
      try {
        inner = remoteHoldStorage.run(holder, () => next(options));
      } catch (err) {
        options?.signal?.removeEventListener?.('abort', onPreIterAbort);
        if (!holder.claimed) hold.release?.();
        throw err;
      }
      if (!inner || typeof inner[Symbol.asyncIterator] !== 'function') {
        options?.signal?.removeEventListener?.('abort', onPreIterAbort);
        if (!holder.claimed) hold.release?.();
        return inner;
      }
      return (async function* reservedRemoteStream() {
        options?.signal?.removeEventListener?.('abort', onPreIterAbort);
        try {
          const it = inner[Symbol.asyncIterator]();
          while (true) {
            const step = await remoteHoldStorage.run(holder, () => it.next());
            if (step.done) break;
            yield step.value;
          }
        } finally {
          if (!holder.claimed) hold.release?.();
        }
      })();
    }

    const asyncScope = budgetScopeStorage.getStore();
    const sessionScope = typeof resolveSessionScope === 'function' ? resolveSessionScope(options?.sessionId) : null;
    const environmentId = asyncScope?.environment_id ?? sessionScope?.environment_id ?? null;
    const projectId = asyncScope?.project_id ?? resolveProjectId(options?.sessionId) ?? sessionScope?.project_id ?? null;
    const source = asyncScope?.source ?? (options?.sessionId ? 'central_llm' : 'auxiliary_triage');
    const check = ledger.checkAndReserve(principal, {
      project_id: projectId,
      environment_id: environmentId,
      source,
      ref_id: options?.sessionId ?? asyncScope?.ref_id ?? null,
    });
    if (check.blocked) {
      const msg = formatBudgetExceededMessage(check);
      store?.audit?.(principal, 'budget.central_llm_blocked', projectId || 'global', 'blocked', {
        source, provider, model: options?.model ?? '', scope: check.scope, period: check.period,
        spent_usd: check.spent_usd, reserved_usd: check.reserved_usd, limit_usd: check.limit_usd,
      });
      throw makeBudgetExceededError(resolvedLlmError, msg);
    }

    const onPreIterAbort = () => check.release();
    if (options?.signal?.aborted) {
      check.release();
    } else {
      options?.signal?.addEventListener?.('abort', onPreIterAbort, { once: true });
    }

    let inner;
    try {
      inner = next(options);
    } catch (err) {
      options?.signal?.removeEventListener?.('abort', onPreIterAbort);
      check.release();
      throw err;
    }

    return (async function* meteredStream() {
      // Match DSH 0.4 BlockAssembler semantics: each `usage` chunk is a cumulative snapshot (overwrite, not sum).
      let totals = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, total_tokens: 0, cost_usd: 0 };
      let sawUsage = false;
      try {
        for await (const chunk of inner) {
          if (chunk?.type === 'usage') {
            const norm = normalizeUsageChunk(chunk.usage);
            if (norm) {
              sawUsage = true;
              totals = norm;
            }
          }
          yield chunk;
        }
      } finally {
        options?.signal?.removeEventListener?.('abort', onPreIterAbort);
        check.release();
        if (sawUsage) {
          try {
            ledger.recordUsage(principal, {
              project_id: projectId, environment_id: environmentId, source, ref_id: options?.sessionId ?? asyncScope?.ref_id ?? null,
              provider, model: options?.model ?? '', ...totals,
            });
          } catch (err) {
            logger?.warn?.('agent-studio: central budget ledger record failed: %s', err?.message ?? err);
          }
        }
      }
    })();
  });

  return {
    dispose() {
      try { off?.(); }
      catch (err) { logger?.debug?.('agent-studio: budget guard dispose error: %s', err?.message ?? err); }
    },
  };
}
