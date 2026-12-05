package runner

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

func setupOrderingProfile(t *testing.T) (string, string) {
	t.Helper()
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	content := proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"oaic": {
					API:     "openai-completions",
					BaseURL: "https://oaic.example/v1",
					Models: []any{
						map[string]any{"id": "corp-r1", "name": "R1", "reasoningEfforts": []any{"low", "medium", "high"}},
						map[string]any{"id": "second", "name": "Second", "reasoningEfforts": []any{"low", "medium", "high"}},
						map[string]any{"id": "third", "name": "Third", "reasoningEfforts": []any{"low", "medium", "high"}},
						map[string]any{"id": "plain", "name": "Plain"},
					},
				},
			},
			BackendBindings: map[string]json.RawMessage{
				"opencode": json.RawMessage(`{"provider":"oaic","model":"corp-r1","reasoningEffort":"high"}`),
			},
		},
	}
	if _, _, err := syncer.New(managed).Sync("p-ord2", "d-ord2", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	return dir, managed
}

func TestACPResumeRestoresLoadedModelAndNormalizesDefaultEffort(t *testing.T) {
	dir, managed := setupOrderingProfile(t)
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	// Simulates OpenCode 2.3.2:
	// - session/load restores model=oaic/second, effort=low (despite profile default oaic/corp-r1, high)
	// - switching to oaic/plain returns effort currentValue="default" (must normalize to "")
	// - switching to oaic/third fails when FAIL_OVERRIDE=1
	resumeShim := `#!/bin/sh
cur_model="oaic/second"
cur_effort="low"
while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/load"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_resumed","configOptions":[{"id":"model","category":"model","currentValue":"%s"},{"id":"effort","category":"thought_level","currentValue":"%s"}]}}\n' "$rid" "$cur_model" "$cur_effort" ;;
    *'"configId":"model"'*'"value":"oaic/plain"'*|*'"value":"oaic/plain"'*'"configId":"model"'*)
      cur_model="oaic/plain"; cur_effort="default"
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/plain"},{"id":"effort","category":"thought_level","currentValue":"default"}]}}\n' "$rid" ;;
    *'"configId":"model"'*'"value":"oaic/third"'*|*'"value":"oaic/third"'*'"configId":"model"'*)
      if [ "$FAIL_OVERRIDE" = "1" ]; then
        printf '{"jsonrpc":"2.0","id":"%s","error":{"code":-32602,"message":"invalid model"}}\n' "$rid"
      else
        cur_model="oaic/third"; cur_effort="default"
        printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/third"},{"id":"effort","category":"thought_level","currentValue":"default"}]}}\n' "$rid"
      fi ;;
    *'"configId":"effort"'*'"value":"high"'*|*'"value":"high"'*'"configId":"effort"'*)
      cur_effort="high"
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"%s"},{"id":"effort","category":"thought_level","currentValue":"high"}]}}\n' "$rid" "$cur_model" ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(resumeShim), 0o755); err != nil {
		t.Fatalf("write shim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) {
		return "http://127.0.0.1:29994", "tok-res"
	})

	// 1. Resume without explicit Model/ReasoningEffort -> MUST report loaded session's oaic/second + low (NOT startup default oaic/corp-r1 + high).
	res1, err := sup.Start(proto.AgentStartParams{
		RunID: "run-res-1", EnvID: "ws-res", Backend: proto.BackendOpencode, Workdir: dir, NativeSessionID: "ses_resumed",
	})
	if err != nil {
		t.Fatalf("resume Start failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-res-1", Force: true}) }()
	if res1.Model != "oaic/second" || res1.ReasoningEffort != "low" {
		t.Fatalf("resumed session must report actual loaded model/effort (oaic/second, low), got: %+v", res1)
	}
	if ok, ev := hasEventKind(sup, "run-res-1", "started"); !ok || ev.Data["model"] != "oaic/second" || ev.Data["reasoning_effort"] != "low" {
		t.Fatalf("started event must match loaded model/effort, got ok=%v ev=%+v", ok, ev)
	}

	// 2. OpenCode 2.3.2 switch to plain model returns effort currentValue="default" -> must normalize to "".
	swPlain, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-res-1", Model: "oaic/plain"})
	if err != nil || swPlain.Model != "oaic/plain" || swPlain.ReasoningEffort != "" {
		t.Fatalf("OpenCode 2.3.2 default effort must normalize to empty string, got sw=%+v err=%v", swPlain, err)
	}

	// 3. Resume WITH explicit Model + ReasoningEffort override -> applies & confirms BEFORE emitting started.
	res2, err := sup.Start(proto.AgentStartParams{
		RunID: "run-res-2", EnvID: "ws-res", Backend: proto.BackendOpencode, Workdir: dir,
		NativeSessionID: "ses_resumed", Model: "oaic/third", ReasoningEffort: "high",
	})
	if err != nil {
		t.Fatalf("resume override Start failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-res-2", Force: true}) }()
	if res2.Model != "oaic/third" || res2.ReasoningEffort != "high" {
		t.Fatalf("explicit resume override must report confirmed oaic/third + high, got: %+v", res2)
	}

	// 4. Resume WITH explicit Model override that backend rejects -> Start MUST fail & clean up child.
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-res-fail", EnvID: "ws-res", Backend: proto.BackendOpencode, Workdir: dir,
		NativeSessionID: "ses_resumed", Model: "oaic/third", Env: map[string]string{"FAIL_OVERRIDE": "1"},
	}); err == nil || !strings.Contains(err.Error(), "acp-model-override-failed") {
		t.Fatalf("expected acp-model-override-failed when explicit resume model override is rejected, got: %v", err)
	}
}

func TestNonTimeoutOutOfOrderAckCannotRollBackNewerModelOrEffort(t *testing.T) {
	dir, managed := setupOrderingProfile(t)
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	// Backend answers C immediately and B after 120ms (both WELL within 2s timeout!).
	// Same for effort: high answers immediately, medium answers after 120ms.
	oooShim := `#!/bin/sh
while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_ooo","configOptions":[{"id":"model","category":"model","currentValue":"oaic/corp-r1"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"model"'*'"value":"oaic/second"'*|*'"value":"oaic/second"'*'"configId":"model"'*)
      (sleep 0.15; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/second"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid") & ;;
    *'"configId":"model"'*'"value":"oaic/third"'*|*'"value":"oaic/third"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/third"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"effort"'*'"value":"medium"'*|*'"value":"medium"'*'"configId":"effort"'*)
      (sleep 0.15; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/third"},{"id":"effort","category":"thought_level","currentValue":"medium"}]}}\n' "$rid") & ;;
    *'"configId":"effort"'*'"value":"high"'*|*'"value":"high"'*'"configId":"effort"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/third"},{"id":"effort","category":"thought_level","currentValue":"high"}]}}\n' "$rid" ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(oooShim), 0o755); err != nil {
		t.Fatalf("write shim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) {
		return "http://127.0.0.1:29995", "tok-ooo"
	})
	sup.switchTimeout = 2 * time.Second

	if _, err := sup.Start(proto.AgentStartParams{RunID: "run-ooo", EnvID: "ws-ooo", Backend: proto.BackendOpencode, Workdir: dir, ReasoningEffort: "low"}); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-ooo", Force: true}) }()

	// 1. Model out-of-order ACKs (both non-timeout): send B, then C; C commits first, B returns later and MUST NOT roll back C.
	var errB, errC error
	var swC proto.AgentSwitchModelResult
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); _, errB = sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-ooo", Model: "oaic/second"}) }()
	time.Sleep(30 * time.Millisecond)
	go func() { defer wg.Done(); swC, errC = sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-ooo", Model: "oaic/third"}) }()
	wg.Wait()

	if errC != nil || swC.Model != "oaic/third" {
		t.Fatalf("newer switch C must succeed, got sw=%+v err=%v", swC, errC)
	}
	if errB == nil || !strings.Contains(errB.Error(), "model-switch-superseded") {
		t.Fatalf("stale non-timeout ACK B must report model-switch-superseded, got err=%v", errB)
	}
	if got := findRun(sup, "ws-ooo", "run-ooo").Model; got != "oaic/third" {
		t.Fatalf("stale non-timeout ACK B rolled back confirmed model C: got %q", got)
	}

	// 2. Effort out-of-order ACKs (both non-timeout): send medium, then high; high commits first, medium returns later and MUST NOT roll back high.
	var errMed, errHigh error
	var swHigh proto.AgentSwitchModelResult
	wg.Add(2)
	go func() { defer wg.Done(); _, errMed = sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-ooo", Model: "oaic/third", ReasoningEffort: "medium"}) }()
	time.Sleep(30 * time.Millisecond)
	go func() { defer wg.Done(); swHigh, errHigh = sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-ooo", Model: "oaic/third", ReasoningEffort: "high"}) }()
	wg.Wait()

	if errHigh != nil || swHigh.ReasoningEffort != "high" {
		t.Fatalf("newer effort high must succeed, got sw=%+v err=%v", swHigh, errHigh)
	}
	if errMed == nil || !strings.Contains(errMed.Error(), "model-switch-superseded") {
		t.Fatalf("stale non-timeout effort ACK medium must report model-switch-superseded, got err=%v", errMed)
	}
	if got := findRun(sup, "ws-ooo", "run-ooo").ReasoningEffort; got != "high" {
		t.Fatalf("stale non-timeout effort ACK medium rolled back high: got %q", got)
	}
	att, unsub, _ := sup.Attach("run-ooo", 0, nil)
	if unsub != nil {
		unsub()
	}
	var lastSwitchedModel, lastSwitchedEffort string
	for _, ev := range att.Events {
		if ev.Kind == "model_switched" {
			lastSwitchedModel, _ = ev.Data["model"].(string)
			lastSwitchedEffort, _ = ev.Data["reasoning_effort"].(string)
		}
	}
	if lastSwitchedModel != "oaic/third" || lastSwitchedEffort != "high" {
		t.Fatalf("last model_switched event must be oaic/third + high (never rolled back), got model=%q effort=%q", lastSwitchedModel, lastSwitchedEffort)
	}
}

func TestSequentialRetryAfterTimeoutAlwaysSendsControlFrameEvenForCachedValue(t *testing.T) {
	dir, managed := setupOrderingProfile(t)
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	stateFile := filepath.Join(dir, "backend_state.txt")
	// Backend applies every request to stateFile immediately, but delays ACK for high effort and model second past timeout!
	retryShim := `#!/bin/sh
STATE_FILE="` + stateFile + `"
printf 'oaic/corp-r1 low\n' > "$STATE_FILE"
while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_ret","configOptions":[{"id":"model","category":"model","currentValue":"oaic/corp-r1"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"effort"'*'"value":"high"'*|*'"value":"high"'*'"configId":"effort"'*)
      printf 'oaic/corp-r1 high\n' > "$STATE_FILE"
      (sleep 0.25; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/corp-r1"},{"id":"effort","category":"thought_level","currentValue":"high"}]}}\n' "$rid") & ;;
    *'"configId":"effort"'*'"value":"low"'*|*'"value":"low"'*'"configId":"effort"'*)
      printf 'oaic/corp-r1 low\n' > "$STATE_FILE"
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/corp-r1"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"model"'*'"value":"oaic/second"'*|*'"value":"oaic/second"'*'"configId":"model"'*)
      printf 'oaic/second low\n' > "$STATE_FILE"
      (sleep 0.25; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/second"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid") & ;;
    *'"configId":"model"'*'"value":"oaic/corp-r1"'*|*'"value":"oaic/corp-r1"'*'"configId":"model"'*)
      printf 'oaic/corp-r1 low\n' > "$STATE_FILE"
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/corp-r1"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(retryShim), 0o755); err != nil {
		t.Fatalf("write shim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) {
		return "http://127.0.0.1:29996", "tok-ret"
	})
	sup.switchTimeout = 80 * time.Millisecond

	if _, err := sup.Start(proto.AgentStartParams{RunID: "run-ret", EnvID: "ws-ret", Backend: proto.BackendOpencode, Workdir: dir, ReasoningEffort: "low"}); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-ret", Force: true}) }()

	// 1. Effort timeout -> retry back to old cached "low": MUST send control frame so backend switches from high back to low!
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-ret", Model: "oaic/corp-r1", ReasoningEffort: "high"}); err == nil || !strings.Contains(err.Error(), "model-switch-result-unknown") {
		t.Fatalf("expected timeout on high effort, got: %v", err)
	}
	if swLow, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-ret", Model: "oaic/corp-r1", ReasoningEffort: "low"}); err != nil || swLow.ReasoningEffort != "low" {
		t.Fatalf("retry back to low must send & confirm, got sw=%+v err=%v", swLow, err)
	}
	time.Sleep(300 * time.Millisecond) // allow delayed high ACK to arrive & be discarded
	rawState, _ := os.ReadFile(stateFile)
	if strings.TrimSpace(string(rawState)) != "oaic/corp-r1 low" || findRun(sup, "ws-ret", "run-ret").ReasoningEffort != "low" {
		t.Fatalf("backend & daemon must BOTH be at low after timeout retry; backend=%q daemon=%q", strings.TrimSpace(string(rawState)), findRun(sup, "ws-ret", "run-ret").ReasoningEffort)
	}

	// 2. Model timeout -> retry back to old cached "oaic/corp-r1": MUST send control frame so backend switches from second back to corp-r1!
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-ret", Model: "oaic/second"}); err == nil || !strings.Contains(err.Error(), "model-switch-result-unknown") {
		t.Fatalf("expected timeout on model second, got: %v", err)
	}
	if swBack, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-ret", Model: "oaic/corp-r1", ReasoningEffort: "low"}); err != nil || swBack.Model != "oaic/corp-r1" {
		t.Fatalf("retry back to cached model oaic/corp-r1 must send & confirm, got sw=%+v err=%v", swBack, err)
	}
	time.Sleep(300 * time.Millisecond)
	rawState, _ = os.ReadFile(stateFile)
	if strings.TrimSpace(string(rawState)) != "oaic/corp-r1 low" || findRun(sup, "ws-ret", "run-ret").Model != "oaic/corp-r1" {
		t.Fatalf("backend & daemon must BOTH be at oaic/corp-r1 after timeout retry; backend=%q daemon=%q", strings.TrimSpace(string(rawState)), findRun(sup, "ws-ret", "run-ret").Model)
	}
}
