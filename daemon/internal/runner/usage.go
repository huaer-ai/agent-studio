package runner

import "math"

const (
	maxUsageTokens   = 1e12
	maxUsageCostUSD  = 1e6
	maxUsageDuration = 86_400_000 * 30 // 30 days in ms
)

func finiteNonNegFloat(raw any, limit float64) (float64, bool) {
	var v float64
	switch n := raw.(type) {
	case float64:
		v = n
	case int:
		v = float64(n)
	case int64:
		v = float64(n)
	default:
		return 0, false
	}
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > limit {
		return 0, false
	}
	return v, true
}

func finiteNonNegInt(raw any, limit float64) (int64, bool) {
	v, ok := finiteNonNegFloat(raw, limit)
	if !ok {
		return 0, false
	}
	return int64(math.Round(v)), true
}

func pickInt(m map[string]any, limit float64, keys ...string) (int64, bool) {
	if m == nil {
		return 0, false
	}
	for _, k := range keys {
		if v, ok := finiteNonNegInt(m[k], limit); ok {
			return v, true
		}
	}
	return 0, false
}

func pickFloat(m map[string]any, limit float64, keys ...string) (float64, bool) {
	if m == nil {
		return 0, false
	}
	for _, k := range keys {
		if v, ok := finiteNonNegFloat(m[k], limit); ok {
			return v, true
		}
	}
	return 0, false
}

// extractUsageMetrics extracts bounded, non-sensitive token/cost/duration counters from
// Claude Code (`result`), Codex (`turn.completed`), OpenCode (`step_finish`), and ACP/custom
// usage payloads. Never forwards prompts, tool args, or secrets.
func extractUsageMetrics(obj map[string]any) (map[string]any, bool) {
	if obj == nil {
		return nil, false
	}
	typ, _ := obj["type"].(string)
	usageMap, _ := obj["usage"].(map[string]any)
	partMap, _ := obj["part"].(map[string]any)
	var partTokens map[string]any
	var partCache map[string]any
	if partMap != nil {
		partTokens, _ = partMap["tokens"].(map[string]any)
		if partTokens != nil {
			partCache, _ = partTokens["cache"].(map[string]any)
		}
	}

	out := map[string]any{}
	setInt := func(key string, sources []map[string]any, limit float64, names ...string) {
		for _, src := range sources {
			if v, ok := pickInt(src, limit, names...); ok {
				out[key] = v
				return
			}
		}
	}
	tokenSources := []map[string]any{usageMap, partTokens, obj}
	setInt("input_tokens", tokenSources, maxUsageTokens, "input_tokens", "inputTokens", "prompt_tokens", "input")
	setInt("output_tokens", tokenSources, maxUsageTokens, "output_tokens", "outputTokens", "completion_tokens", "output")
	cacheReadSources := []map[string]any{usageMap, partTokens, obj}
	if v, ok := pickInt(partCache, maxUsageTokens, "read"); ok {
		out["cache_read_tokens"] = v
	} else {
		setInt("cache_read_tokens", cacheReadSources, maxUsageTokens,
			"cache_read_input_tokens", "cached_input_tokens", "cache_read_tokens", "cacheReadTokens")
	}
	if v, ok := pickInt(partCache, maxUsageTokens, "write"); ok {
		out["cache_write_tokens"] = v
	} else {
		setInt("cache_write_tokens", cacheReadSources, maxUsageTokens,
			"cache_creation_input_tokens", "cache_write_tokens", "cacheWriteTokens")
	}
	setInt("total_tokens", tokenSources, maxUsageTokens, "total_tokens", "totalTokens", "total")

	for _, src := range []map[string]any{obj, usageMap, partMap} {
		if cost, ok := pickFloat(src, maxUsageCostUSD, "total_cost_usd", "cost_usd", "costUSD", "cost"); ok {
			out["cost_usd"] = math.Round(cost*1e6) / 1e6
			break
		}
	}
	if dur, ok := pickInt(obj, maxUsageDuration, "duration_ms", "durationMs"); ok {
		out["duration_ms"] = dur
	} else if durSec, ok := pickFloat(obj, maxUsageDuration/1000.0, "duration_seconds", "durationSeconds"); ok {
		out["duration_ms"] = int64(math.Round(durSec * 1000))
	}
	setInt("reasoning_tokens", tokenSources, maxUsageTokens, "reasoning_tokens", "reasoningTokens", "thinking_tokens", "thinkingTokens")
	if turns, ok := pickInt(obj, 100000, "num_turns", "turns"); ok {
		out["turns"] = turns
	}

	if len(out) == 0 {
		return nil, false
	}
	if _, hasTotal := out["total_tokens"]; !hasTotal {
		inTok, _ := out["input_tokens"].(int64)
		outTok, _ := out["output_tokens"].(int64)
		cacheR, _ := out["cache_read_tokens"].(int64)
		cacheW, _ := out["cache_write_tokens"].(int64)
		// OpenAI/Codex `cached_input_tokens` is a subset of `input_tokens`; do not double-count.
		_, hasOpenAICached := map[string]any(usageMap)["cached_input_tokens"]
		sum := inTok + outTok + cacheW
		if !hasOpenAICached {
			sum += cacheR
		}
		if sum > 0 {
			out["total_tokens"] = sum
		}
	}
	if typ == "result" {
		out["cumulative"] = true
	}
	return out, true
}

func (r *ManagedProcess) emitUsageIfPresent(obj map[string]any) {
	if metrics, ok := extractUsageMetrics(obj); ok {
		r.appendOutputEvent("usage", metrics)
	}
}
