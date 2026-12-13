package sandbox

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

// #83: a sandbox workspace root must never expose /, a home directory, system directories,
// or the daemon's own state, managed config, egress socket, token file or binary.
func TestCheckWorkspaceRootRefusesRiskyHostFolders(t *testing.T) {
	base := t.TempDir()
	home := filepath.Join(base, "home", "alice")
	state := filepath.Join(base, "daemon-state")
	tokenDir := filepath.Join(base, "secrets")
	for _, d := range []string{filepath.Join(home, "projects", "app"), filepath.Join(home, ".ssh"), state, tokenDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	tokenFile := filepath.Join(tokenDir, "host.token")
	if err := os.WriteFile(tokenFile, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(base, "innocent-looking")
	if err := os.Symlink(state, link); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	m := NewManager(filepath.Join(state, "managed"), filepath.Join(state, "egress"), state, nil).WithProtectedPaths(tokenFile)

	refused := map[string]string{
		"filesystem root":        "/",
		"home parent":            "/home",
		"another user's home":    "/home/bob",
		"daemon user's home":     home,
		"ssh dir":                filepath.Join(home, ".ssh"),
		"systemd user units":     filepath.Join(home, ".config", "systemd", "user"),
		"bootstrap install dir":  filepath.Join(home, ".agent-studio"),
		"etc subtree":            "/etc/nginx",
		"usr subtree":            "/usr/local/src/app",
		"run subtree":            "/run/user/1000",
		"var root":               "/var",
		"daemon state dir":       state,
		"inside daemon state":    filepath.Join(state, "sandboxes", "ws-1"),
		"parent of daemon state": base,
		"managed config dir":     filepath.Join(state, "managed"),
		"token file folder":      tokenDir,
		"symlink to state":       link,
		"new dir under symlink":  filepath.Join(link, "not-yet-created"),
		"proc":                   "/proc",
	}
	for name, root := range refused {
		err := m.CheckWorkspaceRoot(root)
		if err == nil || !strings.HasPrefix(err.Error(), UnsafeSandboxRootCode+":") {
			t.Errorf("%s (%s): expected %s, got %v", name, root, UnsafeSandboxRootCode, err)
		}
	}

	allowed := []string{
		filepath.Join(home, "projects", "app"),
		filepath.Join(home, "projects", "not-yet-created"),
		"/srv/project",
		"/opt/app",
		"/home/bob/projects/app",
	}
	for _, root := range allowed {
		if err := m.CheckWorkspaceRoot(root); err != nil {
			t.Errorf("%s: expected ordinary project folder to be allowed, got %v", root, err)
		}
	}
}

func TestBuildCreateArgsRefusesUnsafeWorkspaceRoot(t *testing.T) {
	state := t.TempDir()
	m := NewManager(filepath.Join(state, "managed"), filepath.Join(state, "egress"), state, nil)
	for _, root := range []string{"/", "/etc", state} {
		_, err := m.BuildCreateArgs(proto.SandboxCreateParams{EnvID: "ws-a", WorkspaceRoot: root, Image: "img:1"}, filepath.Join(state, "sandboxes", "ws-a", "agent-state"), "0:0", true)
		if err == nil || !strings.HasPrefix(err.Error(), UnsafeSandboxRootCode+":") {
			t.Errorf("root %q: expected %s, got %v", root, UnsafeSandboxRootCode, err)
		}
	}
	if _, err := m.BuildCreateArgs(proto.SandboxCreateParams{EnvID: "ws-a", WorkspaceRoot: "/srv/project", Image: "img:1"}, filepath.Join(state, "sandboxes", "ws-a", "agent-state"), "0:0", true); err != nil {
		t.Fatalf("ordinary project root must still build: %v", err)
	}
}
