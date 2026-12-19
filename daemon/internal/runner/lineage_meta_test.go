package runner

import (
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestD6AParentChildMetadataAndApprovalExitSeqSurviveTerminalRetention(t *testing.T) {
	sup := NewSupervisor()
	tmp := t.TempDir()

	// Emit an approval_request, then exit cleanly on stdin newline so we verify both approval_seq and exit_seq.
	script := `echo '{"event":"approval_request","approval_id":"appr-m3","tool":"bash","cmd":"ls"}'
read line
exit 0`
	started, err := sup.Start(proto.AgentStartParams{
		RunID:           "run-m3-child",
		EnvID:           "env-m3",
		Backend:         proto.BackendClaudeCode,
		Workdir:         tmp,
		Argv:            []string{"sh", "-c", script},
		ParentSessionID: "  sess-orch-1\n\x00  ",
		ParentRunID:     "run-orch-root",
		Label:           "  backend-tests\t" + strings.Repeat("x", 260),
	})
	if err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	if started.ParentSessionID != "sess-orch-1" || started.ParentRunID != "run-orch-root" {
		t.Fatalf("expected sanitized parent metadata on start, got %+v", started)
	}
	if len(started.Label) != maxRunMetaFieldLen || strings.ContainsAny(started.Label, "\t\n\x00") {
		t.Fatalf("expected sanitized bounded label, got len=%d label=%q", len(started.Label), started.Label)
	}

	// Wait for approval_request to land and verify approval_seq in List & Attach.
	deadline := time.Now().Add(3 * time.Second)
	var approvedAtt proto.AgentAttachResult
	for time.Now().Before(deadline) {
		att, unsub, aerr := sup.Attach("run-m3-child", 0, nil)
		if unsub != nil {
			unsub()
		}
		if aerr == nil && att.PendingApprovalID == "appr-m3" && att.ApprovalSeq > 0 {
			approvedAtt = att
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if approvedAtt.PendingApprovalID != "appr-m3" || approvedAtt.ApprovalSeq == 0 {
		t.Fatalf("expected pending approval appr-m3 with non-zero approval_seq, got %+v", approvedAtt)
	}
	if approvedAtt.ParentSessionID != "sess-orch-1" || approvedAtt.ParentRunID != "run-orch-root" {
		t.Fatalf("expected parent metadata on active attach, got %+v", approvedAtt)
	}

	// Approve so process exits and enters bounded terminal replay cache.
	if _, err := sup.SendInput(proto.AgentInputParams{RunID: "run-m3-child", Text: "go\n", EOF: true}); err != nil {
		t.Fatalf("SendInput failed: %v", err)
	}

	deadline = time.Now().Add(3 * time.Second)
	var termAtt proto.AgentAttachResult
	for time.Now().Before(deadline) {
		att, unsub, aerr := sup.Attach("run-m3-child", 0, nil)
		if unsub != nil {
			unsub()
		}
		if aerr == nil && att.State.IsTerminal() && att.ExitSeq > 0 {
			termAtt = att
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !termAtt.State.IsTerminal() || termAtt.ExitSeq == 0 || termAtt.ExitSeq < approvedAtt.ApprovalSeq {
		t.Fatalf("expected terminal state with exit_seq >= approval_seq, got %+v", termAtt)
	}
	if termAtt.ParentSessionID != "sess-orch-1" || termAtt.ParentRunID != "run-orch-root" || termAtt.Label != started.Label {
		t.Fatalf("parent metadata lost after terminal retention: %+v", termAtt)
	}

	// List must still surface recent terminal run with full D6-A lineage & seq fields for central reconnect recovery.
	listed := sup.List("env-m3")
	if len(listed.Runs) != 1 {
		t.Fatalf("expected 1 retained run in List, got %d", len(listed.Runs))
	}
	sum := listed.Runs[0]
	if sum.ParentSessionID != "sess-orch-1" || sum.ParentRunID != "run-orch-root" || sum.ApprovalSeq != approvedAtt.ApprovalSeq || sum.ExitSeq != termAtt.ExitSeq {
		t.Fatalf("unexpected List summary after exit: %+v", sum)
	}
}
