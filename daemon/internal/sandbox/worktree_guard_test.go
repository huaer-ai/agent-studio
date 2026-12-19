package sandbox

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestManagedWorktreeRootAuthorizationIsStrictlyEnvScoped(t *testing.T) {
	tmp := t.TempDir()
	homeDir := filepath.Join(tmp, "home-user")
	wtRoot := filepath.Join(homeDir, ".agent-studio", "worktrees")
	env1Dir := filepath.Join(wtRoot, "env-1")
	env2Dir := filepath.Join(wtRoot, "env-2")
	symlinkToEnv1 := filepath.Join(tmp, "sneaky-link")
	stateDir := filepath.Join(tmp, "state")
	if err := os.MkdirAll(env1Dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(env2Dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(env1Dir, symlinkToEnv1); err != nil {
		t.Fatal(err)
	}
	realEnv1, err := filepath.EvalSymlinks(env1Dir)
	if err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(filepath.Join(tmp, "managed"), filepath.Join(tmp, "egress"), stateDir, nil)
	mgr.WithManagedWorktreeLookup(func(envID string) (string, bool) {
		if envID == "env-1" {
			return realEnv1, true
		}
		return "", false
	})

	agentState := filepath.Join(stateDir, "sandboxes", "env-1", "agent-state")

	// Regular ValidateWorkspaceRoot MUST always reject ~/.agent-studio/worktrees/*
	if _, err := mgr.ValidateWorkspaceRoot(env1Dir, agentState); err == nil {
		t.Fatal("ValidateWorkspaceRoot must reject .agent-studio/worktrees path")
	}

	// Owner env-1 MAY mount its exact managed worktree copy.
	got, err := mgr.ValidateWorkspaceRootForEnv("env-1", env1Dir, agentState)
	if err != nil {
		t.Fatalf("expected env-1 own managed copy to be allowed: %v", err)
	}
	if got != realEnv1 {
		t.Fatalf("expected resolved %q, got %q", realEnv1, got)
	}

	// Symlink pointing to env-1 managed copy MUST be rejected.
	if _, err := mgr.ValidateWorkspaceRootForEnv("env-1", symlinkToEnv1, agentState); err == nil {
		t.Fatal("symlink pointing to managed worktree copy must be rejected")
	}

	// Cross-env mount: env-2 MUST NOT mount env-1's managed copy.
	if _, err := mgr.ValidateWorkspaceRootForEnv("env-2", env1Dir, agentState); err == nil {
		t.Fatal("env-2 must not be allowed to mount env-1 managed copy")
	}

	// Unregistered worktree dir MUST be rejected even for matching env_id.
	if _, err := mgr.ValidateWorkspaceRootForEnv("env-2", env2Dir, agentState); err == nil {
		t.Fatal("unregistered worktree dir must be rejected")
	}

	// Parent worktrees root MUST be rejected.
	if _, err := mgr.ValidateWorkspaceRootForEnv("env-1", wtRoot, agentState); err == nil {
		t.Fatal("worktrees parent directory must never be mountable")
	}

	// BuildCreateArgs should accept env-1's managed worktree and reject env-2's attempt.
	args, err := mgr.BuildCreateArgs(proto.SandboxCreateParams{
		EnvID:         "env-1",
		WorkspaceRoot: env1Dir,
		Image:         "node:22-alpine",
	}, agentState, "1000:1000", false)
	if err != nil {
		t.Fatalf("BuildCreateArgs for own managed worktree failed: %v", err)
	}
	joined := strings.Join(args, " ")
	if !strings.Contains(joined, realEnv1+":/workspace:rw") {
		t.Fatalf("expected managed worktree mount in args, got: %s", joined)
	}
	if _, err := mgr.BuildCreateArgs(proto.SandboxCreateParams{
		EnvID:         "env-2",
		WorkspaceRoot: env1Dir,
		Image:         "node:22-alpine",
	}, agentState, "1000:1000", false); err == nil {
		t.Fatal("BuildCreateArgs must reject cross-env managed worktree mount")
	}
}

type fakeWorktreeRunner struct {
	lastName string
	lastArgs []string
	out      string
	err      error
}

func (f *fakeWorktreeRunner) Run(_ context.Context, name string, args ...string) (string, string, error) {
	f.lastName = name
	f.lastArgs = append([]string(nil), args...)
	if strings.Contains(strings.Join(args, " "), "context inspect") {
		return "unix:///run/docker.sock\n", "", nil
	}
	return f.out, "", f.err
}

func TestHasRunningContainerForEnvAndExecInContainer(t *testing.T) {
	runner := &fakeWorktreeRunner{
		out: `{"id":"abc123def456","state":"running","env_id":"env-1","owner":"u1","generation":"1"}` + "\n" +
			`{"id":"deadbeef0000","state":"exited","env_id":"env-2","owner":"u1","generation":"1"}` + "\n",
	}
	mgr := NewManager("/tmp/m", "/tmp/e", "/tmp/s", runner)

	cid, running, err := mgr.HasRunningContainerForEnv(context.Background(), "env-1")
	if err != nil || !running || cid != "abc123def456" {
		t.Fatalf("expected env-1 running container abc123def456, got cid=%q running=%v err=%v", cid, running, err)
	}
	cid2, running2, err := mgr.HasRunningContainerForEnv(context.Background(), "env-2")
	if err != nil || running2 || cid2 != "" {
		t.Fatalf("expected env-2 exited to report not running, got cid=%q running=%v err=%v", cid2, running2, err)
	}

	runner.out = "clean\n"
	out, _, err := mgr.ExecInContainer(context.Background(), "abc123def456", []string{"GIT_TERMINAL_PROMPT=0"}, "git", "status")
	if err != nil || strings.TrimSpace(out) != "clean" {
		t.Fatalf("ExecInContainer failed: out=%q err=%v", out, err)
	}
	joined := strings.Join(runner.lastArgs, " ")
	if !strings.Contains(joined, "exec -w /workspace -e GIT_TERMINAL_PROMPT=0 -- abc123def456 git status") {
		t.Fatalf("unexpected docker exec args: %s", joined)
	}
}
