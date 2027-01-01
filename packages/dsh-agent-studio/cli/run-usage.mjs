// Per-run & fleet-wide token, USD cost, tool-call, and wall-clock duration aggregator.
// Works seamlessly over Schema 19 `run_events` + live coordinator streams with zero schema changes.
import { redactForgeSecrets } from './extensions-port.mjs';

const MAX_TOKENS = 1e12;
const MAX_COST_USD = 1e6;
const MAX_DURATION_MS = 86_400_000 * 30;

// Reference API rates ($ per 1M tokens: [input, output, cacheRead]) used ONLY when a backend reports
// token counts with cost_usd === 0 (e.g. Codex / OpenCode / Agy). Free/local models always return 0.
const MODEL_PRICE_RULES = Object.freeze([
  [/deepseek[-_.]?r1|deepseek[-_.]?reasoner/i, [0.55, 2.19, 0.14]],
  [/deepseek[-_.]?(?:v4|v3|chat|coder|flash)/i, [0.27, 1.10, 0.07]],
  [/claude[-_.]?(?:opus|4[-_.]?opus)/i, [15.0, 75.0, 1.50]],
  [/claude[-_.]?(?:sonnet|4[-_.]?sonnet|3[-_.]?[57][-_.]?sonnet)/i, [3.0, 15.0, 0.30]],
  [/claude[-_.]?haiku/i, [0.80, 4.0, 0.08]],
  [/gpt[-_.]?5|codex[-_.]?mini|\bo3\b/i, [2.0, 8.0, 0.50]],
  [/gpt[-_.]?4\.1[-_.]?mini|gpt[-_.]?4o[-_.]?mini|\bo4[-_.]?mini/i, [0.40, 1.60, 0.10]],
  [/gpt[-_.]?4\.1|gpt[-_.]?4o/i, [2.5, 10.0, 1.25]],
  [/gemini[-_.]?(?:2\.5[-_.]?pro|pro|helium|ultra)/i, [1.25, 10.0, 0.31]],
  [/gemini[-_.]?(?:2\.5[-_.]?flash|flash|neon)/i, [0.15, 0.60, 0.04]],
  [/grok[-_.]?[34]|grok/i, [3.0, 15.0, 0.75]],
  [/kimi|moonshot/i, [0.60, 2.50, 0.15]],
  [/qwen/i, [0.40, 1.20, 0.10]],
]);

// Conservative fail-closed floor ($ per 1M tokens: [input, output, cacheRead]) for BudgetLedger when a
// non-free/non-local model is not listed in MODEL_PRICE_RULES (Q16: never meter unknown paid models as $0).
export const FALLBACK_UNKNOWN_MODEL_RATE = Object.freeze([1.0, 4.0, 0.25]);

/** Return true only for explicitly local/free model specs (never paid routes whose proxy name contains "local"/"free", F7). */
function isExplicitFreeOrLocalModel(model) {
  const m = typeof model === 'string' ? model.trim() : '';
  if (!m) return false;
  if (/^(?:ollama|local)[:/]/i.test(m) || /^(?:free|local|ollama)$/i.test(m)) return true;
  const slash = m.lastIndexOf('/');
  const leaf = slash >= 0 ? m.slice(slash + 1) : m;
  return /(?:^|[-_:])(?:free|local|ollama)$/i.test(leaf);
}

/** Estimate reference USD cost from token counts + model name when a backend omits cost_usd. */
export function estimateTokenCostUsd({
  model, input_tokens = 0, output_tokens = 0, cache_read_tokens = 0, cache_write_tokens = 0,
  reasoning_tokens = 0, total_tokens = 0, fallbackRate = null,
} = {}) {
  const m = typeof model === 'string' ? model.trim() : '';
  if (!m || isExplicitFreeOrLocalModel(m)) return 0;
  const matched = MODEL_PRICE_RULES.find(([re]) => re.test(m));
  const rate = matched ? matched[1] : (Array.isArray(fallbackRate) && fallbackRate.length === 3 ? fallbackRate : null);
  if (!rate) return 0;
  const [inRate, outRate, cacheRate] = rate;
  let inTok = Math.max(0, Number(input_tokens) || 0);
  let outTok = Math.max(0, Number(output_tokens) || 0);
  const cacheR = Math.max(0, Number(cache_read_tokens) || 0);
  const cacheW = Math.max(0, Number(cache_write_tokens) || 0);
  const reasonTok = Math.max(0, Number(reasoning_tokens) || 0);
  if (inTok === 0 && outTok === 0 && total_tokens > 0) {
    inTok = Math.round(total_tokens * 0.8);
    outTok = Math.max(0, total_tokens - inTok);
  }
  const usd = ((inTok + cacheW) * inRate + (outTok + reasonTok) * outRate + cacheR * cacheRate) / 1_000_000;
  return Number.isFinite(usd) && usd > 0 ? Math.min(MAX_COST_USD, Math.round(usd * 1e6) / 1e6) : 0;
}

/** Fail-closed budget estimator (Q16): applies FALLBACK_UNKNOWN_MODEL_RATE for unmatched non-free models. */
export function estimateBudgetCostUsd(usage = {}) {
  const reported = Number(usage?.cost_usd);
  if (Number.isFinite(reported) && reported > 0) return Math.min(MAX_COST_USD, Math.round(reported * 1e6) / 1e6);
  const est = estimateTokenCostUsd({ ...usage, fallbackRate: FALLBACK_UNKNOWN_MODEL_RATE });
  if (est > 0) return est;
  // Handle empty model name with positive tokens under strict budget enforcement (unless explicitly free/local).
  const m = typeof usage?.model === 'string' ? usage.model.trim() : '';
  if (!m) {
    return estimateTokenCostUsd({ ...usage, model: 'unknown-paid-model', fallbackRate: FALLBACK_UNKNOWN_MODEL_RATE });
  }
  return 0;
}

function finiteNonNeg(raw, limit) {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > limit) return null;
  return raw;
}

function pickInt(sources, limit, keys) {
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const k of keys) {
      const v = finiteNonNeg(src[k], limit);
      if (v !== null) return Math.round(v);
    }
  }
  return null;
}

function pickFloat(sources, limit, keys) {
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const k of keys) {
      const v = finiteNonNeg(src[k], limit);
      if (v !== null) return Math.round(v * 1e6) / 1e6;
    }
  }
  return null;
}

/** Extract bounded numeric usage metrics from a daemon `usage` event or raw NDJSON summary event. */
export function extractEventUsage(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const data = ev.data && typeof ev.data === 'object' ? ev.data : null;
  if (!data) return null;
  const kind = String(ev.kind ?? '');
  const typ = typeof data.type === 'string' ? data.type : '';
  const isUsageLike = kind === 'usage'
    || typ === 'result'
    || typ === 'turn.completed'
    || typ === 'step_finish'
    || Boolean(data.usage && typeof data.usage === 'object')
    || Boolean(data.part?.tokens && typeof data.part.tokens === 'object');
  if (!isUsageLike) return null;

  const usageMap = data.usage && typeof data.usage === 'object' ? data.usage : null;
  const partMap = data.part && typeof data.part === 'object' ? data.part : null;
  const partTokens = partMap?.tokens && typeof partMap.tokens === 'object' ? partMap.tokens : null;
  const partCache = partTokens?.cache && typeof partTokens.cache === 'object' ? partTokens.cache : null;

  const tokenSources = [usageMap, partTokens, data];
  const explicitCacheSources = [usageMap, partTokens, data];
  const input_tokens = pickInt(tokenSources, MAX_TOKENS, ['input_tokens', 'inputTokens', 'prompt_tokens'])
    ?? pickInt([partTokens], MAX_TOKENS, ['input']);
  const output_tokens = pickInt(tokenSources, MAX_TOKENS, ['output_tokens', 'outputTokens', 'completion_tokens'])
    ?? pickInt([partTokens], MAX_TOKENS, ['output']);
  // OpenAI/Codex `cached_input_tokens` is a subset of `input_tokens`; Anthropic `cache_read_input_tokens` is additive.
  const additiveCacheRead = pickInt(explicitCacheSources, MAX_TOKENS, ['cache_read_input_tokens', 'cache_read_tokens', 'cacheReadTokens'])
    ?? pickInt([partCache], MAX_TOKENS, ['read']);
  const subsetCacheRead = pickInt(explicitCacheSources, MAX_TOKENS, ['cached_input_tokens']);
  const cache_read_tokens = additiveCacheRead ?? subsetCacheRead;
  const cache_write_tokens = pickInt(explicitCacheSources, MAX_TOKENS, ['cache_creation_input_tokens', 'cache_write_tokens', 'cacheWriteTokens'])
    ?? pickInt([partCache], MAX_TOKENS, ['write']);
  const explicit_total = pickInt(tokenSources, MAX_TOKENS, ['total_tokens', 'totalTokens'])
    ?? pickInt([partTokens], MAX_TOKENS, ['total']);
  const cost_usd = pickFloat([data, usageMap, partMap], MAX_COST_USD, ['total_cost_usd', 'cost_usd', 'costUSD', 'cost']);
  const duration_ms = pickInt([data, usageMap], MAX_DURATION_MS, ['duration_ms', 'durationMs']);
  const turns = pickInt([data, usageMap], 100000, ['num_turns', 'turns']);

  if (
    input_tokens === null && output_tokens === null && cache_read_tokens === null
    && cache_write_tokens === null && explicit_total === null && cost_usd === null
    && duration_ms === null && turns === null
  ) {
    return null;
  }
  const cacheIsSubset = additiveCacheRead === null && subsetCacheRead !== null;
  let total_tokens = explicit_total;
  if (total_tokens === null) {
    const sum = (input_tokens ?? 0) + (output_tokens ?? 0)
      + (cacheIsSubset ? 0 : (cache_read_tokens ?? 0)) + (cache_write_tokens ?? 0);
    if (sum > 0) total_tokens = sum;
  }
  const cumulative = data.cumulative === true || typ === 'result';
  return {
    input_tokens: input_tokens ?? 0,
    output_tokens: output_tokens ?? 0,
    cache_read_tokens: cache_read_tokens ?? 0,
    cache_write_tokens: cache_write_tokens ?? 0,
    total_tokens: total_tokens ?? 0,
    explicit_total: explicit_total !== null,
    cache_is_subset: cacheIsSubset,
    cost_usd: cost_usd ?? 0,
    duration_ms: duration_ms ?? 0,
    turns: turns ?? 0,
    cumulative,
  };
}

export function createUsageAccumulator() {
  return {
    incIn: 0, incOut: 0, incCacheR: 0, incCacheW: 0, incTotal: 0, incCost: 0, incTurns: 0, incDur: 0,
    cumIn: 0, cumOut: 0, cumCacheR: 0, cumCacheW: 0, cumTotal: 0, cumCost: 0, cumTurns: 0, cumDur: 0,
    toolCalls: 0,
    hasUsage: false,
    hasExplicitTotal: false,
    cacheIsSubset: false,
  };
}

export function applyEventToUsageAccumulator(acc, ev) {
  if (!acc || !ev) return acc;
  if (ev.kind === 'tool_call') acc.toolCalls += 1;
  const u = extractEventUsage(ev);
  if (!u) return acc;
  acc.hasUsage = true;
  if (u.explicit_total) acc.hasExplicitTotal = true;
  if (u.cache_is_subset) acc.cacheIsSubset = true;
  if (u.cumulative) {
    acc.cumIn = Math.max(acc.cumIn, u.input_tokens);
    acc.cumOut = Math.max(acc.cumOut, u.output_tokens);
    acc.cumCacheR = Math.max(acc.cumCacheR, u.cache_read_tokens);
    acc.cumCacheW = Math.max(acc.cumCacheW, u.cache_write_tokens);
    acc.cumTotal = Math.max(acc.cumTotal, u.total_tokens);
    acc.cumCost = Math.max(acc.cumCost, u.cost_usd);
    acc.cumTurns = Math.max(acc.cumTurns, u.turns);
    acc.cumDur = Math.max(acc.cumDur, u.duration_ms);
  } else {
    acc.incIn += u.input_tokens;
    acc.incOut += u.output_tokens;
    acc.incCacheR += u.cache_read_tokens;
    acc.incCacheW += u.cache_write_tokens;
    acc.incTotal += u.total_tokens;
    acc.incCost = Math.round((acc.incCost + u.cost_usd) * 1e6) / 1e6;
    const hasTokens = u.input_tokens > 0 || u.output_tokens > 0 || u.total_tokens > 0;
    acc.incTurns += u.turns > 0 ? u.turns : (hasTokens ? 1 : 0);
    acc.incDur += u.duration_ms;
  }
  return acc;
}

export function finalizeUsageSummary(acc, { started_at, finished_at, state, model, nowMs = Date.now() } = {}) {
  const safe = acc ?? createUsageAccumulator();
  const input_tokens = Math.max(safe.incIn, safe.cumIn);
  const output_tokens = Math.max(safe.incOut, safe.cumOut);
  const cache_read_tokens = Math.max(safe.incCacheR, safe.cumCacheR);
  const cache_write_tokens = Math.max(safe.incCacheW, safe.cumCacheW);
  const trackedTotal = Math.max(safe.incTotal, safe.cumTotal);
  const derivedTotal = input_tokens + output_tokens
    + (safe.cacheIsSubset ? 0 : cache_read_tokens) + cache_write_tokens;
  const total_tokens = safe.hasExplicitTotal && trackedTotal > 0 ? trackedTotal : Math.max(trackedTotal, derivedTotal);
  const cost_usd = Math.round(Math.max(safe.incCost, safe.cumCost) * 1e6) / 1e6;
  const estimated_cost_usd = cost_usd === 0 && total_tokens > 0
    ? estimateTokenCostUsd({ model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens })
    : 0;
  const turns = Math.max(safe.incTurns, safe.cumTurns);
  let wallMs = 0;
  const startMs = started_at ? Date.parse(started_at) : NaN;
  const endMs = finished_at ? Date.parse(finished_at) : (state === 'running' ? nowMs : NaN);
  if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
    wallMs = Math.min(MAX_DURATION_MS, Math.round(endMs - startMs));
  }
  const duration_ms = wallMs > 0 ? wallMs : Math.max(safe.incDur, safe.cumDur);
  return {
    input_tokens,
    output_tokens,
    cache_read_tokens,
    cache_write_tokens,
    total_tokens,
    cost_usd,
    ...(estimated_cost_usd > 0 ? { estimated_cost_usd, cost_estimated: true } : {}),
    turns,
    tool_calls: safe.toolCalls,
    duration_ms,
    has_usage: safe.hasUsage || total_tokens > 0 || cost_usd > 0,
  };
}

export function summarizeRunUsage({ started_at, finished_at, state, model, events = [], nowMs = Date.now() } = {}) {
  const acc = createUsageAccumulator();
  for (const ev of events) applyEventToUsageAccumulator(acc, ev);
  return finalizeUsageSummary(acc, { started_at, finished_at, state, model, nowMs });
}

export function aggregateFleetUsage(runs = [], { fallbackPricing = false } = {}) {
  const mkBucket = extra => ({
    ...extra, run_count: 0, active_runs: 0, input_tokens: 0, output_tokens: 0,
    cache_read_tokens: 0, cache_write_tokens: 0, total_tokens: 0,
    cost_usd: 0, estimated_cost_usd: 0, effective_cost_usd: 0, tool_calls: 0, duration_ms: 0,
  });
  const total = mkBucket({});
  const byHost = new Map();
  const byBackend = new Map();
  const addTo = (bucket, u, active, model) => {
    bucket.run_count += 1;
    if (active) bucket.active_runs += 1;
    bucket.input_tokens += u.input_tokens ?? 0;
    bucket.output_tokens += u.output_tokens ?? 0;
    bucket.cache_read_tokens += u.cache_read_tokens ?? 0;
    bucket.cache_write_tokens += u.cache_write_tokens ?? 0;
    bucket.total_tokens += u.total_tokens ?? 0;
    const rep = Number(u.cost_usd ?? 0) || 0;
    let est = rep === 0 ? (Number(u.estimated_cost_usd ?? 0) || 0) : 0;
    // CP-06: reuse BudgetLedger conservative fallback pricing for unknown models under budget metering.
    if (fallbackPricing && rep === 0 && est === 0 && (u.total_tokens ?? 0) > 0) {
      est = estimateBudgetCostUsd({ model: model ?? '', ...u });
    }
    bucket.cost_usd = Math.round((bucket.cost_usd + rep) * 1e6) / 1e6;
    bucket.estimated_cost_usd = Math.round((bucket.estimated_cost_usd + est) * 1e6) / 1e6;
    bucket.effective_cost_usd = Math.round((bucket.cost_usd + bucket.estimated_cost_usd) * 1e6) / 1e6;
    bucket.tool_calls += u.tool_calls ?? 0;
    bucket.duration_ms += u.duration_ms ?? 0;
  };
  for (const r of runs) {
    const u = r?.usage_summary ?? finalizeUsageSummary(null, r);
    const active = r?.state === 'running';
    addTo(total, u, active, r?.model);
    const hKey = r?.host_id || 'unknown';
    if (!byHost.has(hKey)) byHost.set(hKey, mkBucket({ host_id: hKey }));
    addTo(byHost.get(hKey), u, active, r?.model);
    const bKey = r?.backend || 'unknown';
    if (!byBackend.has(bKey)) byBackend.set(bKey, mkBucket({ backend: bKey }));
    addTo(byBackend.get(bKey), u, active, r?.model);
  }
  return {
    ...total,
    by_host: [...byHost.values()].sort((a, b) => b.total_tokens - a.total_tokens || b.run_count - a.run_count),
    by_backend: [...byBackend.values()].sort((a, b) => b.total_tokens - a.total_tokens || b.run_count - a.run_count),
  };
}

/** Normalize a raw approval_request event into a concise, sanitized pending_approval descriptor. */
export function extractPendingApprovalDetail(ev) {
  const d = ev?.data && typeof ev.data === 'object' ? ev.data : {};
  const item = d.item && typeof d.item === 'object' ? d.item : null;
  const raw = d.raw && typeof d.raw === 'object' ? d.raw : null;
  const tc = raw?.toolCall && typeof raw.toolCall === 'object' ? raw.toolCall : null;
  const req = (d.request && typeof d.request === 'object' ? d.request : null) ?? item ?? tc ?? raw ?? d;
  const inp = (req.input && typeof req.input === 'object' ? req.input : null)
    ?? (req.arguments && typeof req.arguments === 'object' ? req.arguments : null)
    ?? (req.rawInput && typeof req.rawInput === 'object' ? req.rawInput : null) ?? req;
  const toolName = String(req.tool_name || req.tool || req.name || d.tool_name || d.tool || req.title || req.kind || req.type || '').trim();
  const cmd = String(req.command || req.cmd || inp.command || inp.cmd || d.cmd || d.command || '').trim();
  const filePath = String(req.file_path || req.path || inp.file_path || inp.path || d.file_path || d.path || '').trim();
  const editDetail = (inp.old_string !== undefined || inp.new_string !== undefined)
    ? `${filePath ? `${filePath}\n` : ''}- ${String(inp.old_string ?? '').slice(0, 400)}\n+ ${String(inp.new_string ?? '').slice(0, 400)}`
    : '';
  const rawSummary = String(req.summary || req.description || d.summary || cmd || filePath || '').trim();
  const safeSummary = redactForgeSecrets(rawSummary).slice(0, 240);
  const safeDetailText = redactForgeSecrets((cmd || editDetail || rawSummary).slice(0, 2000));
  return {
    approval_id: String(d.approval_id ?? ''),
    tool_name: redactForgeSecrets(toolName).slice(0, 80),
    summary: safeSummary,
    ...(filePath ? { file_path: filePath.slice(0, 260) } : {}),
    ...(safeDetailText ? { detail_text: safeDetailText } : {}),
    truncated: Boolean(d.truncated || req.truncated || d.incomplete || req.incomplete),
    has_details: Boolean(toolName || safeSummary || safeDetailText),
  };
}
