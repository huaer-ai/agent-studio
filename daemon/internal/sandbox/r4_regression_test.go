package sandbox

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestR4PrepareLiveCodexConfigRejectsNonRegularAndCreateChecksError(t *testing.T) {
	t.Setenv("DOCKER_HOST", "unix:///run/user/1000/docker.sock")

	// 1. Symlink at .live-config.toml MUST fail closed, and sandbox.Create MUST abort before docker run.
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	codexDir := filepath.Join(managed, "backends", "codex")
	if err := os.MkdirAll(codexDir, 0o700); err != nil {
		t.Fatal(err)
	}
	victim := filepath.Join(dir, "victim.txt")
	if err := os.WriteFile(victim, []byte("untouched\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victim, filepath.Join(codexDir, ".live-config.toml")); err != nil {
		t.Fatal(err)
	}
	if err := prepareLiveCodexConfig(managed, 0o700); err == nil || !strings.Contains(err.Error(), "unsafe-live-codex-config") {
		t.Fatalf("expected unsafe-live-codex-config for symlink, got: %v", err)
	}

	runner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			if _, _, sub := parseGlobalFlags(args); sub == "info" {
				return "29.4.3|[name=rootless]", "", nil
			}
			t.Fatalf("sandbox.Create must NOT invoke docker %v when prepareLiveCodexConfig fails", args)
			return "", "", errors.New("unexpected")
		},
	}
	mgr := NewManager(managed, filepath.Join(dir, "egress"), filepath.Join(dir, "state"), runner)
	if _, err := mgr.Create(context.Background(), proto.SandboxCreateParams{
		EnvID:         "ws-r4-live",
		WorkspaceRoot: "/srv/project",
		Image:         "ghcr.io/org/sandbox:latest",
	}); err == nil || !strings.Contains(err.Error(), "unsafe-live-codex-config") {
		t.Fatalf("expected sandbox.Create to propagate prepareLiveCodexConfig error, got: %v", err)
	}

	// 2. Directory at .live-config.toml MUST also fail closed.
	dir2 := t.TempDir()
	managed2 := filepath.Join(dir2, "managed")
	if err := os.MkdirAll(filepath.Join(managed2, "backends", "codex", ".live-config.toml"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := prepareLiveCodexConfig(managed2, 0o700); err == nil || !strings.Contains(err.Error(), "unsafe-live-codex-config") {
		t.Fatalf("expected unsafe-live-codex-config for directory, got: %v", err)
	}

	// 3. Fresh concurrent calls atomically link temp file and leave zero leftover .live-config.toml.tmp-* files.
	dir3 := t.TempDir()
	managed3 := filepath.Join(dir3, "managed")
	codexDir3 := filepath.Join(managed3, "backends", "codex")
	if err := os.MkdirAll(codexDir3, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(codexDir3, "config.toml"), []byte("model = \"atomic-v4\"\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := prepareLiveCodexConfig(managed3, 0o700); err != nil {
				t.Errorf("concurrent prepareLiveCodexConfig failed: %v", err)
			}
		}()
	}
	wg.Wait()
	got, err := os.ReadFile(filepath.Join(codexDir3, ".live-config.toml"))
	if err != nil || string(got) != "model = \"atomic-v4\"\n" {
		t.Fatalf("unexpected atomically linked .live-config.toml: %q err=%v", string(got), err)
	}
	entries, err := os.ReadDir(codexDir3)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".live-config.toml.tmp-") {
			t.Fatalf("leaked temp file in codexDir: %s", e.Name())
		}
	}
}

func TestR4SandboxRemoveReclaimsReadOnlyDirsWithoutFollowingSymlinks(t *testing.T) {
	t.Setenv("DOCKER_HOST", "unix:///run/user/1000/docker.sock")
	dir := t.TempDir()
	stateRoot := filepath.Join(dir, "state")
	envDir := filepath.Join(stateRoot, "sandboxes", "ws-ro-cache")
	modDir := filepath.Join(envDir, "agent-state", "go", "pkg", "mod")
	pkgDir := filepath.Join(modDir, "example.com@v1.0.0")
	if err := os.MkdirAll(pkgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	modFile := filepath.Join(pkgDir, "lib.go")
	if err := os.WriteFile(modFile, []byte("package lib\n"), 0o444); err != nil {
		t.Fatal(err)
	}

	// Host directory outside sandbox state with mode 0500 pointed to by a symlink inside agent-state.
	outsideDir := filepath.Join(dir, "host-outside-ro")
	if err := os.MkdirAll(outsideDir, 0o700); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(outsideDir, "keep.txt")
	if err := os.WriteFile(outsideFile, []byte("keep-me\n"), 0o444); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(outsideDir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(outsideDir, 0o700) })

	if err := os.Symlink(outsideDir, filepath.Join(envDir, "agent-state", "escape-link")); err != nil {
		t.Fatal(err)
	}
	// Make Go module cache directories read-only (0555/0500) like `go mod download`.
	if err := os.Chmod(pkgDir, 0o555); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(modDir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = os.Chmod(modDir, 0o700)
		_ = os.Chmod(pkgDir, 0o700)
	})

	runner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			_, _, sub := parseGlobalFlags(args)
			switch sub {
			case "inspect":
				return "true|ws-ro-cache\n", "", nil
			case "rm":
				return "cid-ro\n", "", nil
			case "ps":
				return "", "", nil
			default:
				return "", "unexpected", errors.New("unexpected")
			}
		},
	}
	mgr := NewManager(filepath.Join(dir, "managed"), filepath.Join(dir, "egress"), stateRoot, runner)
	res, err := mgr.Remove(context.Background(), "cid-ro", true)
	if err != nil || !res.Removed {
		t.Fatalf("Remove failed: res=%+v err=%v", res, err)
	}
	if _, err := os.Lstat(envDir); !os.IsNotExist(err) {
		t.Fatalf("expected sandbox state dir with 0555/0500 subdirs to be completely removed, stat err=%v", err)
	}
	// Symlink target outside sandbox MUST stay intact with its original 0500 mode!
	st, err := os.Lstat(outsideDir)
	if err != nil {
		t.Fatalf("outsideDir was removed through symlink: %v", err)
	}
	if st.Mode().Perm() != 0o500 {
		t.Fatalf("outsideDir mode was modified through symlink: got %o, want 0500", st.Mode().Perm())
	}
	if raw, err := os.ReadFile(outsideFile); err != nil || string(raw) != "keep-me\n" {
		t.Fatalf("outsideFile was damaged through symlink: %q err=%v", string(raw), err)
	}
}
