package sandbox

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

type recordingRunner struct {
	calls [][]string
	reply func(args []string) (string, string, error)
}

func (r *recordingRunner) Run(_ context.Context, _ string, args ...string) (string, string, error) {
	cp := append([]string(nil), args...)
	r.calls = append(r.calls, cp)
	if r.reply != nil {
		return r.reply(cp)
	}
	return "", "", nil
}

func TestReadOnlyVerifierMountAndCrossEnvGuard_M6(t *testing.T) {
	root := t.TempDir()
	coderWorktree := filepath.Join(root, ".agent-studio", "worktrees", "env-coder")
	if err := os.MkdirAll(coderWorktree, 0o755); err != nil {
		t.Fatalf("mkdir coder worktree: %v", err)
	}
	realCoderWorktree, err := filepath.EvalSymlinks(coderWorktree)
	if err != nil {
		t.Fatalf("eval symlinks: %v", err)
	}
	otherDir := filepath.Join(root, "other-repo")
	if err := os.MkdirAll(otherDir, 0o755); err != nil {
		t.Fatalf("mkdir other dir: %v", err)
	}
	symlinkToCoder := filepath.Join(root, "sym-coder")
	if err := os.Symlink(realCoderWorktree, symlinkToCoder); err != nil {
		t.Fatalf("symlink: %v", err)
	}

	m := NewManager(filepath.Join(root, "managed"), filepath.Join(root, "egress"), filepath.Join(root, "state"), nil).
		WithManagedWorktreeLookup(func(envID string) (string, bool) {
			if envID == "env-coder" {
				return realCoderWorktree, true
			}
			return "", false
		})
	agentState := filepath.Join(root, "state", "sandboxes", "env-verifier", "agent-state")

	// 1) Cross-env verify_source_env_id MUST fail closed when workspace_read_only=false.
	_, err = m.BuildCreateArgs(proto.SandboxCreateParams{
		EnvID:             "env-verifier",
		WorkspaceRoot:     realCoderWorktree,
		WorkspaceReadOnly: false,
		VerifySourceEnvID: "env-coder",
		Image:             "agent-studio-sandbox:latest",
	}, agentState, "1000:1000", true)
	if err == nil || !strings.Contains(err.Error(), "unsafe-sandbox-root") {
		t.Fatalf("expected unsafe-sandbox-root when verify_source_env_id used with rw, got %v", err)
	}

	// 2) Cross-env verify_source_env_id rejects symlinks and mismatched paths even under :ro.
	for _, badRoot := range []string{symlinkToCoder, otherDir} {
		_, err = m.BuildCreateArgs(proto.SandboxCreateParams{
			EnvID:             "env-verifier",
			WorkspaceRoot:     badRoot,
			WorkspaceReadOnly: true,
			VerifySourceEnvID: "env-coder",
			Image:             "agent-studio-sandbox:latest",
		}, agentState, "1000:1000", true)
		if err == nil || !strings.Contains(err.Error(), "unsafe-sandbox-root") {
			t.Fatalf("expected unsafe-sandbox-root for badRoot=%s, got %v", badRoot, err)
		}
	}

	// 3) Valid :ro Verifier mounting Coder's managed worktree produces :ro mount and read_only labels.
	args, err := m.BuildCreateArgs(proto.SandboxCreateParams{
		EnvID:             "env-verifier",
		Owner:             "owner-1",
		Generation:        1,
		WorkspaceRoot:     realCoderWorktree,
		WorkspaceReadOnly: true,
		VerifySourceEnvID: "env-coder",
		Image:             "agent-studio-sandbox:latest",
	}, agentState, "1000:1000", true)
	if err != nil {
		t.Fatalf("BuildCreateArgs valid :ro verifier failed: %v", err)
	}
	wantMount := realCoderWorktree + ":/workspace:ro"
	if !slices.Contains(args, wantMount) {
		t.Fatalf("expected %q in docker args: %v", wantMount, args)
	}
	if slices.Contains(args, realCoderWorktree+":/workspace:rw") {
		t.Fatalf("unexpected writable mount in :ro verifier args: %v", args)
	}
	if !slices.Contains(args, "agent-studio.read_only=true") || !slices.Contains(args, "agent-studio.verify_source_env_id=env-coder") {
		t.Fatalf("expected read_only & verify_source_env_id labels in args: %v", args)
	}
	// SEC-P1-2: :ro Verifier MUST mount read-only egress dir (ro/) instead of writable egress/ dir.
	wantROEgress := filepath.Join(root, "ro") + ":/run/agent-studio:ro"
	if !slices.Contains(args, wantROEgress) {
		t.Fatalf("expected :ro Verifier to mount %q, got args: %v", wantROEgress, args)
	}
	if slices.Contains(args, filepath.Join(root, "egress")+":/run/agent-studio:ro") {
		t.Fatalf(":ro Verifier must never mount writable egress dir: %v", args)
	}
}

func TestInspectWithGuardRejectsTamperedWritableMountOnReadOnlyVerifier_M6(t *testing.T) {
	root := t.TempDir()
	coderWorktree := filepath.Join(root, ".agent-studio", "worktrees", "env-coder")
	if err := os.MkdirAll(coderWorktree, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	realCoder, _ := filepath.EvalSymlinks(coderWorktree)
	cid := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

	var inspectOut string
	runner := &recordingRunner{
		reply: func(args []string) (string, string, error) {
			if len(args) >= 2 && args[0] == "context" && args[1] == "inspect" {
				return "unix:///var/run/docker.sock\n", "", nil
			}
			return inspectOut, "", nil
		},
	}
	m := NewManager(filepath.Join(root, "managed"), filepath.Join(root, "egress"), filepath.Join(root, "state"), runner).
		WithManagedWorktreeLookup(func(envID string) (string, bool) {
			if envID == "env-coder" {
				return realCoder, true
			}
			return "", false
		})

	// 1) Genuine read-only mount (RW:false) passes and reports WorkspaceReadOnly=true.
	inspectOut = `true|running|true|env-verifier|true|env-coder|[{"Type":"bind","Source":"` + realCoder + `","Destination":"/workspace","RW":false}]`
	res, err := m.InspectWithGuard(context.Background(), proto.SandboxInspectParams{
		ContainerID:       cid,
		WorkspaceRoot:     realCoder,
		WorkspaceReadOnly: true,
		VerifySourceEnvID: "env-coder",
	})
	if err != nil {
		t.Fatalf("expected valid :ro inspect to pass, got %v", err)
	}
	if !res.Exists || !res.Running || !res.WorkspaceReadOnly {
		t.Fatalf("unexpected inspect result: %+v", res)
	}

	// 2) Tampered mount with RW:true on read_only verifier MUST fail closed!
	inspectOut = `true|running|true|env-verifier|true|env-coder|[{"Type":"bind","Source":"` + realCoder + `","Destination":"/workspace","RW":true}]`
	_, err = m.InspectWithGuard(context.Background(), proto.SandboxInspectParams{
		ContainerID:       cid,
		WorkspaceRoot:     realCoder,
		WorkspaceReadOnly: true,
		VerifySourceEnvID: "env-coder",
	})
	if err == nil || !strings.Contains(err.Error(), "unsafe-sandbox-root") {
		t.Fatalf("expected unsafe-sandbox-root when RW=true on :ro verifier, got %v", err)
	}

	// 3) Missing read_only label when caller requires WorkspaceReadOnly=true MUST fail closed!
	inspectOut = `true|running|true|env-verifier||env-coder|[{"Type":"bind","Source":"` + realCoder + `","Destination":"/workspace","RW":false}]`
	_, err = m.InspectWithGuard(context.Background(), proto.SandboxInspectParams{
		ContainerID:       cid,
		WorkspaceRoot:     realCoder,
		WorkspaceReadOnly: true,
		VerifySourceEnvID: "env-coder",
	})
	if err == nil || !strings.Contains(err.Error(), "unsafe-sandbox-root") {
		t.Fatalf("expected unsafe-sandbox-root when read_only label missing, got %v", err)
	}
}
