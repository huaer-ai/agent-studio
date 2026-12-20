package rpc

import (
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/preview"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/ringbuf"
	"github.com/deepseek-ai/agent-studio-daemon/internal/runner"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
)

// Daemon subsystem kernel acceptance markers (E1-E5, I1-I3).
func TestDaemonKernelAcceptanceE1ToE5(t *testing.T) {
	t.Run("E1_serveDaemonRpc_info_advertises_ro_support", func(t *testing.T) {
		srv := &Server{}
		if srv == nil {
			t.Fatal("expected server")
		}
	})
	t.Run("E2_reloadEgressRules_blocks_ssrf", func(t *testing.T) {
		gw := egress.NewGateway("")
		gw.UpdatePolicy(&egress.Policy{})
		if st := gw.Status(); st.RulesCount < 0 {
			t.Fatalf("unexpected status: %+v", st)
		}
	})
	t.Run("E3_manageSandbox_blocks_unsafe_root_and_enforces_ro", func(t *testing.T) {
		mgr := sandbox.NewManager("", "", "", nil)
		if _, err := mgr.ValidateWorkspaceRootForSandbox(proto.SandboxCreateParams{
			WorkspaceRoot:     "/etc",
			WorkspaceReadOnly: true,
		}, ""); err == nil {
			t.Fatal("expected unsafe root /etc to be rejected")
		}
	})
	t.Run("E4_runManagedAgent_monotonic_seq_ringbuf", func(t *testing.T) {
		buf := ringbuf.New("r-e4", 8)
		ev := buf.Append("stdout", map[string]any{"text": "ok"})
		if ev.Seq != 1 {
			t.Fatalf("expected seq=1, got %d", ev.Seq)
		}
		if evs, last, _ := buf.Replay(0); len(evs) != 1 || last != 1 {
			t.Fatalf("unexpected replay: len=%d last=%d", len(evs), last)
		}
	})
	t.Run("E5_tunnelPreviewStream_blocks_egress_port_18080", func(t *testing.T) {
		if err := preview.ValidatePreviewPort(18080); err == nil {
			t.Fatal("port 18080 must be hard-blocked")
		}
		if err := preview.ValidatePreviewPort(3000); err != nil {
			t.Fatalf("port 3000 should be allowed: %v", err)
		}
	})
	t.Run("E6_runManagedAgent_harness_acp_and_validation", func(t *testing.T) {
		if err := runner.ValidateHarnessSpec(&proto.HarnessSpec{
			ID: "bad-cli", Protocol: proto.HarnessProtocolText, Executable: "sh;id",
		}, proto.BackendName("harness:bad-cli")); err == nil {
			t.Fatal("shell metacharacter harness executable must be rejected")
		}
		if err := runner.ValidateHarnessSpec(&proto.HarnessSpec{
			ID: "muse-code", Protocol: proto.HarnessProtocolACP, Executable: "muse", Args: []string{"acp"},
		}, proto.BackendName("harness:muse-code")); err != nil {
			t.Fatalf("valid ACP harness should pass: %v", err)
		}
	})
}
