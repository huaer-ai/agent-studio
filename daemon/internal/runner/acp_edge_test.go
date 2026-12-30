package runner

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func waitUntilEdge(t *testing.T, timeout time.Duration, pred func() bool) bool {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if pred() {
			return true
		}
		time.Sleep(15 * time.Millisecond)
	}
	return pred()
}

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
  rid=${line#*"\"id\":\""}; rid=${rid%%\"*}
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
        (sleep 0.35; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/third"},{"id":"effort","category":"thought_level","currentValue":"high"}]}}\n' "$rid") &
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
	sup.switchTimeout = 150 * time.Millisecond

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
	waitUntilEdge(t, 2*time.Second, func() bool {
		r := findRun(sup, "ws-edge", "run-exit4")
		return r.State.IsTerminal() && r.ExitCode != nil
	})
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
	waitUntilEdge(t, 2*time.Second, func() bool {
		r := findRun(sup, "ws-edge", "run-p2-late")
		return r.Model == "oaic/third" && r.ReasoningEffort == "high"
	})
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
  rid=${line#*"\"id\":\""}; rid=${rid%%\"*}
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_meta","configOptions":[{"id":"model","category":"model","currentValue":"oaic/corp-r1"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"model"'*'"value":"oaic/second"'*|*'"value":"oaic/second"'*'"configId":"model"'*)
      (sleep 0.35; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/second"},{"id":"old-effort","category":"thought_level","currentValue":"high"}]}}\n' "$rid") & ;;
    *'"configId":"model"'*'"value":"oaic/third"'*|*'"value":"oaic/third"'*'"configId":"model"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/third"},{"id":"new-effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"method":"session/set_config_option"'*)
      cid=${line#*"\"configId\":\""}; cid=${cid%%\"*}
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
	sup.switchTimeout = 150 * time.Millisecond

	// 1. Finding 5a: stale late ACK carrying old-effort MUST NOT overwrite new-effort confirmed by C!
	if _, err := sup.Start(proto.AgentStartParams{RunID: "run-meta-1", EnvID: "ws-meta", Backend: proto.BackendOpencode, Workdir: dir, ReasoningEffort: "low"}); err != nil {
		t.Fatalf("Start meta-1 failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-meta-1", Force: true}) }()
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-meta-1", Model: "oaic/second"}); err == nil || !strings.Contains(err.Error(), "model-switch-result-unknown") {
		t.Fatalf("expected timeout on B, got: %v", err)
	}
	sup.switchTimeout = 800 * time.Millisecond
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-meta-1", Model: "oaic/third"}); err != nil {
		t.Fatalf("switch to C failed: %v", err)
	}
	time.Sleep(450 * time.Millisecond) // allow stale B late ACK (old-effort) to arrive & be ignored!
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-meta-1", Model: "oaic/third", ReasoningEffort: "high"}); err != nil {
		t.Fatalf("C/high failed: %v", err)
	}
	sup.switchTimeout = 150 * time.Millisecond
	rawCID, _ := os.ReadFile(effortIDLog)
	if strings.TrimSpace(string(rawCID)) != "new-effort" {
		t.Fatalf("stale late ACK poisoned effort configId: expected new-effort, sent %q", strings.TrimSpace(string(rawCID)))
	}

	// 1b. Production Race B (DistSys-P1-1): late effort ACK confirming oaic/third advances effortConfirmedModelGen
	//     so an older timed-out model switch (opGen=1) CANNOT roll back model to oaic/second!
	{
		r := &ManagedProcess{
			backend: proto.BackendOpencode, model: "oaic/corp-r1", reasoningEffort: "low",
			modelSwitchGen: 1, committedModelGen: 0, effortSwitchGen: 1, committedEffortGen: 0,
		}
		_, _, okEff, _ := r.tryCommitEffortLocked("sw-eff", "oaic/third", "oaic", "high", "", 0, 1, 1, true)
		if !okEff || r.model != "oaic/third" {
			t.Fatalf("expected effort ACK to adopt oaic/third, got ok=%v model=%q", okEff, r.model)
		}
		_, _, okStaleModel, activeModel := r.tryCommitModelLocked("sw-old-m", "oaic/corp-r1", "oaic/second", "oaic", "low", "", 1, 0, true)
		if okStaleModel || activeModel != "oaic/third" || r.model != "oaic/third" {
			t.Fatalf("older model ACK must be superseded by effort-confirmed model: ok=%v active=%q cur=%q", okStaleModel, activeModel, r.model)
		}
		// Newer model switch (modelGen=2) still commits cleanly!
		_, _, okNewModel, _ := r.tryCommitModelLocked("sw-new-m", "oaic/third", "oaic/second", "oaic", "low", "", 2, 0, false)
		if !okNewModel || r.model != "oaic/second" {
			t.Fatalf("newer model switch after effort-confirmed model must succeed, got ok=%v model=%q", okNewModel, r.model)
		}
	}

	// 2. Finding 5b: request B/high times out -> late model ACK itself confirms B/high -> ReasoningEffort=high AND UnappliedReasoningEffort=""!
	if _, err := sup.Start(proto.AgentStartParams{RunID: "run-meta-2", EnvID: "ws-meta", Backend: proto.BackendOpencode, Workdir: dir, ReasoningEffort: "low"}); err != nil {
		t.Fatalf("Start meta-2 failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-meta-2", Force: true}) }()
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-meta-2", Model: "oaic/second", ReasoningEffort: "high"}); err == nil || !strings.Contains(err.Error(), "model-switch-result-unknown") {
		t.Fatalf("expected timeout on B/high, got: %v", err)
	}
	waitUntilEdge(t, 2*time.Second, func() bool {
		r := findRun(sup, "ws-meta", "run-meta-2")
		return r.Model == "oaic/second" && r.ReasoningEffort == "high" && r.UnappliedReasoningEffort == ""
	})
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
      (sleep 0.32; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"oaic/third"},{"id":"effort","category":"thought_level","currentValue":"high"}]}}\n' "$rid") & ;;
    *'"configId":"effort"'*'"value":"medium"'*|*'"value":"medium"'*'"configId":"effort"'*)
      (sleep 0.35; printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"effort","category":"thought_level","currentValue":"medium"}]}}\n' "$rid") & ;;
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
	sup.switchTimeout = 150 * time.Millisecond

	// 1. Finding 1: A/high times out -> retry A/medium (longer timeout so it waits past late high ACK) ->
	//    late high ACK confirms C/high -> then effort-only medium ACK must keep C (NEVER rewrite back to A)!
	if _, err := sup.Start(proto.AgentStartParams{RunID: "run-f1", EnvID: "ws-f1", Backend: proto.BackendOpencode, Workdir: dir, ReasoningEffort: "low"}); err != nil {
		t.Fatalf("Start run-f1 failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-f1", Force: true}) }()
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-f1", Model: "oaic/corp-r1", ReasoningEffort: "high"}); err == nil || !strings.Contains(err.Error(), "model-switch-result-unknown") {
		t.Fatalf("expected timeout on high, got: %v", err)
	}
	sup.switchTimeout = 700 * time.Millisecond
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
