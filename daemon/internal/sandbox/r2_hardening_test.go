package sandbox

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestR2BuildCreateArgsRejectsUnsafeImageNames(t *testing.T) {
	tmp := t.TempDir()
	ws := filepath.Join(tmp, "ws")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	m := NewManager(filepath.Join(tmp, "managed"), filepath.Join(tmp, "egress"), filepath.Join(tmp, "state"), nil)
	for _, img := range []string{"", "   ", "--privileged", "-v", "img name", "img\x00bad"} {
		_, err := m.BuildCreateArgs(proto.SandboxCreateParams{
			EnvID:         "env-img",
			WorkspaceRoot: ws,
			Image:         img,
		}, filepath.Join(tmp, "state", "sandboxes", "env-img", "agent-state"), "1000:1000", false)
		if err == nil {
			t.Fatalf("expected BuildCreateArgs to reject unsafe image %q", img)
		}
	}
}

func TestR2PrepareCodexMountpointNoFollowRejectsSymlinkedCodexDir(t *testing.T) {
	tmp := t.TempDir()
	stateDir := filepath.Join(tmp, "agent-state")
	outside := filepath.Join(tmp, "outside")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(stateDir, ".codex")); err != nil {
		t.Fatal(err)
	}
	if err := prepareCodexMountpointNoFollow(stateDir, 0o700, 0, 0); err == nil || !strings.Contains(err.Error(), "unsafe-sandbox-codex-dir") {
		t.Fatalf("expected symlinked .codex dir to fail closed, got: %v", err)
	}
}

func TestR2BuildMultiarchScriptGuardsRegistryPortAndInvalidMode(t *testing.T) {
	script := filepath.Join("..", "..", "sandbox", "build-multiarch.sh")
	cases := [][]string{
		{"localhost:5000/org/agent-studio-sandbox", "--push"},
		{"localhost:5000/org/agent-studio-sandbox:", "--push"},
		{"localhost:5000/org/agent-studio-sandbox:latest", "--push"},
		{"localhost:5000/org/agent-studio-sandbox:local", "--push"},
		{"ghcr.io/org/agent-studio-sandbox:v0.5", "--typo"},
	}
	for _, args := range cases {
		cmd := exec.Command("bash", append([]string{script}, args...)...)
		out, err := cmd.CombinedOutput()
		if err == nil {
			t.Fatalf("build-multiarch.sh %v unexpectedly succeeded: %s", args, string(out))
		}
		var exitErr *exec.ExitError
		if !strings.Contains(err.Error(), "exit status 2") && (exitErr == nil) {
			t.Fatalf("build-multiarch.sh %v failed with unexpected error: %v (%s)", args, err, string(out))
		}
	}
}
