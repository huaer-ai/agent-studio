package runner

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
	"github.com/deepseek-ai/agent-studio-daemon/internal/testutil"
)

func TestSupersededLateAckCannotOverwriteNewerConfirmedModelOrEffort(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	content := proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1/32", Action: "direct"}},
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"mycorp": {
					API:     "openai-completions",
					BaseURL: "https://mycorp.example/v1",
					Models: []any{
						map[string]any{"id": "a", "name": "A", "reasoningEfforts": []any{"low", "medium", "high"}},
						map[string]any{"id": "b", "name": "B", "reasoningEfforts": []any{"low", "medium", "high"}},
						map[string]any{"id": "c", "name": "C", "reasoningEfforts": []any{"low", "medium", "high"}},
					},
				},
			},
			BackendBindings: map[string]json.RawMessage{
				"opencode": json.RawMessage(`{"provider":"mycorp","model":"a"}`),
			},
		},
	}
	if _, _, err := syncer.New(managed).Sync("p-sup", "d-sup", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	// Model B and effort medium reply AFTER delay; model C and effort high reply IMMEDIATELY.
	raceShim := `#!/bin/sh
while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/new"'*) printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_ord","configOptions":[{"id":"model","category":"model","currentValue":"mycorp/a"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"model"'*'"value":"mycorp/b"'*|*'"value":"mycorp/b"'*'"configId":"model"'*)
      (sleep 0.30; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"mycorp/b"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid") &
      ;;
    *'"configId":"model"'*'"value":"mycorp/c"'*|*'"value":"mycorp/c"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"mycorp/c"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid"
      ;;
    *'"configId":"effort"'*'"value":"medium"'*|*'"value":"medium"'*'"configId":"effort"'*)
      (sleep 0.30; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"mycorp/c"},{"id":"effort","category":"thought_level","currentValue":"medium"}]}}\n' "$rid") &
      ;;
    *'"configId":"effort"'*'"value":"high"'*|*'"value":"high"'*'"configId":"effort"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"mycorp/c"},{"id":"effort","category":"thought_level","currentValue":"high"}]}}\n' "$rid"
      ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(raceShim), 0o755); err != nil {
		t.Fatalf("write race shim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) {
		return "http://127.0.0.1:29993", "tok-ord"
	})
	sup.switchTimeout = 100 * time.Millisecond

	if _, err := sup.Start(proto.AgentStartParams{RunID: "run-ord", EnvID: "ws-ord", Backend: proto.BackendOpencode, Workdir: dir}); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-ord", Force: true}) }()

	// 1. Model ordering: B times out -> C commits -> B's late ACK arrives and MUST NOT overwrite C!
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-ord", Model: "mycorp/b"}); err == nil || !strings.Contains(err.Error(), "model-switch-result-unknown") {
		t.Fatalf("expected unknown for delayed B, got: %v", err)
	}
	if swC, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-ord", Model: "mycorp/c"}); err != nil || swC.Model != "mycorp/c" {
		t.Fatalf("expected C to commit cleanly, got sw=%+v err=%v", swC, err)
	}
	time.Sleep(350 * time.Millisecond)
	if got := findRun(sup, "ws-ord", "run-ord").Model; got != "mycorp/c" {
		t.Fatalf("stale late ACK for B overwrote confirmed C: got %q", got)
	}
	att, unsub, _ := sup.Attach("run-ord", 0, nil)
	if unsub != nil {
		unsub()
	}
	var sawSupersededModel bool
	for _, ev := range att.Events {
		if ev.Kind == "model_switched" && ev.Data["model"] == "mycorp/b" {
			t.Fatalf("superseded late ACK for B must NOT emit model_switched: %+v", ev)
		}
		if ev.Kind == "model_switch_superseded" && ev.Data["requested_model"] == "mycorp/b" {
			sawSupersededModel = true
		}
	}
	if !sawSupersededModel {
		t.Fatalf("expected model_switch_superseded event for stale B")
	}

	// 2. Effort ordering: medium times out -> high commits -> medium's late ACK arrives and MUST NOT overwrite high!
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-ord", Model: "mycorp/c", ReasoningEffort: "medium"}); err == nil || !strings.Contains(err.Error(), "model-switch-result-unknown") {
		t.Fatalf("expected unknown for delayed medium effort, got: %v", err)
	}
	if swH, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-ord", Model: "mycorp/c", ReasoningEffort: "high"}); err != nil || swH.ReasoningEffort != "high" {
		t.Fatalf("expected high effort to commit cleanly, got sw=%+v err=%v", swH, err)
	}
	time.Sleep(350 * time.Millisecond)
	if got := findRun(sup, "ws-ord", "run-ord").ReasoningEffort; got != "high" {
		t.Fatalf("stale late ACK for medium overwrote confirmed high: got %q", got)
	}
	att2, unsub2, _ := sup.Attach("run-ord", 0, nil)
	if unsub2 != nil {
		unsub2()
	}
	var sawSupersededEffort bool
	for _, ev := range att2.Events {
		if ev.Kind == "model_switched" && ev.Data["reasoning_effort"] == "medium" {
			t.Fatalf("superseded late ACK for medium must NOT emit model_switched: %+v", ev)
		}
		if ev.Kind == "model_switch_superseded" && ev.Data["requested_effort"] == "medium" {
			sawSupersededEffort = true
		}
	}
	if !sawSupersededEffort {
		t.Fatalf("expected model_switch_superseded event for stale medium effort")
	}
}

func TestACPMandatoryHandshakeAndExplicitResumeFailClosed(t *testing.T) {
	dir := t.TempDir()
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	// Child stays alive after rejecting initialize (-32602) or session/load (-32602).
	failShim := `#!/bin/sh
while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      if [ "$FAIL_MODE" = "init" ]; then
        printf '{"jsonrpc":"2.0","id":"%s","error":{"code":-32602,"message":"bad init"}}\n' "$rid"
      else
        printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid"
      fi
      ;;
    *'"method":"session/load"'*)
      printf '{"jsonrpc":"2.0","id":"%s","error":{"code":-32602,"message":"session not found"}}\n' "$rid"
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"new-should-not-happen"}}\n' "$rid"
      ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(failShim), 0o755); err != nil {
		t.Fatalf("write fail shim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	sup := NewSupervisor()

	// 1. Mandatory initialize failure MUST return error, clean up live child, and leave zero run in Supervisor.
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-bad-init", EnvID: "ws-acp-fail", Backend: proto.BackendOpencode, Workdir: dir,
		Env: map[string]string{"FAIL_MODE": "init"},
	}); err == nil || !strings.Contains(err.Error(), "acp-initialize-failed") {
		t.Fatalf("expected acp-initialize-failed error, got: %v", err)
	}
	if len(sup.List("ws-acp-fail").Runs) != 0 {
		t.Fatalf("failed ACP start must clean up run from Supervisor, got: %+v", sup.List("ws-acp-fail").Runs)
	}

	// 2. Explicit resume failure (session/load rejected) MUST fail closed instead of silently calling session/new or returning stale ID.
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-bad-resume", EnvID: "ws-acp-fail", Backend: proto.BackendOpencode, Workdir: dir,
		NativeSessionID: "stale-ses-id",
		Env:             map[string]string{"FAIL_MODE": "resume"},
	}); err == nil || !strings.Contains(err.Error(), "acp-session-resume-failed") {
		t.Fatalf("expected acp-session-resume-failed error, got: %v", err)
	}
	if len(sup.List("ws-acp-fail").Runs) != 0 {
		t.Fatalf("failed explicit resume must clean up run from Supervisor, got: %+v", sup.List("ws-acp-fail").Runs)
	}
}

func TestRealOpenCodeMappedVariantSendsReasoningParamOnHTTPRequest(t *testing.T) {
	if os.Getenv("AGENT_STUDIO_TEST_REAL_OPENCODE") != "1" {
		return
	}
	home, herr := os.UserHomeDir()
	if herr != nil {
		return
	}
	realDir := filepath.Join(home, ".opencode", "bin")
	if fi, serr := os.Stat(filepath.Join(realDir, "opencode")); serr != nil || fi.IsDir() {
		return
	}

	var mu sync.Mutex
	var capturedBody string
	gotReq := make(chan struct{}, 1)
	mockLLM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		mu.Lock()
		if capturedBody == "" {
			capturedBody = string(raw)
			select {
			case gotReq <- struct{}{}:
			default:
			}
		}
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"message":"mock-captured"}}`))
	}))
	defer mockLLM.Close()

	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	content := proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1/32", Action: "direct"}},
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"oaic": {
					API:       "openai-completions",
					BaseURL:   mockLLM.URL + "/v1",
					APIKeyRef: "AGENT_STUDIO_OAIC",
					Models: []any{
						map[string]any{"id": "corp-r1", "name": "Corp R1", "reasoningEfforts": []any{"low", "high"}},
					},
				},
			},
			BackendBindings: map[string]json.RawMessage{
				"opencode": json.RawMessage(`{"provider":"oaic","model":"corp-r1","reasoningEffort":"high"}`),
			},
		},
	}
	if _, _, err := syncer.New(managed).Sync("p-wire", "d-wire", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	gw := egress.NewGateway(filepath.Join(testutil.SocketDir(t), "egress.sock"))
	if err := gw.Start(); err != nil {
		t.Fatalf("gw.Start failed: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()
	gw.UpdatePolicy(egress.BuildPolicy(content, map[string]string{"AGENT_STUDIO_OAIC": "real-key-wire"}))

	t.Setenv("PATH", realDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	clean := t.TempDir()
	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(gw.HostLoopback)
	sup.acpInitTimeout = 10 * time.Second
	started, err := sup.Start(proto.AgentStartParams{
		RunID: "run-wire-eff", EnvID: "ws-wire", Backend: proto.BackendOpencode, Workdir: clean,
		Env: map[string]string{
			"XDG_CONFIG_HOME": filepath.Join(clean, "cfg"),
			"XDG_DATA_HOME":   filepath.Join(clean, "data"),
			"XDG_CACHE_HOME":  filepath.Join(clean, "cache"),
			"XDG_STATE_HOME":  filepath.Join(clean, "state"),
		},
	})
	if err != nil {
		t.Fatalf("Start real opencode failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-wire-eff", Force: true}) }()
	if started.ReasoningEffort != "high" || started.NativeSessionID == "" {
		t.Fatalf("expected confirmed high effort + sessionId, got %+v", started)
	}

	promptFrame, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      "p-1",
		"method":  "session/prompt",
		"params": map[string]any{
			"sessionId": started.NativeSessionID,
			"prompt":    []map[string]any{{"type": "text", "text": "hello"}},
		},
	})
	if _, err := sup.SendInput(proto.AgentInputParams{RunID: "run-wire-eff", Text: string(promptFrame) + "\n"}); err != nil {
		t.Fatalf("SendInput session/prompt failed: %v", err)
	}
	select {
	case <-gotReq:
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for real OpenCode HTTP request to mock provider")
	}
	mu.Lock()
	body := capturedBody
	mu.Unlock()
	var parsed map[string]any
	if err := json.Unmarshal([]byte(body), &parsed); err != nil {
		t.Fatalf("invalid captured HTTP body: %v (%s)", err, body)
	}
	if parsed["reasoning_effort"] != "high" {
		t.Fatalf("expected real OpenCode HTTP body to include reasoning_effort=high, got: %s", body)
	}
}
