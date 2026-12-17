package runner

import (
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/ringbuf"
)

func TestCaptureSessionIDRejectsFlagInjectionAndControlChars(t *testing.T) {
	mp := &ManagedProcess{buf: ringbuf.New("test-run", 64)}
	for _, bad := range []string{
		"--dangerously-skip-permissions",
		"-c",
		"sess with space",
		"sess\n--flag",
		"sess\x00id",
		strings.Repeat("a", 257),
	} {
		if sid, changed := mp.captureSessionID(map[string]any{"session_id": bad}); sid != "" || changed {
			t.Fatalf("expected unsafe session_id %q to be rejected, got sid=%q changed=%v", bad, sid, changed)
		}
	}
	sid, changed := mp.captureSessionID(map[string]any{"session_id": "ses_1234-abcd.xyz"})
	if !changed || sid != "ses_1234-abcd.xyz" {
		t.Fatalf("expected valid session_id to be captured, got sid=%q changed=%v", sid, changed)
	}
}

func TestResolveArgvRejectsUnsafeSessionIDModelAndEffort(t *testing.T) {
	backends := []proto.BackendName{
		proto.BackendClaudeCode,
		proto.BackendCodex,
		proto.BackendAgy,
		proto.BackendOpencode,
	}
	cases := []struct {
		name string
		p    proto.AgentStartParams
		want string
	}{
		{"flag_session", proto.AgentStartParams{Prompt: "hi", NativeSessionID: "--dangerously-skip-permissions"}, "invalid-session-id"},
		{"space_session", proto.AgentStartParams{Prompt: "hi", NativeSessionID: "abc --skip"}, "invalid-session-id"},
		{"flag_model", proto.AgentStartParams{Prompt: "hi", Model: "--evil-model"}, "invalid-model"},
		{"flag_effort", proto.AgentStartParams{Prompt: "hi", ReasoningEffort: "-x"}, "invalid-reasoning-effort"},
	}
	for _, b := range backends {
		for _, tc := range cases {
			if _, err := resolveArgvForManaged(tc.p, b, "", "", nil); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("backend=%s case=%s expected error %q, got %v", b, tc.name, tc.want, err)
			}
		}
	}
}
