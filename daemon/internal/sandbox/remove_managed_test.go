package sandbox

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRemoveRefusesUnmanagedContainerWithoutCallingDockerRM(t *testing.T) {
	t.Setenv("DOCKER_HOST", "unix:///run/user/1000/docker.sock")
	rmCalled := false
	for _, labelOut := range []string{"|", "false|ws-1", "<no value>|ws-1"} {
		rmCalled = false
		runner := &fakeRunner{
			fn: func(args []string) (string, string, error) {
				_, _, sub := parseGlobalFlags(args)
				switch sub {
				case "inspect":
					return labelOut, "", nil
				case "rm":
					rmCalled = true
					return "", "", nil
				default:
					return "", "", nil
				}
			},
		}
		mgr := NewManager(t.TempDir(), t.TempDir(), t.TempDir(), runner)
		if _, err := mgr.Remove(context.Background(), "cid-unmanaged-1", true); err == nil || !strings.Contains(err.Error(), "container-not-managed") {
			t.Fatalf("labelOut=%q expected container-not-managed, got %v", labelOut, err)
		}
		if rmCalled {
			t.Fatalf("labelOut=%q docker rm must NOT be invoked for unmanaged container", labelOut)
		}
	}

	// Missing container returns Removed=true cleanly.
	missingRunner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			_, _, sub := parseGlobalFlags(args)
			if sub == "inspect" {
				return "", "Error: No such object: cid-gone", errors.New("exit 1")
			}
			return "", "", nil
		},
	}
	mgr := NewManager(t.TempDir(), t.TempDir(), t.TempDir(), missingRunner)
	res, err := mgr.Remove(context.Background(), "cid-gone", true)
	if err != nil || !res.Removed {
		t.Fatalf("expected missing container remove to succeed idempotently, got res=%+v err=%v", res, err)
	}
}

func TestProtectedPathsRejectsExternalListenUDSMount(t *testing.T) {
	base := t.TempDir()
	state := filepath.Join(base, "state")
	udsDir := filepath.Join(base, "custom-run")
	if err := os.MkdirAll(udsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	udsPath := filepath.Join(udsDir, "daemon.sock")
	if err := os.WriteFile(udsPath, []byte{}, 0o600); err != nil {
		t.Fatal(err)
	}
	mgr := NewManager(filepath.Join(state, "managed"), filepath.Join(state, "egress"), state, nil).
		WithInstallDir("").
		WithProtectedPaths(udsPath)
	agentState := filepath.Join(state, "sandboxes", "ws-1", "agent-state")
	if _, err := mgr.ValidateWorkspaceRoot(udsDir, agentState); !errors.Is(err, ErrUnsafeSandboxRoot) {
		t.Fatalf("expected ValidateWorkspaceRoot(%q) to reject parent dir containing protected --listen-uds, got %v", udsDir, err)
	}
}
