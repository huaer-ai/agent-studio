package runner

import (
	"context"
	"slices"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestPermissionModeNativeCLIFlagsAndFailClosed(t *testing.T) {
	sup := NewSupervisor()
	ctx := context.Background()

	// Invalid permission_mode must fail closed.
	if _, err := sup.BuildCommand(ctx, proto.AgentStartParams{
		RunID: "r-bad", EnvID: "e1", Backend: proto.BackendClaudeCode, Workdir: "/tmp", Prompt: "hi", PermissionMode: "yolo",
	}); err == nil || !strings.Contains(err.Error(), "invalid-permission-mode") {
		t.Fatalf("expected invalid-permission-mode, got %v", err)
	}

	// Claude Code: read_only -> plan, auto_edit -> acceptEdits, full_access -> bypassPermissions.
	for _, tc := range []struct {
		mode string
		want string
	}{
		{PermissionReadOnly, "plan"},
		{PermissionAutoEdit, "acceptEdits"},
		{PermissionFullAccess, "bypassPermissions"},
	} {
		cmd, err := sup.BuildCommand(ctx, proto.AgentStartParams{
			RunID: "r-c-" + tc.mode, EnvID: "e1", Backend: proto.BackendClaudeCode, Workdir: "/tmp", Prompt: "hi", PermissionMode: tc.mode,
		})
		if err != nil {
			t.Fatalf("claude %s build failed: %v", tc.mode, err)
		}
		idx := slices.Index(cmd.Args, "--permission-mode")
		if idx < 0 || idx+1 >= len(cmd.Args) || cmd.Args[idx+1] != tc.want {
			t.Fatalf("claude %s want --permission-mode %s, got %v", tc.mode, tc.want, cmd.Args)
		}
	}

	// Codex exec: full_access -> approval_policy="never" + sandbox_mode="danger-full-access".
	cmdCodex, err := sup.BuildCommand(ctx, proto.AgentStartParams{
		RunID: "r-codex", EnvID: "e1", Backend: proto.BackendCodex, Workdir: "/tmp", Prompt: "hi", PermissionMode: PermissionFullAccess,
	})
	if err != nil {
		t.Fatalf("codex build failed: %v", err)
	}
	joined := strings.Join(cmdCodex.Args, " ")
	if !strings.Contains(joined, `approval_policy="never"`) || !strings.Contains(joined, `sandbox_mode="danger-full-access"`) {
		t.Fatalf("codex full_access flags missing: %v", cmdCodex.Args)
	}

	// Agy: read_only -> --mode plan; full_access -> --mode auto --dangerously-skip-permissions.
	cmdAgy, err := sup.BuildCommand(ctx, proto.AgentStartParams{
		RunID: "r-agy", EnvID: "e1", Backend: proto.BackendAgy, Workdir: "/tmp", Prompt: "hi", PermissionMode: PermissionFullAccess,
	})
	if err != nil {
		t.Fatalf("agy build failed: %v", err)
	}
	if !slices.Contains(cmdAgy.Args, "--mode") || !slices.Contains(cmdAgy.Args, "auto") || !slices.Contains(cmdAgy.Args, "--dangerously-skip-permissions") {
		t.Fatalf("agy full_access flags missing: %v", cmdAgy.Args)
	}

	// OpenCode: sets OPENCODE_PERMISSION env JSON without altering argv.
	cmdOC, err := sup.BuildCommand(ctx, proto.AgentStartParams{
		RunID: "r-oc", EnvID: "e1", Backend: proto.BackendOpencode, Workdir: "/tmp", Prompt: "hi", PermissionMode: PermissionReadOnly,
	})
	if err != nil {
		t.Fatalf("opencode build failed: %v", err)
	}
	foundPerm := false
	for _, kv := range cmdOC.Env {
		if kv == `OPENCODE_PERMISSION={"edit":"deny","bash":"deny","webfetch":"deny"}` {
			foundPerm = true
			break
		}
	}
	if !foundPerm {
		t.Fatalf("expected OPENCODE_PERMISSION read_only env on opencode cmd")
	}
}

func TestContainerSubscriptionRouteZeroManagedProfile(t *testing.T) {
	sup := NewSupervisor()
	ctx := context.Background()

	// 1. Claude Code inside --network none sandbox with subscription/claude-sonnet-4-6 and NO managed Profile.
	cmdClaude, err := sup.BuildCommand(ctx, proto.AgentStartParams{
		RunID: "r-sub-c", EnvID: "e1", Backend: proto.BackendClaudeCode,
		Workdir: "/workspace", ContainerID: "abc123def456",
		Model: "subscription/claude-sonnet-4-6", Prompt: "hello",
	})
	if err != nil {
		t.Fatalf("claude sandbox subscription build failed: %v", err)
	}
	joined := strings.Join(cmdClaude.Args, " ")
	if !strings.Contains(joined, "ANTHROPIC_BASE_URL=http://127.0.0.1:18080/_llm/__sub_claude-code") ||
		!strings.Contains(joined, "ANTHROPIC_API_KEY="+subscriptionPlaceholderKey) {
		t.Fatalf("expected container subscription proxy env, got: %v", cmdClaude.Args)
	}
	if !slices.Contains(cmdClaude.Args, "claude-sonnet-4-6") {
		t.Fatalf("expected stripped upstream model id, got: %v", cmdClaude.Args)
	}

	// 2. Codex inside --network none sandbox with __sub_codex__work/gpt-5.4.
	cmdCodex, err := sup.BuildCommand(ctx, proto.AgentStartParams{
		RunID: "r-sub-x", EnvID: "e1", Backend: proto.BackendCodex,
		Workdir: "/workspace", ContainerID: "abc123def456",
		Model: "__sub_codex__work/gpt-5.4", Prompt: "hello",
	})
	if err != nil {
		t.Fatalf("codex sandbox subscription build failed: %v", err)
	}
	joinedX := strings.Join(cmdCodex.Args, " ")
	if !strings.Contains(joinedX, "OPENAI_BASE_URL=http://127.0.0.1:18080/_llm/__sub_codex__work") ||
		!strings.Contains(joinedX, `model_provider="as_sub_codex"`) {
		t.Fatalf("expected codex subscription provider flags & proxy env, got: %v", cmdCodex.Args)
	}

	// 3. Agy inside sandbox rejects subscription/ fail-closed.
	if _, err := sup.BuildCommand(ctx, proto.AgentStartParams{
		RunID: "r-sub-a", EnvID: "e1", Backend: proto.BackendAgy,
		Workdir: "/workspace", ContainerID: "abc123def456",
		Model: "subscription/gemini-2.5-pro", Prompt: "hello",
	}); err == nil || !strings.Contains(err.Error(), "subscription-sandbox-unsupported") {
		t.Fatalf("expected subscription-sandbox-unsupported for agy, got %v", err)
	}
}
