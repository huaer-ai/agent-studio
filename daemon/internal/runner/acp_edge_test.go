package runner

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestPhase2ProcessExitFailsClosedAndPhase2ModelMismatchAdoptsConfirmedModel(t *testing.T) {
	dir, managed := setupOrderingProfile(t)
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	// MODE=exit4: Phase 1 confirms oaic/second + low, Phase 2 effort=high exits 4 with no ACK.
	// MODE=mismatch: Phase 1 confirms oaic/second + low, Phase 2 effort=high returns OK with model=oaic/third!
	// MODE=late_mismatch: Phase 1 confirms oaic/second + low, Phase 2 effort=high replies late with model=oaic/third!
	shim := `#!/bin/sh
while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_edge","configOptions":[{"id":"model","category":"model","currentValue":"oaic/corp-r1"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"model"'*'"value":"oaic/second"'*|*'"value":"oaic/second"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/second"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"effort"'*'"value":"high"'*|*'"value":"high"'*'"configId":"effort"'*)
      if [ "$MODE" = "exit4" ]; then
        exit 4
      elif [ "$MODE" = "late_mismatch" ]; then
        (sleep 0.14; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/third"},{"id":"effort","category":"thought_level","currentValue":"high"}]}}\n' "$rid") &
      else
        printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/third"},{"id":"effort","category":"thought_level","currentValue":"high"}]}}\n' "$rid"
      fi ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(shim), 0o755); err != nil {
		t.Fatalf("write shim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) {
		return "http://127.0.0.1:29998", "tok-edge"
	})
	sup.switchTimeout = 60 * time.Millisecond

	// 1. Finding 1: backend exits 4 during Phase 2 -> SwitchModel MUST return run-already-exited (never err=nil), preserving Phase 1 B/low.
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-exit4", EnvID: "ws-edge", Backend: proto.BackendOpencode, Workdir: dir,
		ReasoningEffort: "low", Env: map[string]string{"MODE": "exit4"},
	}); err != nil {
		t.Fatalf("Start exit4 failed: %v", err)
	}
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-exit4", Model: "oaic/second", ReasoningEffort: "high"}); err == nil || !strings.Contains(err.Error(), "run-already-exited") {
		t.Fatalf("Phase 2 child exit 4 must return run-already-exited error (never nil), got: %v", err)
	}
	time.Sleep(40 * time.Millisecond)
	exited := findRun(sup, "ws-edge", "run-exit4")
	if !exited.State.IsTerminal() || exited.ExitCode == nil || *exited.ExitCode != 4 || exited.Model != "oaic/second" || exited.UnappliedReasoningEffort != "" {
		t.Fatalf("exited run must preserve Phase 1 oaic/second with failed/exit=4 and zero fake unapplied switched state: %+v", exited)
	}

	// 2. Finding 2a: normal Phase 2 ACK confirms oaic/third + high -> RPC rejects requested B AND List + replay report oaic/third + high!
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-p2-mis", EnvID: "ws-edge", Backend: proto.BackendOpencode, Workdir: dir,
		ReasoningEffort: "low", Env: map[string]string{"MODE": "mismatch"},
	}); err != nil {
		t.Fatalf("Start mismatch failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-p2-mis", Force: true}) }()
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-p2-mis", Model: "oaic/second", ReasoningEffort: "high"}); err == nil || !strings.Contains(err.Error(), "model-switch-rejected") || !strings.Contains(err.Error(), "oaic/third") {
		t.Fatalf("Phase 2 model mismatch must return model-switch-rejected naming oaic/third, got: %v", err)
	}
	curMis := findRun(sup, "ws-edge", "run-p2-mis")
	if curMis.Model != "oaic/third" || curMis.ReasoningEffort != "high" {
		t.Fatalf("List must report backend's actual oaic/third + high, got: %+v", curMis)
	}
	attMis, unsubMis, _ := sup.Attach("run-p2-mis", 0, nil)
	if unsubMis != nil {
		unsubMis()
	}
	var lastM, lastE string
	for _, ev := range attMis.Events {
		if ev.Kind == "model_switched" {
			lastM, _ = ev.Data["model"].(string)
			lastE, _ = ev.Data["reasoning_effort"].(string)
		}
	}
	if lastM != "oaic/third" || lastE != "high" {
		t.Fatalf("replay tail must report oaic/third + high (never B/high), got (%q,%q)", lastM, lastE)
	}

	// 3. Finding 2b: late Phase 2 effort ACK confirms oaic/third + high after timeout -> List + replay adopt oaic/third + high!
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-p2-late", EnvID: "ws-edge", Backend: proto.BackendOpencode, Workdir: dir,
		ReasoningEffort: "low", Env: map[string]string{"MODE": "late_mismatch"},
	}); err != nil {
		t.Fatalf("Start late_mismatch failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-p2-late", Force: true}) }()
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-p2-late", Model: "oaic/second", ReasoningEffort: "high"}); err == nil || !strings.Contains(err.Error(), "model-switch-result-unknown") {
		t.Fatalf("expected effort timeout unknown, got: %v", err)
	}
	time.Sleep(220 * time.Millisecond)
	curLate := findRun(sup, "ws-edge", "run-p2-late")
	if curLate.Model != "oaic/third" || curLate.ReasoningEffort != "high" {
		t.Fatalf("late Phase 2 ACK confirming oaic/third + high must update List to oaic/third + high, got: %+v", curLate)
	}
}

func TestStaleLateAckDoesNotPoisonConfigIDsAndLateModelAckClearsMatchingUnappliedEffort(t *testing.T) {
	dir, managed := setupOrderingProfile(t)
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	effortIDLog := filepath.Join(dir, "effort_ids.log")
	// - model=oaic/second times out and later returns effort configId="old-effort" with currentValue="high"
	// - model=oaic/third replies immediately with effort configId="new-effort"
	// - any effort set records the configId sent by daemon to effortIDLog
	metaShim := `#!/bin/sh
LOG="` + effortIDLog + `"
while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_meta","configOptions":[{"id":"model","category":"model","currentValue":"oaic/corp-r1"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"model"'*'"value":"oaic/second"'*|*'"value":"oaic/second"'*'"configId":"model"'*)
      (sleep 0.14; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/second"},{"id":"old-effort","category":"thought_level","currentValue":"high"}]}}\n' "$rid") & ;;
    *'"configId":"model"'*'"value":"oaic/third"'*|*'"value":"oaic/third"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/third"},{"id":"new-effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"method":"session/set_config_option"'*)
      cid=$(printf '%s' "$line" | sed -n 's/.*"configId":"\([^"]*\)".*/\1/p')
      printf '%s\n' "$cid" >> "$LOG"
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/third"},{"id":"%s","category":"thought_level","currentValue":"high"}]}}\n' "$rid" "$cid" ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(metaShim), 0o755); err != nil {
		t.Fatalf("write metaShim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) {
		return "http://127.0.0.1:29999", "tok-meta"
	})
	sup.switchTimeout = 60 * time.Millisecond

	// 1. Finding 5a: stale late ACK carrying old-effort MUST NOT overwrite new-effort confirmed by C!
	if _, err := sup.Start(proto.AgentStartParams{RunID: "run-meta-1", EnvID: "ws-meta", Backend: proto.BackendOpencode, Workdir: dir, ReasoningEffort: "low"}); err != nil {
		t.Fatalf("Start meta-1 failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-meta-1", Force: true}) }()
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-meta-1", Model: "oaic/second"}); err == nil || !strings.Contains(err.Error(), "model-switch-result-unknown") {
		t.Fatalf("expected timeout on B, got: %v", err)
	}
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-meta-1", Model: "oaic/third"}); err != nil {
		t.Fatalf("switch to C failed: %v", err)
	}
	time.Sleep(220 * time.Millisecond) // allow stale B late ACK (old-effort) to arrive & be ignored!
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-meta-1", Model: "oaic/third", ReasoningEffort: "high"}); err != nil {
		t.Fatalf("C/high failed: %v", err)
	}
	rawCID, _ := os.ReadFile(effortIDLog)
	if strings.TrimSpace(string(rawCID)) != "new-effort" {
		t.Fatalf("stale late ACK poisoned effort configId: expected new-effort, sent %q", strings.TrimSpace(string(rawCID)))
	}

	// 2. Finding 5b: request B/high times out -> late model ACK itself confirms B/high -> ReasoningEffort=high AND UnappliedReasoningEffort=""!
	if _, err := sup.Start(proto.AgentStartParams{RunID: "run-meta-2", EnvID: "ws-meta", Backend: proto.BackendOpencode, Workdir: dir, ReasoningEffort: "low"}); err != nil {
		t.Fatalf("Start meta-2 failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-meta-2", Force: true}) }()
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-meta-2", Model: "oaic/second", ReasoningEffort: "high"}); err == nil || !strings.Contains(err.Error(), "model-switch-result-unknown") {
		t.Fatalf("expected timeout on B/high, got: %v", err)
	}
	time.Sleep(220 * time.Millisecond)
	cur2 := findRun(sup, "ws-meta", "run-meta-2")
	if cur2.Model != "oaic/second" || cur2.ReasoningEffort != "high" || cur2.UnappliedReasoningEffort != "" {
		t.Fatalf("late model ACK confirming high must clear unapplied_reasoning_effort, got: %+v", cur2)
	}
}

func TestEffortOnlyAckPreservesInterveningModelAndCatalogUpstreamMatchAndDefaultUnapplied(t *testing.T) {
	dir, managed := setupOrderingProfile(t)
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	// OpenCode shim for Finding 1 + default-effort boundary:
	// - effort=high delays 120ms (past 60ms timeout) and confirms model=oaic/third + high
	// - effort=medium delays 180ms (arrives AFTER late high ACK!) and replies effort=medium ONLY (no model option!)
	// - effort=default replies immediately with effort=low (unapplied default!)
	ocShim := `#!/bin/sh
while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_f1","configOptions":[{"id":"model","category":"model","currentValue":"oaic/corp-r1"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"effort"'*'"value":"high"'*|*'"value":"high"'*'"configId":"effort"'*)
      (sleep 0.12; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/third"},{"id":"effort","category":"thought_level","currentValue":"high"}]}}\n' "$rid") & ;;
    *'"configId":"effort"'*'"value":"medium"'*|*'"value":"medium"'*'"configId":"effort"'*)
      (sleep 0.14; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"effort","category":"thought_level","currentValue":"medium"}]}}\n' "$rid") & ;;
    *'"configId":"effort"'*'"value":"default"'*|*'"value":"default"'*'"configId":"effort"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/third"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(ocShim), 0o755); err != nil {
		t.Fatalf("write ocShim: %v", err)
	}
	// Agy ACP shim (Finding 3): receives upstream wire ID "second" (stripped of "oaic/") and returns "second" in BOTH Phase 1 & Phase 2!
	agyShim := `#!/bin/sh
while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_agy","configOptions":[{"id":"model","category":"model","currentValue":"oaic/corp-r1"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"model"'*'"value":"second"'*|*'"value":"second"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"second"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"model"'*'"value":"third"'*|*'"value":"third"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/third"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"model"'*'"value":"corp-r1"'*|*'"value":"corp-r1"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"other/corp-r1"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"effort"'*'"value":"high"'*|*'"value":"high"'*'"configId":"effort"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"second"},{"id":"effort","category":"thought_level","currentValue":"high"}]}}\n' "$rid" ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "agy"), []byte(agyShim), 0o755); err != nil {
		t.Fatalf("write agyShim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) {
		return "http://127.0.0.1:29992", "tok-f1"
	})
	sup.switchTimeout = 60 * time.Millisecond

	// 1. Finding 1: A/high times out -> retry A/medium (longer timeout so it waits past late high ACK) ->
	//    late high ACK confirms C/high -> then effort-only medium ACK must keep C (NEVER rewrite back to A)!
	if _, err := sup.Start(proto.AgentStartParams{RunID: "run-f1", EnvID: "ws-f1", Backend: proto.BackendOpencode, Workdir: dir, ReasoningEffort: "low"}); err != nil {
		t.Fatalf("Start run-f1 failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-f1", Force: true}) }()
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-f1", Model: "oaic/corp-r1", ReasoningEffort: "high"}); err == nil || !strings.Contains(err.Error(), "model-switch-result-unknown") {
		t.Fatalf("expected timeout on high, got: %v", err)
	}
	sup.switchTimeout = 500 * time.Millisecond
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-f1", Model: "oaic/corp-r1", ReasoningEffort: "medium"}); err == nil || !strings.Contains(err.Error(), "model-switch-rejected") || !strings.Contains(err.Error(), "oaic/third") {
		t.Fatalf("expected mismatch error naming active model oaic/third instead of returning A, got: %v", err)
	}
	cur := findRun(sup, "ws-f1", "run-f1")
	if cur.Model != "oaic/third" || cur.ReasoningEffort != "medium" {
		t.Fatalf("List must preserve intervening C + medium, got: %+v", cur)
	}
	att, unsub, _ := sup.Attach("run-f1", 0, nil)
	if unsub != nil {
		unsub()
	}
	var seqEvents []string
	for _, ev := range att.Events {
		if ev.Kind == "model_switched" {
			seqEvents = append(seqEvents, ev.Data["model"].(string)+":"+ev.Data["reasoning_effort"].(string))
		}
	}
	if len(seqEvents) != 2 || seqEvents[0] != "oaic/third:high" || seqEvents[1] != "oaic/third:medium" {
		t.Fatalf("replay must be [oaic/third:high oaic/third:medium] (never reverting to A), got: %v", seqEvents)
	}

	// 2. Supplementary boundary: explicit effort="default" while backend confirms "low" -> surfaces UnappliedReasoningEffort="default"!
	swDef, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-f1", Model: "oaic/third", ReasoningEffort: "default"})
	if err != nil || swDef.ReasoningEffort != "low" || swDef.UnappliedReasoningEffort != "default" {
		t.Fatalf("explicit default effort not applied by backend must report unapplied=default, got sw=%+v err=%v", swDef, err)
	}

	// 3. Finding 3: Agy ACP (`agy acp`, protocolACP) catalog "oaic/second" vs wire "second" -> BOTH Phase 1 & Phase 2 succeed and preserve "oaic/second"!
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-agy-cat", EnvID: "ws-f1", Backend: proto.BackendAgy, Workdir: dir,
	}); err != nil {
		t.Fatalf("Start agy ACP failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-agy-cat", Force: true}) }()
	swAgy, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-agy-cat", Model: "oaic/second", ReasoningEffort: "high"})
	if err != nil || swAgy.Model != "oaic/second" || swAgy.ReasoningEffort != "high" {
		t.Fatalf("Agy catalog oaic/second matching wire second must succeed preserving catalog ID, got sw=%+v err=%v", swAgy, err)
	}
	if got := findRun(sup, "ws-f1", "run-agy-cat"); got.Model != "oaic/second" || got.ReasoningEffort != "high" {
		t.Fatalf("Agy List must preserve catalog ID oaic/second + high, got: %+v", got)
	}
	// 4. Reverse Agy baseline boundary: bare input "third" (selected route "oaic") matches qualified ACK "oaic/third",
	//    while wrong-route ACK "other/corp-r1" for bare "corp-r1" still rejects as mismatch!
	swBare, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-agy-cat", Model: "third"})
	if err != nil || swBare.Model != "third" {
		t.Fatalf("Agy bare third matching selected-route ACK oaic/third must succeed, got sw=%+v err=%v", swBare, err)
	}
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-agy-cat", Model: "corp-r1"}); err == nil || !strings.Contains(err.Error(), "model-switch-rejected") || !strings.Contains(err.Error(), "other/corp-r1") {
		t.Fatalf("Agy bare corp-r1 with wrong-route ACK other/corp-r1 must reject as mismatch, got err=%v", err)
	}
}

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
		// Establish Agy on bare "third" / "low" under selected route "oaic".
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
		// Follow-up same-route switch MUST succeed without provider-switch-requires-restart!
		if swAgain, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: runID, Model: "oaic/third"}); err != nil || swAgain.Model != "oaic/third" {
			t.Fatalf("%s: subsequent same-route oaic/third must succeed without restart, got sw=%+v err=%v", runID, swAgain, err)
		}
	}
}
