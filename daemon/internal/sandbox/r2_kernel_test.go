package sandbox

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestParseInspectOutputHandlesIPv6RegistryImage(t *testing.T) {
	line := `true|running|true|ws-ipv6|false||[::1]:5000/sandbox:v1|[{"Type":"bind","Source":"/srv/proj","Destination":"/workspace","RW":true}]`
	meta, ok := parseInspectOutput(line)
	if !ok {
		t.Fatal("expected parseInspectOutput to succeed for IPv6 image")
	}
	if meta.image != "[::1]:5000/sandbox:v1" {
		t.Fatalf("unexpected image: %q", meta.image)
	}
	if meta.mountsJSON != `[{"Type":"bind","Source":"/srv/proj","Destination":"/workspace","RW":true}]` {
		t.Fatalf("unexpected mountsJSON: %q", meta.mountsJSON)
	}
}

func TestRemoveEnvPreservesStateWhenAnotherContainerUsesEnv(t *testing.T) {
	t.Setenv("DOCKER_HOST", "unix:///run/user/1000/docker.sock")
	dir := t.TempDir()
	stateRoot := filepath.Join(dir, "state")
	envDir := filepath.Join(stateRoot, "sandboxes", "ws-rebuilt")
	if err := os.MkdirAll(envDir, 0o700); err != nil {
		t.Fatal(err)
	}
	previewRemoved := false
	runner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			_, _, sub := parseGlobalFlags(args)
			switch sub {
			case "inspect":
				return "true|ws-rebuilt\n", "", nil
			case "rm":
				return "cid-old\n", "", nil
			case "ps":
				return "cid-new\n", "", nil
			default:
				return "", "", nil
			}
		},
	}
	mgr := NewManager(filepath.Join(dir, "managed"), filepath.Join(dir, "egress"), stateRoot, runner).
		WithPreviewHooks(nil, func(string) { previewRemoved = true })
	if _, err := mgr.RemoveEnv(context.Background(), "cid-old", "ws-rebuilt", true); err != nil {
		t.Fatalf("RemoveEnv failed: %v", err)
	}
	if previewRemoved {
		t.Fatal("RemoveEnv must not tear down preview socket while cid-new is still active")
	}
	if _, err := os.Stat(envDir); err != nil {
		t.Fatalf("RemoveEnv must preserve env state dir while cid-new is active: %v", err)
	}
}
