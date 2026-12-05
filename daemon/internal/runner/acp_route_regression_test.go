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

// TestContainerClaudeUnlistedModelMatchesActualProfileEndpoint covers review #6202506572 Item 1:
// Two Anthropic providers ("aaa", "oaic"), binding "oaic/shared", Profile env sets ANTHROPIC_BASE_URL=/_llm/oaic,
// and run starts in container with unlisted bare model "native-unlisted". Subprocess receives /_llm/oaic, so
// boundRoute MUST match "oaic" (NOT lexicographical first "aaa"): SwitchModel("aaa/next") MUST reject and SwitchModel("oaic/next") MUST succeed.
func TestContainerClaudeUnlistedModelMatchesActualProfileEndpoint(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	content := proto.ProfileContent{
		Env: map[string]string{
			"ANTHROPIC_BASE_URL": "http://127.0.0.1:18080/_llm/oaic",
		},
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
	if _, _, err := syncer.New(managed).Sync("p-ccl", "d-ccl", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	envLog := filepath.Join(dir, "docker-env.txt")
	dockerShim := `#!/bin/sh
printf '%s\n' "$@" > ` + envLog + `
while IFS= read -r line; do
  case "$line" in
    *'"subtype":"set_model"'*)
      tmp=${line#*'"request_id":"'}; rid=${tmp%%'"'*}
      printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s"}}\n' "$rid" ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "docker"), []byte(dockerShim), 0o755); err != nil {
		t.Fatalf("write docker shim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	sup := NewSupervisor().WithManagedDir(managed)
	sup.switchTimeout = 300 * time.Millisecond

	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-ccl", EnvID: "ws-ccl", ContainerID: "cid-ccl", Backend: proto.BackendClaudeCode, Workdir: "/workspace", Model: "native-unlisted",
	}); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-ccl", Force: true}) }()
	deadline := time.Now().Add(500 * time.Millisecond)
	for time.Now().Before(deadline) {
		if raw, err := os.ReadFile(envLog); err == nil && len(raw) > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	argsRaw, err := os.ReadFile(envLog)
	if err != nil || !strings.Contains(string(argsRaw), "ANTHROPIC_BASE_URL=http://127.0.0.1:18080/_llm/oaic") {
		t.Fatalf("docker exec must pass ANTHROPIC_BASE_URL=/_llm/oaic, got:\n%s (err=%v)", string(argsRaw), err)
	}
	if sw, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-ccl", Model: "aaa/next"}); err == nil || !strings.Contains(err.Error(), "provider-switch-requires-restart") {
		t.Fatalf("SwitchModel(aaa/next) must reject cross-endpoint switch from /_llm/oaic, got sw=%+v err=%v", sw, err)
	}
	if sw, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-ccl", Model: "oaic/next"}); err != nil || sw.Model != "oaic/next" {
		t.Fatalf("SwitchModel(oaic/next) on same endpoint /_llm/oaic must succeed, got sw=%+v err=%v", sw, err)
	}
}

// TestOpenCodeDistinctQualifiedOptionsAaaThirdVsOaicAaaThird covers review #6202506572 Item 2:
// Provider "aaa" offers "third"/"next", provider "oaic" offers literal model "aaa/third" and "next", default binding "oaic/next".
// OpenCode qualifies them as distinct options "aaa/third" vs "oaic/aaa/third". When session/new, session/load, or explicit
// override of "oaic/aaa/third" reports currentValue="aaa/third", runner MUST bind "aaa" so SwitchModel("aaa/next") succeeds.
func TestOpenCodeDistinctQualifiedOptionsAaaThirdVsOaicAaaThird(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	content := proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"aaa":  {API: "openai-completions", BaseURL: "https://aaa.example/v1", Models: []any{map[string]any{"id": "third", "name": "Third A"}, map[string]any{"id": "next", "name": "Next A"}}},
				"oaic": {API: "openai-completions", BaseURL: "https://oaic.example/v1", Models: []any{map[string]any{"id": "aaa/third", "name": "Namespaced O"}, map[string]any{"id": "next", "name": "Next O"}}},
			},
			BackendBindings: map[string]json.RawMessage{
				"opencode": json.RawMessage(`{"provider":"oaic","model":"next"}`),
			},
		},
	}
	if _, _, err := syncer.New(managed).Sync("p-oc2", "d-oc2", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	initFile := filepath.Join(dir, "oc2-init")
	ocShim := `#!/bin/sh
while IFS= read -r line; do
  tmp=${line#*'"id":"'}; rid=${tmp%%'"'*}
  initm=$(cat ` + initFile + ` 2>/dev/null || echo aaa/third)
  case "$line" in
    *'"method":"initialize"'*) printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/new"'*) printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_oc2","configOptions":[{"id":"model","category":"model","currentValue":"%s","options":[{"value":"aaa/third"},{"value":"oaic/aaa/third"}]}]}}\n' "$rid" "$initm" ;;
    *'"method":"session/load"'*) printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_oc2","configOptions":[{"id":"model","category":"model","currentValue":"%s","options":[{"value":"aaa/third"},{"value":"oaic/aaa/third"}]}]}}\n' "$rid" "$initm" ;;
    *'"configId":"model"'*'"value":"oaic/aaa/third"'*|*'"value":"oaic/aaa/third"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"aaa/third","options":[{"value":"aaa/third"},{"value":"oaic/aaa/third"}]}]}}\n' "$rid" ;;
    *'"configId":"model"'*'"value":"aaa/next"'*|*'"value":"aaa/next"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"aaa/next"}]}}\n' "$rid" ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(ocShim), 0o755); err != nil {
		t.Fatalf("write ocShim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) { return "http://127.0.0.1:29991", "tok-oc2" })
	sup.switchTimeout = 300 * time.Millisecond

	for _, tc := range []struct {
		name      string
		initModel string
		start     proto.AgentStartParams
	}{
		{"session-load-aaa-third", "aaa/third", proto.AgentStartParams{RunID: "run-oc2-load", EnvID: "ws-oc2", Backend: proto.BackendOpencode, Workdir: dir, NativeSessionID: "ses_oc2"}},
		{"session-new-aaa-third", "aaa/third", proto.AgentStartParams{RunID: "run-oc2-new", EnvID: "ws-oc2", Backend: proto.BackendOpencode, Workdir: dir}},
		{"override-oaic-aaa-third-acks-aaa-third", "oaic/next", proto.AgentStartParams{RunID: "run-oc2-ovr", EnvID: "ws-oc2", Backend: proto.BackendOpencode, Workdir: dir, Model: "oaic/aaa/third"}},
	} {
		_ = os.WriteFile(initFile, []byte(tc.initModel), 0o600)
		if _, err := sup.Start(tc.start); err != nil {
			t.Fatalf("%s: Start failed: %v", tc.name, err)
		}
		defer func(id string) { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: id, Force: true}) }(tc.start.RunID)
		if sw, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: tc.start.RunID, Model: "aaa/next"}); err != nil || sw.Model != "aaa/next" {
			t.Fatalf("%s: SwitchModel(aaa/next) must succeed after OpenCode confirmed aaa/third, got sw=%+v err=%v", tc.name, sw, err)
		}
	}
}

// TestBareHostClaudeRejectsContainerOnlyEndpointAndClearedEnv covers review #6202642310 Item 1 & bonus boundary:
// (A) Bare-host Claude with container-only Profile ANTHROPIC_BASE_URL (:18080/_llm/oaic) while host gateway listens on :37535
//     must NOT bind "oaic" and must refuse SwitchModel("oaic/next").
// (B) Bare-host Claude pointing at the ACTIVE host gateway (:37535/_llm/oaic) binds "oaic" and allows SwitchModel("oaic/next").
// (C) Explicit Start("oaic/shared") with agent.start.env clearing ANTHROPIC_BASE_URL="" must NOT bind "oaic" and must refuse SwitchModel("oaic/next").
func TestBareHostClaudeRejectsContainerOnlyEndpointAndClearedEnv(t *testing.T) {
	for _, tc := range []struct {
		name       string
		profileURL string
		startModel string
		startEnv   map[string]string
		wantAllow  bool
	}{
		{"container-only-18080-on-bare-host", "http://127.0.0.1:18080/_llm/oaic", "native-unlisted", nil, false},
		{"active-host-gateway-on-bare-host", "http://127.0.0.1:37535/_llm/oaic", "native-unlisted", nil, true},
		{"explicit-start-with-cleared-base-url", "", "oaic/shared", map[string]string{"ANTHROPIC_BASE_URL": ""}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			managed := filepath.Join(dir, "managed")
			envMap := map[string]string{}
			if tc.profileURL != "" {
				envMap["ANTHROPIC_BASE_URL"] = tc.profileURL
			}
			content := proto.ProfileContent{
				Env: envMap,
				ModelConfig: &proto.ModelConfig{
					Providers: map[string]proto.ModelProviderSpec{
						"oaic": {API: "anthropic-messages", BaseURL: "https://oaic.example/v1", Models: []any{map[string]any{"id": "shared"}, map[string]any{"id": "next"}}},
					},
				},
			}
			if _, _, err := syncer.New(managed).Sync("p-bhc", "d-bhc", content); err != nil {
				t.Fatalf("Sync failed: %v", err)
			}
			binDir := filepath.Join(dir, "bin")
			if err := os.MkdirAll(binDir, 0o755); err != nil {
				t.Fatalf("mkdir bin: %v", err)
			}
			envLog := filepath.Join(dir, "endpoint.txt")
			shim := `#!/bin/sh
printf '%s\n' "$ANTHROPIC_BASE_URL" > ` + envLog + `
while IFS= read -r line; do
  case "$line" in
    *'"subtype":"set_model"'*)
      tmp=${line#*'"request_id":"'}; rid=${tmp%%'"'*}
      printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s"}}\n' "$rid" ;;
  esac
done`
			if err := os.WriteFile(filepath.Join(binDir, "claude"), []byte(shim), 0o755); err != nil {
				t.Fatalf("write claude shim: %v", err)
			}
			t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
			t.Setenv("ANTHROPIC_BASE_URL", "")
			sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) { return "http://127.0.0.1:37535", "tok-bhc" })
			sup.switchTimeout = 300 * time.Millisecond

			if _, err := sup.Start(proto.AgentStartParams{
				RunID: "run-bhc", EnvID: "ws-bhc", Backend: proto.BackendClaudeCode, Workdir: dir, Model: tc.startModel, Env: tc.startEnv,
			}); err != nil {
				t.Fatalf("Start failed: %v", err)
			}
			defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-bhc", Force: true}) }()
			sw, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-bhc", Model: "oaic/next"})
			if tc.wantAllow {
				if err != nil || sw.Model != "oaic/next" {
					t.Fatalf("expected SwitchModel(oaic/next) to succeed, got sw=%+v err=%v", sw, err)
				}
			} else {
				if err == nil || !strings.Contains(err.Error(), "provider-switch-requires-restart") {
					t.Fatalf("expected provider-switch-requires-restart, got sw=%+v err=%v", sw, err)
				}
			}
		})
	}
}

// TestBareHostOpenCodeIgnoresGenericEnvWhenACPReportsUnmanagedProvider covers review #6202642310 Item 2:
// Bare-host OpenCode with OPENAI_BASE_URL pointing to active host gateway /_llm/oaic and NO OpenCode default binding:
// - When ACP reports unmanaged "local-native/third", SwitchModel("oaic/next") MUST refuse with provider-switch-requires-restart.
// - When ACP reports "oaic/old", SwitchModel("oaic/next") MUST succeed.
func TestBareHostOpenCodeIgnoresGenericEnvWhenACPReportsUnmanagedProvider(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	content := proto.ProfileContent{
		Env: map[string]string{
			"OPENAI_BASE_URL": "http://127.0.0.1:37536/_llm/oaic",
		},
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"oaic": {API: "openai-completions", BaseURL: "https://oaic.example/v1", Models: []any{map[string]any{"id": "old"}, map[string]any{"id": "next"}}},
			},
		},
	}
	if _, _, err := syncer.New(managed).Sync("p-ocenv", "d-ocenv", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	initFile := filepath.Join(dir, "init-model")
	ocShim := `#!/bin/sh
while IFS= read -r line; do
  tmp=${line#*'"id":"'}; rid=${tmp%%'"'*}
  initm=$(cat ` + initFile + `)
  case "$line" in
    *'"method":"initialize"'*) printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/new"'*) printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_ocenv","configOptions":[{"id":"model","category":"model","currentValue":"%s"}]}}\n' "$rid" "$initm" ;;
    *'"configId":"model"'*'"value":"oaic/next"'*|*'"value":"oaic/next"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/next"}]}}\n' "$rid" ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(ocShim), 0o755); err != nil {
		t.Fatalf("write ocShim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) { return "http://127.0.0.1:37536", "tok-ocenv" })
	sup.switchTimeout = 300 * time.Millisecond

	for _, tc := range []struct {
		runID     string
		initModel string
		wantAllow bool
	}{
		{"run-oc-unmanaged", "local-native/third", false},
		{"run-oc-managed", "oaic/old", true},
	} {
		_ = os.WriteFile(initFile, []byte(tc.initModel), 0o600)
		if _, err := sup.Start(proto.AgentStartParams{RunID: tc.runID, EnvID: "ws-ocenv", Backend: proto.BackendOpencode, Workdir: dir}); err != nil {
			t.Fatalf("%s Start failed: %v", tc.runID, err)
		}
		defer func(id string) { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: id, Force: true}) }(tc.runID)
		sw, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: tc.runID, Model: "oaic/next"})
		if tc.wantAllow {
			if err != nil || sw.Model != "oaic/next" {
				t.Fatalf("%s expected oaic/next to succeed, got sw=%+v err=%v", tc.runID, sw, err)
			}
		} else {
			if err == nil || !strings.Contains(err.Error(), "provider-switch-requires-restart") {
				t.Fatalf("%s expected provider-switch-requires-restart for unmanaged %s despite OPENAI_BASE_URL, got sw=%+v err=%v", tc.runID, tc.initModel, sw, err)
			}
		}
	}
}
