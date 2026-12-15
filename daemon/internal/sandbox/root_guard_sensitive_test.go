package sandbox

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestSandboxBackendHomes(t *testing.T) {
	base := t.TempDir()
	home := filepath.Join(base, "users", "alice")
	dsh := filepath.Join(base, "central", "custom-home")
	codex := filepath.Join(base, "codex-data")
	t.Setenv("HOME", home)
	t.Setenv("DSH_HOME", filepath.Join(base, "other-home"))
	t.Setenv("CODEX_HOME", codex)
	for _, dir := range []string{home, dsh, codex} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	alias := filepath.Join(base, "alias")
	if err := os.Symlink(dsh, alias); err != nil {
		t.Fatal(err)
	}
	claude := filepath.Join(base, "settings")
	if err := os.Mkdir(claude, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(claude, filepath.Join(home, ".claude")); err != nil {
		t.Fatal(err)
	}
	mgr := NewManager("", "", filepath.Join(base, "state"), nil).WithInstallDir("")
	params := proto.SandboxCreateParams{EnvID: "guard", Image: "img:1", GuardDshHome: dsh}
	rejected := []string{filepath.Dir(dsh)}
	for _, dir := range []string{
		claude, filepath.Join(home, ".claude"), filepath.Join(home, ".codex"), filepath.Join(home, ".dsh"),
		"/home/other/.claude", "/Users/other/.codex", dsh, alias, codex, os.Getenv("DSH_HOME"),
	} {
		rejected = append(rejected, dir, filepath.Join(dir, "not-created", "project"))
	}
	for _, root := range rejected {
		params.WorkspaceRoot = root
		_, err := mgr.BuildCreateArgs(params, "", "0:0", true)
		if !errors.Is(err, ErrUnsafeSandboxRoot) || !strings.Contains(err.Error(), "credential") {
			t.Errorf("%s: expected a credential-specific rejection, got %v", root, err)
		}
	}
	for _, root := range []string{filepath.Join(home, ".codex-demo"), filepath.Join(home, "project", ".claude"), filepath.Join(filepath.Dir(dsh), "not-created", "project")} {
		params.WorkspaceRoot = root
		args, err := mgr.BuildCreateArgs(params, "", "0:0", true)
		if err != nil || strings.Contains(strings.Join(args, " "), dsh) {
			t.Errorf("%s: wanted a project mount without the central path: %v %v", root, args, err)
		}
	}
}

func TestValidateWorkspaceRootRefusesHomeCredentialDirsAndTokenFile(t *testing.T) {
	base := t.TempDir()
	home := filepath.Join(base, "users", "alice")
	t.Setenv("HOME", home)
	state := filepath.Join(base, "state")
	secrets := filepath.Join(base, "secrets")
	for _, d := range []string{filepath.Join(home, ".ssh"), filepath.Join(home, "projects", "app"), state, secrets} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	token := filepath.Join(secrets, "host.token")
	if err := os.WriteFile(token, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	m := NewManager(filepath.Join(state, "managed"), filepath.Join(state, "egress"), state, nil).WithInstallDir("").WithProtectedPaths(token)
	agentState := filepath.Join(state, "sandboxes", "ws-1", "agent-state")

	for _, root := range []string{
		filepath.Join(home, ".ssh"),
		filepath.Join(home, ".config"),
		filepath.Join(home, ".config", "systemd", "user"),
		filepath.Join(home, ".local", "share"),
		filepath.Join(home, ".docker"),
		secrets,
	} {
		if _, err := m.ValidateWorkspaceRoot(root, agentState); !errors.Is(err, ErrUnsafeSandboxRoot) {
			t.Errorf("%s: expected unsafe-sandbox-root, got %v", root, err)
		}
	}
	if _, err := m.ValidateWorkspaceRoot(filepath.Join(home, "projects", "app"), agentState); err != nil {
		t.Fatalf("ordinary project folder must stay allowed: %v", err)
	}
}
