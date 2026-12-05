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
						map[string]any{"id": "org/third", "name": "Org Third", "reasoningEfforts": []any{"low", "medium", "high"}},
						map[string]any{"id": "plain", "name": "Plain"},
					},
				},
			},
			BackendBindings: map[string]json.RawMessage{
				"opencode": json.RawMessage(`{"provider":"oaic","model":"corp-r1","reasoningEffort":"high"}`),
				"agy":      json.RawMessage(`{"provider":"oaic"}`),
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

func TestConcurrentTwoPhaseSwitchesSerializeAndStaleCommitsRefuseRollback(t *testing.T) {
	dir, managed := setupOrderingProfile(t)
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	wireLog := filepath.Join(dir, "wire.log")
	stateFile := filepath.Join(dir, "final_state.txt")
	// Tracks exact wire sequence and backend final (model, effort) across concurrent 2-phase B/high and C/medium calls.
	serShim := `#!/bin/sh
WIRE="` + wireLog + `"
STATE="` + stateFile + `"
cur_m="oaic/corp-r1"; cur_e="low"
printf '%s %s\n' "$cur_m" "$cur_e" > "$STATE"
while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_ser","configOptions":[{"id":"model","category":"model","currentValue":"oaic/corp-r1"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"model"'*)
      val=$(printf '%s' "$line" | sed -n 's/.*"value":"\([^"]*\)".*/\1/p')
      cur_m="$val"; cur_e="low"
      printf 'model=%s\n' "$val" >> "$WIRE"
      printf '%s %s\n' "$cur_m" "$cur_e" > "$STATE"
      sleep 0.05
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"%s"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" "$cur_m" ;;
    *'"configId":"effort"'*)
      val=$(printf '%s' "$line" | sed -n 's/.*"value":"\([^"]*\)".*/\1/p')
      cur_e="$val"
      printf 'effort=%s\n' "$val" >> "$WIRE"
      printf '%s %s\n' "$cur_m" "$cur_e" > "$STATE"
      sleep 0.05
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"%s"},{"id":"effort","category":"thought_level","currentValue":"%s"}]}}\n' "$rid" "$cur_m" "$cur_e" ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(serShim), 0o755); err != nil {
		t.Fatalf("write shim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) {
		return "http://127.0.0.1:29995", "tok-ser"
	})
	sup.switchTimeout = 2 * time.Second

	if _, err := sup.Start(proto.AgentStartParams{RunID: "run-ser", EnvID: "ws-ser", Backend: proto.BackendOpencode, Workdir: dir, ReasoningEffort: "low"}); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-ser", Force: true}) }()

	// Finding 3: Concurrent B/high and C/medium MUST serialize cleanly — NEVER interleave model=B -> model=C -> effort=medium -> effort=high!
	var sw1, sw2 proto.AgentSwitchModelResult
	var err1, err2 error
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); sw1, err1 = sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-ser", Model: "oaic/second", ReasoningEffort: "high"}) }()
	time.Sleep(15 * time.Millisecond)
	go func() { defer wg.Done(); sw2, err2 = sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-ser", Model: "oaic/third", ReasoningEffort: "medium"}) }()
	wg.Wait()
	if err1 != nil || err2 != nil {
		t.Fatalf("serialized concurrent switches must both succeed cleanly, got err1=%v err2=%v", err1, err2)
	}
	rawWire, _ := os.ReadFile(wireLog)
	lines := strings.Fields(string(rawWire))
	if len(lines) != 4 || !(lines[0] == "model=oaic/second" && lines[1] == "effort=high" && lines[2] == "model=oaic/third" && lines[3] == "effort=medium") &&
		!(lines[0] == "model=oaic/third" && lines[1] == "effort=medium" && lines[2] == "model=oaic/second" && lines[3] == "effort=high") {
		t.Fatalf("2-phase switches interleaved on the wire: %v", lines)
	}
	rawFinal, _ := os.ReadFile(stateFile)
	finalParts := strings.Fields(string(rawFinal))
	cur := findRun(sup, "ws-ser", "run-ser")
	if len(finalParts) != 2 || cur.Model != finalParts[0] || cur.ReasoningEffort != finalParts[1] {
		t.Fatalf("daemon state must match actual backend state: backend=%v daemon=(%s,%s) sw1=%+v sw2=%+v", finalParts, cur.Model, cur.ReasoningEffort, sw1, sw2)
	}
	att, unsub, _ := sup.Attach("run-ser", 0, nil)
	if unsub != nil {
		unsub()
	}
	var lastM, lastE string
	for _, ev := range att.Events {
		if ev.Kind == "model_switched" {
			lastM, _ = ev.Data["model"].(string)
			lastE, _ = ev.Data["reasoning_effort"].(string)
		}
	}
	if lastM != finalParts[0] || lastE != finalParts[1] {
		t.Fatalf("ring tail must equal backend & daemon state: backend=%v ring=(%s,%s)", finalParts, lastM, lastE)
	}

	// Finding 4/5 white-box: stale non-late commitModelSwitch with older modelGen MUST be rejected as superseded and NEVER roll back ring/state.
	sup.mu.RLock()
	runObj := sup.runs["run-ser"]
	sup.mu.RUnlock()
	if _, err := commitModelSwitch(runObj, "run-ser", "sw-stale", proto.BackendOpencode, cur.Model, "oaic/corp-r1", "oaic", "low", "", true, false, 1, 1); err == nil || !strings.Contains(err.Error(), "model-switch-superseded") {
		t.Fatalf("stale non-late commitModelSwitch must fail with model-switch-superseded, got err=%v", err)
	}
	if after := findRun(sup, "ws-ser", "run-ser"); after.Model != cur.Model || after.ReasoningEffort != cur.ReasoningEffort {
		t.Fatalf("stale non-late commit rolled back state: before=(%s,%s) after=(%s,%s)", cur.Model, cur.ReasoningEffort, after.Model, after.ReasoningEffort)
	}
}

func TestPhase1CommittedBeforeEffortTimeoutAndMismatchAdoptsActualModel(t *testing.T) {
	dir, managed := setupOrderingProfile(t)
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	// - model=oaic/second ACKs immediately with effort=low; effort=high ACKs after 150ms (past 60ms timeout)
	// - model=oaic/corp-r1 returns OK but configOptions reports actual model=oaic/third (Finding 6 mismatch!)
	shim := `#!/bin/sh
while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_p1","configOptions":[{"id":"model","category":"model","currentValue":"oaic/corp-r1"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"model"'*'"value":"oaic/second"'*|*'"value":"oaic/second"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/second"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"effort"'*'"value":"high"'*|*'"value":"high"'*'"configId":"effort"'*)
      (sleep 0.14; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/second"},{"id":"effort","category":"thought_level","currentValue":"high"}]}}\n' "$rid") & ;;
    *'"configId":"model"'*'"value":"oaic/corp-r1"'*|*'"value":"oaic/corp-r1"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/third"},{"id":"effort","category":"thought_level","currentValue":"medium"}]}}\n' "$rid" ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(shim), 0o755); err != nil {
		t.Fatalf("write shim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) {
		return "http://127.0.0.1:29997", "tok-p1"
	})
	sup.switchTimeout = 60 * time.Millisecond

	if _, err := sup.Start(proto.AgentStartParams{RunID: "run-p1", EnvID: "ws-p1", Backend: proto.BackendOpencode, Workdir: dir, ReasoningEffort: "low"}); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-p1", Force: true}) }()

	// Finding 3b: B model succeeds -> committed immediately BEFORE effort=high times out -> late high ACK lands cleanly on B (NEVER A/high then B/low!).
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-p1", Model: "oaic/second", ReasoningEffort: "high"}); err == nil || !strings.Contains(err.Error(), "model-switch-result-unknown") {
		t.Fatalf("expected effort timeout unknown, got: %v", err)
	}
	time.Sleep(220 * time.Millisecond)
	cur := findRun(sup, "ws-p1", "run-p1")
	if cur.Model != "oaic/second" || cur.ReasoningEffort != "high" {
		t.Fatalf("late effort ACK must reconcile cleanly onto committed oaic/second + high, got: %+v", cur)
	}
	att, unsub, _ := sup.Attach("run-p1", 0, nil)
	if unsub != nil {
		unsub()
	}
	var switched []string
	for _, ev := range att.Events {
		if ev.Kind == "model_switched" {
			switched = append(switched, ev.Data["model"].(string)+":"+ev.Data["reasoning_effort"].(string))
		}
	}
	if len(switched) != 2 || switched[0] != "oaic/second:low" || switched[1] != "oaic/second:high" {
		t.Fatalf("expected monotonic ring order [oaic/second:low oaic/second:high], got: %v", switched)
	}

	// Finding 6: backend returns OK for requested oaic/corp-r1 but configOptions confirms oaic/third -> RPC rejects mismatch AND daemon adopts oaic/third!
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-p1", Model: "oaic/corp-r1"}); err == nil || !strings.Contains(err.Error(), "model-switch-rejected") || !strings.Contains(err.Error(), "oaic/third") {
		t.Fatalf("mismatched confirmed model must reject requested switch while naming actual model, got: %v", err)
	}
	afterMis := findRun(sup, "ws-p1", "run-p1")
	if afterMis.Model != "oaic/third" || afterMis.ReasoningEffort != "medium" {
		t.Fatalf("daemon must adopt backend's confirmed actual model/effort (oaic/third, medium), got: %+v", afterMis)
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
  tmp=${line#*'"id":"'}; rid=${tmp%%'"'*}
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_ret","configOptions":[{"id":"model","category":"model","currentValue":"oaic/corp-r1"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"effort"'*'"value":"high"'*|*'"value":"high"'*'"configId":"effort"'*)
      printf 'oaic/corp-r1 high\n' > "$STATE_FILE"
      (sleep 0.30; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/corp-r1"},{"id":"effort","category":"thought_level","currentValue":"high"}]}}\n' "$rid") & ;;
    *'"configId":"effort"'*'"value":"low"'*|*'"value":"low"'*'"configId":"effort"'*)
      printf 'oaic/corp-r1 low\n' > "$STATE_FILE"
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/corp-r1"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"model"'*'"value":"oaic/second"'*|*'"value":"oaic/second"'*'"configId":"model"'*)
      printf 'oaic/second low\n' > "$STATE_FILE"
      (sleep 0.30; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/second"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid") & ;;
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
	sup.switchTimeout = 600 * time.Millisecond
	if swLow, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-ret", Model: "oaic/corp-r1", ReasoningEffort: "low"}); err != nil || swLow.ReasoningEffort != "low" {
		t.Fatalf("retry back to low must send & confirm, got sw=%+v err=%v", swLow, err)
	}
	time.Sleep(350 * time.Millisecond) // allow delayed high ACK to arrive & be discarded
	rawState, _ := os.ReadFile(stateFile)
	if strings.TrimSpace(string(rawState)) != "oaic/corp-r1 low" || findRun(sup, "ws-ret", "run-ret").ReasoningEffort != "low" {
		t.Fatalf("backend & daemon must BOTH be at low after timeout retry; backend=%q daemon=%q", strings.TrimSpace(string(rawState)), findRun(sup, "ws-ret", "run-ret").ReasoningEffort)
	}

	// 2. Model timeout -> retry back to old cached "oaic/corp-r1": MUST send control frame so backend switches from second back to corp-r1!
	sup.switchTimeout = 80 * time.Millisecond
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-ret", Model: "oaic/second"}); err == nil || !strings.Contains(err.Error(), "model-switch-result-unknown") {
		t.Fatalf("expected timeout on model second, got: %v", err)
	}
	sup.switchTimeout = 600 * time.Millisecond
	if swBack, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-ret", Model: "oaic/corp-r1", ReasoningEffort: "low"}); err != nil || swBack.Model != "oaic/corp-r1" {
		t.Fatalf("retry back to cached model oaic/corp-r1 must send & confirm, got sw=%+v err=%v", swBack, err)
	}
	time.Sleep(350 * time.Millisecond)
	rawState, _ = os.ReadFile(stateFile)
	if strings.TrimSpace(string(rawState)) != "oaic/corp-r1 low" || findRun(sup, "ws-ret", "run-ret").Model != "oaic/corp-r1" {
		t.Fatalf("backend & daemon must BOTH be at oaic/corp-r1 after timeout retry; backend=%q daemon=%q", strings.TrimSpace(string(rawState)), findRun(sup, "ws-ret", "run-ret").Model)
	}
}
