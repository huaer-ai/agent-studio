package sandbox

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// A sandbox root may not overlap per-user credential or start-up folders (for example ~/.ssh or the
// systemd user units in ~/.config), nor a token file kept outside the daemon state dir.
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
