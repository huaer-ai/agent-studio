package runner

import (
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/ringbuf"
)

func TestExtractUsageMetricsAcrossBackends(t *testing.T) {
	claudeObj := map[string]any{
		"type":           "result",
		"is_error":       false,
		"result":         "secret prompt text must never leak",
		"total_cost_usd": 0.0425,
		"duration_ms":    float64(18420),
		"num_turns":      float64(3),
		"usage": map[string]any{
			"input_tokens":                float64(1200),
			"output_tokens":               float64(450),
			"cache_read_input_tokens":     float64(800),
			"cache_creation_input_tokens": float64(150),
		},
	}
	m, ok := extractUsageMetrics(claudeObj)
	if !ok {
		t.Fatalf("expected claude usage metrics")
	}
	if m["input_tokens"] != int64(1200) || m["output_tokens"] != int64(450) || m["cache_read_tokens"] != int64(800) || m["cache_write_tokens"] != int64(150) {
		t.Fatalf("unexpected claude token counts: %+v", m)
	}
	if m["total_tokens"] != int64(2600) || m["cost_usd"] != 0.0425 || m["duration_ms"] != int64(18420) || m["turns"] != int64(3) || m["cumulative"] != true {
		t.Fatalf("unexpected claude totals: %+v", m)
	}
	if _, leaked := m["result"]; leaked {
		t.Fatalf("usage event must not leak raw text")
	}

	codexObj := map[string]any{
		"type": "turn.completed",
		"usage": map[string]any{
			"input_tokens":        float64(500),
			"cached_input_tokens": float64(200),
			"output_tokens":       float64(125),
		},
	}
	cm, ok := extractUsageMetrics(codexObj)
	if !ok || cm["input_tokens"] != int64(500) || cm["cache_read_tokens"] != int64(200) || cm["output_tokens"] != int64(125) || cm["total_tokens"] != int64(625) {
		t.Fatalf("unexpected codex metrics: %+v", cm)
	}
	if _, isCum := cm["cumulative"]; isCum {
		t.Fatalf("codex turn.completed should not be marked cumulative")
	}

	ocObj := map[string]any{
		"type": "step_finish",
		"part": map[string]any{
			"cost": 0.011,
			"tokens": map[string]any{
				"input":  float64(300),
				"output": float64(90),
				"cache":  map[string]any{"read": float64(40), "write": float64(10)},
			},
		},
	}
	om, ok := extractUsageMetrics(ocObj)
	if !ok || om["input_tokens"] != int64(300) || om["output_tokens"] != int64(90) || om["cache_read_tokens"] != int64(40) || om["cost_usd"] != 0.011 {
		t.Fatalf("unexpected opencode metrics: %+v", om)
	}

	if _, ok := extractUsageMetrics(map[string]any{"type": "result", "usage": map[string]any{"input_tokens": float64(-5)}}); ok {
		t.Fatalf("negative tokens must be rejected")
	}
}

func TestIngestStructuredEmitsUsageEvent(t *testing.T) {
	mp := &ManagedProcess{buf: ringbuf.New("run-usage-test", 64)}
	mp.ingestStructured(map[string]any{
		"type":           "result",
		"total_cost_usd": 0.015,
		"usage":          map[string]any{"input_tokens": float64(100), "output_tokens": float64(50)},
	})
	mp.ingestStructured(map[string]any{
		"type":  "turn.completed",
		"usage": map[string]any{"input_tokens": float64(80), "output_tokens": float64(20)},
	})
	mp.ingestStructured(map[string]any{
		"type": "step_finish",
		"part": map[string]any{"cost": 0.005, "tokens": map[string]any{"input": float64(40), "output": float64(10)}},
	})
	events, _, _ := mp.buf.Replay(0)
	if len(events) != 3 {
		t.Fatalf("expected 3 usage events, got %d: %+v", len(events), events)
	}
	for i, ev := range events {
		if ev.Kind != "usage" {
			t.Fatalf("event %d kind=%q want usage", i, ev.Kind)
		}
	}
}
