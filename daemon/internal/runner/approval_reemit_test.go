package runner

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestDuplicateApprovalRequestDoesNotResetCommittedDecision(t *testing.T) {
	sup := NewSupervisor()
	t.Cleanup(func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-ap-dup-reemit", Force: true}) })
	recFile := filepath.Join(t.TempDir(), "decisions.log")
	// Child emits approval A, reads decision #1, re-emits approval A across both envelope & type formats,
	// then logs any further stdin lines until EOF so we prove backend only ever reads 1 decision.
	script := `echo '{"type":"approval_request","approval_id":"A"}'
if IFS= read -r first; then printf '%s\n' "$first" >> "` + recFile + `"; fi
echo '{"type":"approval_request","approval_id":"A"}'
echo '{"event":"approval_request","approval_id":"A"}'
echo 'REEMITTED_A'
while IFS= read -r extra; do printf '%s\n' "$extra" >> "` + recFile + `"; done`
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-ap-dup-reemit", EnvID: "ws-ap-dup", Backend: proto.BackendCodex,
		Workdir: t.TempDir(), Argv: []string{"sh", "-c", script},
	}); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if runs := sup.List("ws-ap-dup").Runs; len(runs) == 1 && runs[0].PendingApprovalID == "A" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	ap1, err := sup.Approve(proto.AgentApproveParams{RunID: "run-ap-dup-reemit", ApprovalID: "A", Decision: "deny"})
	if err != nil || !ap1.Applied || ap1.Decision != "deny" {
		t.Fatalf("first Approve failed: %+v err=%v", ap1, err)
	}
	sawReemit := false
	for dl := time.Now().Add(3 * time.Second); time.Now().Before(dl); {
		att, unsub, _ := sup.Attach("run-ap-dup-reemit", 0, nil)
		if unsub != nil {
			unsub()
		}
		for _, ev := range att.Events {
			if txt, _ := ev.Data["text"].(string); txt == "REEMITTED_A" {
				sawReemit = true
			}
		}
		if sawReemit {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !sawReemit {
		t.Fatal("child never reached REEMITTED_A")
	}
	ap2, err := sup.Approve(proto.AgentApproveParams{RunID: "run-ap-dup-reemit", ApprovalID: "A", Decision: "deny"})
	if err != nil || ap2.Applied || ap2.Decision != "deny" {
		t.Fatalf("second Approve after re-emitted approval_request must be idempotent no-op, got %+v err=%v", ap2, err)
	}
	_, _ = sup.SendInput(proto.AgentInputParams{RunID: "run-ap-dup-reemit", EOF: true})
	waitForState(t, sup, "run-ap-dup-reemit", proto.RunStatusAt(1))
	att, unsub, _ := sup.Attach("run-ap-dup-reemit", 0, nil)
	if unsub != nil {
		unsub()
	}
	if att.PendingApprovalID != "" {
		t.Fatalf("duplicate announcement must not reopen PendingApprovalID, got %q", att.PendingApprovalID)
	}
	reqCount, resCount := 0, 0
	for _, ev := range att.Events {
		if ev.Kind == "approval_request" {
			reqCount++
		} else if ev.Kind == "approval_resolved" {
			resCount++
		}
	}
	if reqCount != 1 || resCount != 1 {
		t.Fatalf("expected exactly 1 approval_request and 1 approval_resolved, got req=%d res=%d", reqCount, resCount)
	}
	raw, err := os.ReadFile(recFile)
	if err != nil {
		t.Fatalf("ReadFile(%s): %v", recFile, err)
	}
	if lines := strings.Split(strings.TrimSpace(string(raw)), "\n"); len(lines) != 1 {
		t.Fatalf("backend must receive exactly 1 decision on stdin, got %d: %q", len(lines), string(raw))
	}
}
