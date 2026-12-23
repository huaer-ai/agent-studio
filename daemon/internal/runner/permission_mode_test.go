package runner

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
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
	// Custom Argv validates PermissionMode and rejects read_only fail-closed; M8 harness rejects read_only.
	if _, err := sup.BuildCommand(ctx, proto.AgentStartParams{
		RunID: "r-argv-bad", EnvID: "e1", Backend: proto.BackendClaudeCode, Workdir: "/tmp", Argv: []string{"echo", "hi"}, PermissionMode: "yolo",
	}); err == nil || !strings.Contains(err.Error(), "invalid-permission-mode") {
		t.Fatalf("expected invalid-permission-mode on custom argv, got %v", err)
	}
	if _, err := sup.BuildCommand(ctx, proto.AgentStartParams{
		RunID: "r-argv-ro", EnvID: "e1", Backend: proto.BackendClaudeCode, Workdir: "/tmp", Argv: []string{"echo", "hi"}, PermissionMode: PermissionReadOnly,
	}); err == nil || !strings.Contains(err.Error(), "permission-mode-unsupported") {
		t.Fatalf("expected permission-mode-unsupported on custom argv read_only, got %v", err)
	}
	if _, err := sup.BuildCommand(ctx, proto.AgentStartParams{
		RunID: "r-h-ro", EnvID: "e1", Backend: "harness:demo", Workdir: "/tmp", Prompt: "hi", PermissionMode: PermissionReadOnly,
		Harness: &proto.HarnessSpec{ID: "demo", Protocol: proto.HarnessProtocolNDJSON, Executable: "demo"},
	}); err == nil || !strings.Contains(err.Error(), "permission-mode-unsupported") {
		t.Fatalf("expected permission-mode-unsupported on harness read_only, got %v", err)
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
	cmdCodexOneShot, err := sup.BuildCommand(ctx, proto.AgentStartParams{
		RunID: "r-codex-ae1", EnvID: "e1", Backend: proto.BackendCodex, Workdir: "/tmp", Prompt: "hi", PermissionMode: PermissionAutoEdit,
	})
	if err != nil || !strings.Contains(strings.Join(cmdCodexOneShot.Args, " "), `approval_policy="never"`) || !strings.Contains(strings.Join(cmdCodexOneShot.Args, " "), `sandbox_mode="workspace-write"`) {
		t.Fatalf("expected non-stalling workspace-write for one-shot codex auto_edit, err=%v args=%v", err, cmdCodexOneShot)
	}
	cmdCodexApp, err := sup.BuildCommand(ctx, proto.AgentStartParams{
		RunID: "r-codex-ae2", EnvID: "e1", Backend: proto.BackendCodex, Workdir: "/tmp", PermissionMode: PermissionAutoEdit,
	})
	if err != nil || !strings.Contains(strings.Join(cmdCodexApp.Args, " "), `approval_policy="on-request"`) {
		t.Fatalf("expected on-request for interactive codex app-server auto_edit, err=%v args=%v", err, cmdCodexApp)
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
	cmdOCOneShot, err := sup.BuildCommand(ctx, proto.AgentStartParams{
		RunID: "r-oc-ae1", EnvID: "e1", Backend: proto.BackendOpencode, Workdir: "/tmp", Prompt: "hi", PermissionMode: PermissionAutoEdit,
	})
	if err != nil || !slices.Contains(cmdOCOneShot.Env, `OPENCODE_PERMISSION={"edit":"allow","bash":"allow"}`) {
		t.Fatalf("expected one-shot opencode auto_edit allow bash, err=%v", err)
	}
	cmdOCInteractive, err := sup.BuildCommand(ctx, proto.AgentStartParams{
		RunID: "r-oc-ae2", EnvID: "e1", Backend: proto.BackendOpencode, Workdir: "/tmp", PermissionMode: PermissionAutoEdit,
	})
	if err != nil || !slices.Contains(cmdOCInteractive.Env, `OPENCODE_PERMISSION={"edit":"allow","bash":"ask"}`) {
		t.Fatalf("expected interactive opencode auto_edit ask bash, err=%v", err)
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

	// 3. Agy inside sandbox without synced short-lived token fails closed with subscription-auth-missing:agy.
	if _, err := sup.BuildCommand(ctx, proto.AgentStartParams{
		RunID: "r-sub-a", EnvID: "e1", Backend: proto.BackendAgy,
		Workdir: "/workspace", ContainerID: "abc123def456",
		Model: "subscription/gemini-2.5-pro", Prompt: "hello",
	}); err == nil || !strings.Contains(err.Error(), "subscription-auth-missing:agy") {
		t.Fatalf("expected subscription-auth-missing:agy for agy, got %v", err)
	}
}

func TestBareHostSubscriptionSkipsManagedAPIKeyOverride(t *testing.T) {
	stateDir := t.TempDir()
	managedDir := filepath.Join(stateDir, "managed")
	codexCfgDir := filepath.Join(managedDir, "backends", "codex")
	if err := os.MkdirAll(codexCfgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(codexCfgDir, "config.toml"), []byte("[model_providers.agent_studio_openai]\n"), 0o600)
	_ = os.WriteFile(filepath.Join(managedDir, "models.json"), []byte(`{"openai":{"api":"openai-responses","baseURL":"http://127.0.0.1:18080/_llm/openai"}}`), 0o600)
	managedAuth := filepath.Join(stateDir, "auth", "codex", "work")
	if err := os.MkdirAll(managedAuth, 0o700); err != nil {
		t.Fatal(err)
	}
	sup := NewSupervisor().WithManagedDir(managedDir).WithHostGateway(func() (string, string) { return "http://127.0.0.1:19999", "tok" })
	ctx := context.Background()

	cmd1, err := sup.BuildCommand(ctx, proto.AgentStartParams{
		RunID: "r-bare-sub1", EnvID: "e1", Backend: proto.BackendCodex, Workdir: "/tmp", Model: "__sub_codex__work/gpt-5.4", Prompt: "hi",
	})
	if err != nil {
		t.Fatalf("bare-host codex sub build failed: %v", err)
	}
	if strings.Contains(strings.Join(cmd1.Args, " "), "model_provider=") {
		t.Fatalf("bare-host subscription must not inject managed model_provider: %v", cmd1.Args)
	}
	if !slices.Contains(cmd1.Env, "CODEX_HOME="+managedAuth) {
		t.Fatalf("expected CODEX_HOME=%s in env", managedAuth)
	}

	cmd2, err := sup.BuildCommand(ctx, proto.AgentStartParams{
		RunID: "r-bare-sub2", EnvID: "e1", Backend: proto.BackendCodex, Workdir: "/tmp", Model: "subscription/gpt-5.4", Prompt: "hi",
	})
	if err != nil {
		t.Fatalf("bare-host ambient codex sub build failed: %v", err)
	}
	for _, kv := range cmd2.Env {
		if strings.HasPrefix(kv, "CODEX_HOME=") && strings.Contains(kv, "runtime/codex-home") {
			t.Fatalf("bare-host ambient subscription clobbered CODEX_HOME: %s", kv)
		}
	}
}

func TestAgySandboxShortLivedTokenAndBareHostClusterSub(t *testing.T) {
	stateDir := t.TempDir()
	managedDir := filepath.Join(stateDir, "managed")
	s := syncer.New(managedDir)
	exp := time.Now().Add(45 * time.Minute).Unix()
	if err := s.SyncSubscriptionTokens(map[string]proto.SubscriptionTokenProjection{
		"agy": {AccessToken: "ya29.sb-fresh", ExpiresAt: exp, Email: "dev@example.com"},
	}); err != nil {
		t.Fatalf("SyncSubscriptionTokens failed: %v", err)
	}

	var setupCalledEnv string
	sup := NewSupervisor().
		WithManagedDir(managedDir).
		WithHostGateway(func() (string, string) { return "http://127.0.0.1:19999", "loop-tok" }).
		WithSandboxAgySetup(func(_ context.Context, envID string) error { setupCalledEnv = envID; return nil }).
		WithSubTokenCheck(func(route string) bool { return route == "__sub_claude-code" || route == "__sub_codex" })

	// 1. Sandbox agy succeeds with fresh projected token and invokes sandboxAgySetup.
	cmdSb, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		RunID: "r-agy-sb", EnvID: "env-agy-1", Backend: proto.BackendAgy,
		Workdir: "/workspace", ContainerID: "abc123def456",
		Model: "subscription/gemini-helium-medium", Prompt: "hi",
	})
	if err != nil {
		t.Fatalf("sandbox agy build failed: %v", err)
	}
	if setupCalledEnv != "env-agy-1" {
		t.Fatalf("expected sandboxAgySetup(env-agy-1), got %q", setupCalledEnv)
	}
	if !slices.Contains(cmdSb.Args, "gemini-helium-medium") {
		t.Fatalf("expected stripped agy model id, got %v", cmdSb.Args)
	}

	// 2. Expired projected agy token fails closed.
	_ = s.SyncSubscriptionTokens(map[string]proto.SubscriptionTokenProjection{
		"agy": {AccessToken: "ya29.sb-old", ExpiresAt: time.Now().Add(-5 * time.Minute).Unix()},
	})
	if _, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		RunID: "r-agy-exp", EnvID: "env-agy-1", Backend: proto.BackendAgy,
		Workdir: "/workspace", ContainerID: "abc123def456",
		Model: "subscription/gemini-helium-medium", Prompt: "hi",
	}); err == nil || !strings.Contains(err.Error(), "subscription-token-expired:agy") {
		t.Fatalf("expected subscription-token-expired:agy, got %v", err)
	}

	// 3. Bare-host agy uses isolated runtime/agy-home when fresh projected token exists.
	_ = s.SyncSubscriptionTokens(map[string]proto.SubscriptionTokenProjection{
		"agy": {AccessToken: "ya29.bare-fresh", ExpiresAt: exp},
	})
	cmdBareAgy, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		RunID: "r-agy-bare", EnvID: "e1", Backend: proto.BackendAgy,
		Workdir: "/tmp", Model: "subscription/gemini-helium-medium", Prompt: "hi",
	})
	if err != nil {
		t.Fatalf("bare-host agy build failed: %v", err)
	}
	wantHome := "HOME=" + filepath.Join(stateDir, "runtime", "agy-home")
	if !slices.Contains(cmdBareAgy.Env, wantHome) {
		t.Fatalf("expected %s in bare-host agy env", wantHome)
	}

	// 4. Bare-host cluster-pushed Claude & Codex route through host loopback gateway (zero refresh_token on worker).
	cmdBareCodex, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		RunID: "r-codex-cluster", EnvID: "e1", Backend: proto.BackendCodex,
		Workdir: "/tmp", Model: "subscription/gpt-5.4", Prompt: "hi",
	})
	if err != nil {
		t.Fatalf("bare-host cluster codex failed: %v", err)
	}
	if !strings.Contains(strings.Join(cmdBareCodex.Args, " "), "http://127.0.0.1:19999/_llm/__sub_codex") || !slices.Contains(cmdBareCodex.Env, "OPENAI_API_KEY=loop-tok") {
		t.Fatalf("expected bare-host cluster codex loopback routing, args=%v", cmdBareCodex.Args)
	}
}
