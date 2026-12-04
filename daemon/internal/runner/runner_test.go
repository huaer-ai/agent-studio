package runner

import (
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func waitForState(t *testing.T, sup *Supervisor, runID string, want proto.WireRunStatus) proto.AgentRunSummary {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		for _, r := range sup.List("").Runs {
			if r.RunID == runID && r.State == want {
				return r
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for run %s state=%s", runID, want)
	return proto.AgentRunSummary{}
}

func TestRunnerSeqReplayApprovalIdempotencyAndModelSwitch(t *testing.T) {
	sup := NewSupervisor()
	// Small POSIX shell simulating an interactive structured agent emitting native_session + approval_request,
	// reading control lines from stdin, and exiting cleanly.
	script := `
echo '{"event":"native_session","session_id":"claude-native-42"}'
echo '{"event":"approval_request","approval_id":"appr-1","tool":"bash","cmd":"git status"}'
while IFS= read -r line; do
  echo "got:$line"
  case "$line" in
    *DONE*) exit 0 ;;
  esac
done
`
	started, err := sup.Start(proto.AgentStartParams{
		RunID:   "run-e2e-1",
		EnvID:   "ws-1",
		Backend: proto.BackendClaudeCode,
		Workdir: t.TempDir(),
		Argv:    []string{"/bin/sh", "-c", script},
		Model:   "claude-sonnet-4-6",
	})
	if err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	if started.State != proto.RunStatusAt(0) {
		t.Fatalf("expected running, got %s", started.State)
	}

	// Wait until the agent reports pending_approval_id and native_session while in running state.
	var waiting proto.AgentRunSummary
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		for _, r := range sup.List("").Runs {
			if r.RunID == "run-e2e-1" && r.PendingApprovalID == "appr-1" {
				waiting = r
				break
			}
		}
		if waiting.PendingApprovalID == "appr-1" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if waiting.State != proto.RunStatusAt(0) || waiting.PendingApprovalID != "appr-1" || waiting.NativeSessionID != "claude-native-42" {
		t.Fatalf("expected running with pending_approval_id=appr-1 and native_session_id=claude-native-42, got %+v", waiting)
	}

	// Simulate reconnect: attach with last_seq=1 replays missed events cleanly (I11).
	attached, unsub, err := sup.Attach("run-e2e-1", 1, nil)
	if err != nil {
		t.Fatalf("Attach failed: %v", err)
	}
	if unsub != nil {
		unsub()
	}
	if attached.Truncated || len(attached.Events) < 2 {
		t.Fatalf("expected replayed events after seq 1, got %+v", attached)
	}

	// Idempotent approval: first applies, duplicate does NOT replay side effects (I11).
	ap1, err := sup.Approve(proto.AgentApproveParams{RunID: "run-e2e-1", ApprovalID: "appr-1", Decision: "allow"})
	if err != nil || !ap1.Applied {
		t.Fatalf("first approve failed: %+v err=%v", ap1, err)
	}
	ap2, err := sup.Approve(proto.AgentApproveParams{RunID: "run-e2e-1", ApprovalID: "appr-1", Decision: "deny"})
	if err != nil || ap2.Applied || ap2.Decision != "allow" {
		t.Fatalf("duplicate approve must be idempotent no-op: %+v err=%v", ap2, err)
	}

	// Live intra-backend model switch (T3 Code style).
	sw, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-e2e-1", Model: "claude-opus-4-6", ReasoningEffort: "high"})
	if err != nil || sw.Model != "claude-opus-4-6" || sw.Seq == 0 {
		t.Fatalf("SwitchModel failed: %+v err=%v", sw, err)
	}

	// Send finish input and verify clean exit.
	if _, err := sup.SendInput(proto.AgentInputParams{RunID: "run-e2e-1", Text: "DONE\n", EOF: true}); err != nil {
		t.Fatalf("SendInput failed: %v", err)
	}
	done := waitForState(t, sup, "run-e2e-1", proto.RunStatusAt(1))
	if done.Model != "claude-opus-4-6" || done.ExitCode == nil || *done.ExitCode != 0 {
		t.Fatalf("unexpected final run summary: %+v", done)
	}
}
