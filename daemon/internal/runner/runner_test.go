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

func TestResolveArgvMatchesReal5Backends(t *testing.T) {
	cases := []struct {
		name    string
		backend proto.BackendName
		params  proto.AgentStartParams
		want    []string
	}{
		{
			name:    "claude prompt with model, effort, resume",
			backend: proto.BackendClaudeCode,
			params:  proto.AgentStartParams{Prompt: "fix bug", Model: "claude-sonnet-4-5", ReasoningEffort: "high", NativeSessionID: "sess-1"},
			want:    []string{"claude", "-p", "--output-format", "stream-json", "--verbose", "--model", "claude-sonnet-4-5", "--effort", "high", "--resume", "sess-1", "fix bug"},
		},
		{
			name:    "codex exec prompt with model and effort",
			backend: proto.BackendCodex,
			params:  proto.AgentStartParams{Prompt: "run tests", Model: "gpt-5.4", ReasoningEffort: "high"},
			want:    []string{"codex", "exec", "--skip-git-repo-check", "--json", "-m", "gpt-5.4", "-c", "model_reasoning_effort=high", "run tests"},
		},
		{
			name:    "agy print prompt with conversation resume",
			backend: proto.BackendAgy,
			params:  proto.AgentStartParams{Prompt: "summarize", Model: "gemini-2.5-pro", ReasoningEffort: "medium", NativeSessionID: "conv-9"},
			want:    []string{"agy", "--print", "--output-format", "stream-json", "--model", "gemini-2.5-pro", "--effort", "medium", "--conversation", "conv-9", "summarize"},
		},
		{
			name:    "agy interactive acp",
			backend: proto.BackendAgy,
			params:  proto.AgentStartParams{},
			want:    []string{"agy", "acp"},
		},
		{
			name:    "opencode run prompt with variant and session",
			backend: proto.BackendOpencode,
			params:  proto.AgentStartParams{Prompt: "audit", Model: "openai/gpt-5", ReasoningEffort: "high", NativeSessionID: "oc-7"},
			want:    []string{"opencode", "run", "--format", "json", "-m", "openai/gpt-5", "--variant", "high", "-s", "oc-7", "audit"},
		},
		{
			name:    "opencode interactive acp",
			backend: proto.BackendOpencode,
			params:  proto.AgentStartParams{},
			want:    []string{"opencode", "acp"},
		},
	}
	for _, tc := range cases {
		got := resolveArgv(tc.params, tc.backend)
		if len(got) != len(tc.want) {
			t.Fatalf("%s: got %v, want %v", tc.name, got, tc.want)
		}
		for i := range tc.want {
			if got[i] != tc.want[i] {
				t.Fatalf("%s: arg[%d]=%q, want %q (full=%v)", tc.name, i, got[i], tc.want[i], got)
			}
		}
	}
}
