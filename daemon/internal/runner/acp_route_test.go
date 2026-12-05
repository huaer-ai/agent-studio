package runner

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

// TestAgyInterleavedRouteRecoveryPreservesSelectedRoute covers review #6202001292 Finding 3:
// Agy bare "third/low" -> "high" times out -> "medium" requested -> old late ACK confirms "other/third"
// then new ACK confirms "oaic/third + medium" (tested both timely and late) -> subsequent same-route
// SwitchModel("oaic/third") MUST succeed without provider-switch-requires-restart.
func TestAgyInterleavedRouteRecoveryPreservesSelectedRoute(t *testing.T) {
	dir, managed := setupOrderingProfile(t)
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	agyShim := `#!/bin/sh
while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_agy_r","configOptions":[{"id":"model","category":"model","currentValue":"oaic/corp-r1"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"effort"'*'"value":"high"'*|*'"value":"high"'*'"configId":"effort"'*)
      (sleep 0.10; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"other/third"},{"id":"effort","category":"thought_level","currentValue":"high"}]}}\n' "$rid") & ;;
    *'"configId":"effort"'*'"value":"medium"'*|*'"value":"medium"'*'"configId":"effort"'*)
      (sleep 0.16; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/third"},{"id":"effort","category":"thought_level","currentValue":"medium"}]}}\n' "$rid") & ;;
    *'"configId":"model"'*'"value":"third"'*|*'"value":"third"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/third"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "agy"), []byte(agyShim), 0o755); err != nil {
		t.Fatalf("write agyShim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) {
		return "http://127.0.0.1:29993", "tok-r3"
	})

	for _, lateNewAck := range []bool{false, true} {
		runID := "run-agy-timely"
		if lateNewAck {
			runID = "run-agy-late"
		}
		sup.switchTimeout = 400 * time.Millisecond
		if _, err := sup.Start(proto.AgentStartParams{RunID: runID, EnvID: "ws-r3", Backend: proto.BackendAgy, Workdir: dir}); err != nil {
			t.Fatalf("Start %s failed: %v", runID, err)
		}
		defer func(id string) { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: id, Force: true}) }(runID)
		if swInit, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: runID, Model: "third"}); err != nil || swInit.Model != "third" || swInit.ReasoningEffort != "low" {
			t.Fatalf("%s: init bare third/low failed: sw=%+v err=%v", runID, swInit, err)
		}
		sup.switchTimeout = 50 * time.Millisecond
		if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: runID, Model: "third", ReasoningEffort: "high"}); err == nil || !strings.Contains(err.Error(), "model-switch-result-unknown") {
			t.Fatalf("%s: expected timeout on high, got: %v", runID, err)
		}
		if !lateNewAck {
			sup.switchTimeout = 400 * time.Millisecond
			swMed, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: runID, Model: "third", ReasoningEffort: "medium"})
			if err != nil || swMed.Model != "third" || swMed.ReasoningEffort != "medium" {
				t.Fatalf("%s: timely medium ACK after late other/third must succeed as third/medium, got sw=%+v err=%v", runID, swMed, err)
			}
		} else {
			if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: runID, Model: "third", ReasoningEffort: "medium"}); err == nil || !strings.Contains(err.Error(), "model-switch-result-unknown") {
				t.Fatalf("%s: expected timeout on medium in lateNewAck mode, got: %v", runID, err)
			}
			deadline := time.Now().Add(600 * time.Millisecond)
			for time.Now().Before(deadline) {
				if cur := findRun(sup, "ws-r3", runID); cur.Model == "third" && cur.ReasoningEffort == "medium" {
					break
				}
				time.Sleep(15 * time.Millisecond)
			}
			sup.switchTimeout = 400 * time.Millisecond
		}
		if cur := findRun(sup, "ws-r3", runID); cur.Model != "third" || cur.ReasoningEffort != "medium" {
			t.Fatalf("%s: expected List third/medium before follow-up switch, got %+v", runID, cur)
		}
		if swAgain, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: runID, Model: "oaic/third"}); err != nil || swAgain.Model != "oaic/third" {
			t.Fatalf("%s: subsequent same-route oaic/third must succeed without restart, got sw=%+v err=%v", runID, swAgain, err)
		}
	}
}

// TestAgyNamespacedUpstreamIDPreservesSelectedProviderRoute covers all 8 combinations of review #6202080804:
// {org/third, oaic/org/third} x {model switch, effort-only switch} x {timely ACK, late ACK}.
// Backend confirms exact upstream ID "org/third"; selected provider MUST remain "oaic" so follow-up SwitchModel("oaic/third") succeeds.
func TestAgyNamespacedUpstreamIDPreservesSelectedProviderRoute(t *testing.T) {
	dir, managed := setupOrderingProfile(t)
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	delayFile := filepath.Join(dir, "delay")
	agyShim := `#!/bin/sh
while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  d=$(cat ` + delayFile + ` 2>/dev/null || echo 0)
  case "$line" in
    *'"method":"initialize"'*) printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/new"'*) printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_ns","configOptions":[{"id":"model","category":"model","currentValue":"oaic/corp-r1"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"model"'*'"value":"org/third"'*|*'"value":"org/third"'*'"configId":"model"'*)
      (sleep "$d"; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"org/third"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid") & ;;
    *'"configId":"effort"'*'"value":"high"'*|*'"value":"high"'*'"configId":"effort"'*)
      (sleep "$d"; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"org/third"},{"id":"effort","category":"thought_level","currentValue":"high"}]}}\n' "$rid") & ;;
    *'"configId":"model"'*'"value":"third"'*|*'"value":"third"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"third"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "agy"), []byte(agyShim), 0o755); err != nil {
		t.Fatalf("write agyShim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) { return "http://127.0.0.1:29994", "tok-ns" })
	for i, tc := range []struct {
		model      string
		effortOnly bool
		late       bool
	}{
		{"org/third", false, false}, {"org/third", false, true}, {"org/third", true, false}, {"org/third", true, true},
		{"oaic/org/third", false, false}, {"oaic/org/third", false, true}, {"oaic/org/third", true, false}, {"oaic/org/third", true, true},
	} {
		runID := "run-ns-" + string(rune('a'+i))
		_ = os.WriteFile(delayFile, []byte("0"), 0o600)
		sup.switchTimeout = 300 * time.Millisecond
		if _, err := sup.Start(proto.AgentStartParams{RunID: runID, EnvID: "ws-ns", Backend: proto.BackendAgy, Workdir: dir}); err != nil {
			t.Fatalf("%s start failed: %v", runID, err)
		}
		defer func(id string) { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: id, Force: true}) }(runID)
		if tc.effortOnly {
			if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: runID, Model: tc.model}); err != nil {
				t.Fatalf("%s prep %s failed: %v", runID, tc.model, err)
			}
		}
		if tc.late {
			_ = os.WriteFile(delayFile, []byte("0.08"), 0o600)
			sup.switchTimeout = 30 * time.Millisecond
		}
		req := proto.AgentSwitchModelParams{RunID: runID, Model: tc.model}
		if tc.effortOnly {
			req.ReasoningEffort = "high"
		}
		_, err := sup.SwitchModel(req)
		if tc.late {
			if err == nil || !strings.Contains(err.Error(), "model-switch-result-unknown") {
				t.Fatalf("%s expected timeout, got %v", runID, err)
			}
			time.Sleep(140 * time.Millisecond)
		} else if err != nil {
			t.Fatalf("%s timely switch (%+v) failed: %v", runID, tc, err)
		}
		_ = os.WriteFile(delayFile, []byte("0"), 0o600)
		sup.switchTimeout = 300 * time.Millisecond
		if sw, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: runID, Model: "oaic/third"}); err != nil || sw.Model != "oaic/third" {
			t.Fatalf("%s (%+v): follow-up oaic/third must succeed without provider-switch-requires-restart, got sw=%+v err=%v", runID, tc, sw, err)
		}
	}
}

// TestAgyHandshakeNamespacedModelPreservesBoundProviderRoute covers review #6202232260 Item 2:
// When session/new handshake returns namespaced upstream model "org/third" under bound provider "oaic",
// handshake MUST resolve providerRoute="oaic" (never "org") so the very first hot SwitchModel("oaic/third") succeeds.
func TestAgyHandshakeNamespacedModelPreservesBoundProviderRoute(t *testing.T) {
	dir, managed := setupOrderingProfile(t)
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	agyShim := `#!/bin/sh
while IFS= read -r line; do
  tmp=${line#*'"id":"'}; rid=${tmp%%'"'*}
  case "$line" in
    *'"method":"initialize"'*) printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/new"'*) printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_hs","configOptions":[{"id":"model","category":"model","currentValue":"org/third"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"model"'*'"value":"third"'*|*'"value":"third"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"third"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "agy"), []byte(agyShim), 0o755); err != nil {
		t.Fatalf("write agyShim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) { return "http://127.0.0.1:29995", "tok-hs" })
	sup.switchTimeout = 300 * time.Millisecond

	startRes, err := sup.Start(proto.AgentStartParams{RunID: "run-hs-ns", EnvID: "ws-hs", Backend: proto.BackendAgy, Workdir: dir})
	if err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-hs-ns", Force: true}) }()
	if startRes.Model != "org/third" {
		t.Fatalf("expected handshake model org/third, got %+v", startRes)
	}
	if sw, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-hs-ns", Model: "oaic/third"}); err != nil || sw.Model != "oaic/third" {
		t.Fatalf("first same-provider SwitchModel(oaic/third) after handshake org/third must succeed without restart, got sw=%+v err=%v", sw, err)
	}
}

// TestACPHandshakePreservesBoundProviderWhenMultipleProvidersShareBareModel covers review #6202310125:
// Both "aaa" and "oaic" provide bare model "shared"; non-container OpenCode is bound to "oaic/shared".
// When backend ACK returns bare "shared" in session/new, session/load, or explicit handshake model override,
// bound provider MUST stay "oaic" (NOT lexicographical first "aaa") so first SwitchModel("oaic/next") succeeds.
func TestACPHandshakePreservesBoundProviderWhenMultipleProvidersShareBareModel(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	content := proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"aaa":  {API: "openai-completions", BaseURL: "https://aaa.example/v1", Models: []any{map[string]any{"id": "shared", "name": "Shared A"}}},
				"oaic": {API: "openai-completions", BaseURL: "https://oaic.example/v1", Models: []any{map[string]any{"id": "shared", "name": "Shared O"}, map[string]any{"id": "next", "name": "Next O"}}},
			},
			BackendBindings: map[string]json.RawMessage{
				"opencode": json.RawMessage(`{"provider":"oaic","model":"shared"}`),
			},
		},
	}
	if _, _, err := syncer.New(managed).Sync("p-amb", "d-amb", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	initModelFile := filepath.Join(dir, "init-model")
	ocShim := `#!/bin/sh
while IFS= read -r line; do
  tmp=${line#*'"id":"'}; rid=${tmp%%'"'*}
  initm=$(cat ` + initModelFile + ` 2>/dev/null || echo shared)
  case "$line" in
    *'"method":"initialize"'*) printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/new"'*) printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_amb","configOptions":[{"id":"model","category":"model","currentValue":"%s"}]}}\n' "$rid" "$initm" ;;
    *'"method":"session/load"'*) printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_amb","configOptions":[{"id":"model","category":"model","currentValue":"%s"}]}}\n' "$rid" "$initm" ;;
    *'"configId":"model"'*'"value":"oaic/shared"'*|*'"value":"oaic/shared"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"shared"}]}}\n' "$rid" ;;
    *'"configId":"model"'*'"value":"oaic/next"'*|*'"value":"oaic/next"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/next"}]}}\n' "$rid" ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(ocShim), 0o755); err != nil {
		t.Fatalf("write ocShim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) { return "http://127.0.0.1:29997", "tok-amb" })
	sup.switchTimeout = 300 * time.Millisecond

	for _, tc := range []struct {
		name      string
		initModel string
		start     proto.AgentStartParams
	}{
		{"session-new", "shared", proto.AgentStartParams{RunID: "run-amb-new", EnvID: "ws-amb", Backend: proto.BackendOpencode, Workdir: dir}},
		{"session-load", "shared", proto.AgentStartParams{RunID: "run-amb-load", EnvID: "ws-amb", Backend: proto.BackendOpencode, Workdir: dir, NativeSessionID: "ses_amb"}},
		{"handshake-override", "other-init", proto.AgentStartParams{RunID: "run-amb-ovr", EnvID: "ws-amb", Backend: proto.BackendOpencode, Workdir: dir, Model: "oaic/shared"}},
	} {
		_ = os.WriteFile(initModelFile, []byte(tc.initModel), 0o600)
		if _, err := sup.Start(tc.start); err != nil {
			t.Fatalf("%s: Start failed: %v", tc.name, err)
		}
		defer func(id string) { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: id, Force: true}) }(tc.start.RunID)
		if sw, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: tc.start.RunID, Model: "oaic/next"}); err != nil || sw.Model != "oaic/next" {
			t.Fatalf("%s: first SwitchModel(oaic/next) must succeed on bound oaic without rebinding to aaa, got sw=%+v err=%v", tc.name, sw, err)
		}
	}
}

// TestBareHostClaudeUnlistedModelPreservesHostEndpointAndRefusesCrossRouteSwitch covers review #6202405463 Finding 1:
// Bare-host Claude launched with an unlisted bare model inherits host ANTHROPIC_BASE_URL (/_llm/aaa), so providerRoute
// MUST NOT be fabricated from profile backend_bindings (oaic); hot-switching to oaic/next MUST reject with provider-switch-requires-restart.
func TestBareHostClaudeUnlistedModelPreservesHostEndpointAndRefusesCrossRouteSwitch(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	content := proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"aaa":  {API: "anthropic-messages", BaseURL: "https://aaa.example/v1", Models: []any{map[string]any{"id": "next", "name": "Next A"}}},
				"oaic": {API: "anthropic-messages", BaseURL: "https://oaic.example/v1", Models: []any{map[string]any{"id": "shared", "name": "Shared O"}, map[string]any{"id": "next", "name": "Next O"}}},
			},
			BackendBindings: map[string]json.RawMessage{
				"claude-code": json.RawMessage(`{"provider":"oaic","model":"shared"}`),
			},
		},
	}
	if _, _, err := syncer.New(managed).Sync("p-cl", "d-cl", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	envLog := filepath.Join(dir, "claude-endpoint.txt")
	claudeShim := `#!/bin/sh
printf '%s\n' "$ANTHROPIC_BASE_URL" > ` + envLog + `
while IFS= read -r line; do
  case "$line" in
    *'"subtype":"set_model"'*)
      tmp=${line#*'"request_id":"'}; rid=${tmp%%'"'*}
      printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s"}}\n' "$rid" ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "claude"), []byte(claudeShim), 0o755); err != nil {
		t.Fatalf("write claude shim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("ANTHROPIC_BASE_URL", "http://127.0.0.1:29998/_llm/aaa")
	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) { return "http://127.0.0.1:29998", "tok-cl" })
	sup.switchTimeout = 300 * time.Millisecond

	if _, err := sup.Start(proto.AgentStartParams{RunID: "run-cl-unlisted", EnvID: "ws-cl", Backend: proto.BackendClaudeCode, Workdir: dir, Model: "native-unlisted"}); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-cl-unlisted", Force: true}) }()
	deadline := time.Now().Add(500 * time.Millisecond)
	for time.Now().Before(deadline) {
		if raw, err := os.ReadFile(envLog); err == nil && len(strings.TrimSpace(string(raw))) > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	gotEndpoint, err := os.ReadFile(envLog)
	if err != nil || strings.TrimSpace(string(gotEndpoint)) != "http://127.0.0.1:29998/_llm/aaa" {
		t.Fatalf("child Claude subprocess must inherit /_llm/aaa endpoint, got %q (err=%v)", strings.TrimSpace(string(gotEndpoint)), err)
	}
	if sw, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-cl-unlisted", Model: "oaic/next"}); err == nil || !strings.Contains(err.Error(), "provider-switch-requires-restart") {
		t.Fatalf("SwitchModel(oaic/next) on unlisted-model run bound to host /_llm/aaa must refuse with provider-switch-requires-restart, got sw=%+v err=%v", sw, err)
	}
}

// TestOpenCodeResumeExplicitModelOverrideBareAckUpdatesProviderRoute covers review #6202405463 Finding 2:
// Resumed bare-host OpenCode loads "aaa/shared", then explicit handshake override "oaic/old" succeeds returning bare "old"
// (which exists only under "oaic"). Subsequent SwitchModel("oaic/next") MUST succeed without staying pinned to "aaa".
func TestOpenCodeResumeExplicitModelOverrideBareAckUpdatesProviderRoute(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	content := proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"aaa":  {API: "openai-completions", BaseURL: "https://aaa.example/v1", Models: []any{map[string]any{"id": "shared", "name": "Shared A"}}},
				"oaic": {API: "openai-completions", BaseURL: "https://oaic.example/v1", Models: []any{map[string]any{"id": "old", "name": "Old O"}, map[string]any{"id": "next", "name": "Next O"}}},
			},
		},
	}
	if _, _, err := syncer.New(managed).Sync("p-res", "d-res", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	ocShim := `#!/bin/sh
while IFS= read -r line; do
  tmp=${line#*'"id":"'}; rid=${tmp%%'"'*}
  case "$line" in
    *'"method":"initialize"'*) printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/load"'*) printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_old","configOptions":[{"id":"model","category":"model","currentValue":"aaa/shared"}]}}\n' "$rid" ;;
    *'"configId":"model"'*'"value":"oaic/old"'*|*'"value":"oaic/old"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"old"}]}}\n' "$rid" ;;
    *'"configId":"model"'*'"value":"oaic/next"'*|*'"value":"oaic/next"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/next"}]}}\n' "$rid" ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(ocShim), 0o755); err != nil {
		t.Fatalf("write ocShim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) { return "http://127.0.0.1:29999", "tok-res" })
	sup.switchTimeout = 300 * time.Millisecond

	if _, err := sup.Start(proto.AgentStartParams{RunID: "run-res-ovr", EnvID: "ws-res", Backend: proto.BackendOpencode, Workdir: dir, NativeSessionID: "ses_old", Model: "oaic/old"}); err != nil {
		t.Fatalf("Start resume with oaic/old failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-res-ovr", Force: true}) }()
	if sw, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-res-ovr", Model: "oaic/next"}); err != nil || sw.Model != "oaic/next" {
		t.Fatalf("SwitchModel(oaic/next) after resumed explicit override to oaic/old (bare ACK old) must succeed, got sw=%+v err=%v", sw, err)
	}
}
