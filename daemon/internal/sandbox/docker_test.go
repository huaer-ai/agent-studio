package sandbox

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

type fakeRunner struct {
	calls [][]string
	fn    func(args []string) (string, string, error)
}

func (f *fakeRunner) Run(_ context.Context, name string, args ...string) (string, string, error) {
	f.calls = append(f.calls, append([]string{name}, args...))
	return f.fn(args)
}

func TestSandboxCreateEnforcesNetworkNoneAndReadOnlyManagedMounts(t *testing.T) {
	dir := t.TempDir()
	runner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			if args[0] == "info" {
				return "29.4.3|[name=rootless]", "", nil
			}
			if args[0] == "run" {
				return "cid-abc123\n", "", nil
			}
			if args[0] == "inspect" {
				return "true|running\n", "", nil
			}
			if args[0] == "rm" {
				return "cid-abc123\n", "", nil
			}
			return "", "unknown", errors.New("unknown")
		},
	}

	mgr := NewManager(dir+"/managed", dir+"/egress", dir+"/state", runner)
	res, err := mgr.Create(context.Background(), proto.SandboxCreateParams{
		EnvID:         "ws-1",
		WorkspaceRoot: "/srv/project",
		Image:         "ghcr.io/org/agent-sandbox:latest",
		CPUs:          4,
		MemoryMB:      4096,
		PIDsLimit:     512,
	})
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	if res.ContainerID != "cid-abc123" || res.NetworkMode != "none" || !res.Rootless {
		t.Fatalf("unexpected Create result: %+v", res)
	}

	runCall := runner.calls[1]
	joined := strings.Join(runCall, " ")
	if !strings.Contains(joined, "--network none") {
		t.Fatalf("expected mandatory --network none, got: %s", joined)
	}
	if !strings.Contains(joined, dir+"/managed:/etc/agent-studio/managed:ro") {
		t.Fatalf("expected read-only managed mount, got: %s", joined)
	}
	if !strings.Contains(joined, dir+"/egress:/run/agent-studio:ro") || !strings.Contains(joined, "--user 10001:0 ") {
		t.Fatalf("expected read-only egress mount and non-root user with rootless-mapped group, got: %s", joined)
	}
	for path, want := range map[string]os.FileMode{res.AgentStateDir: 0o770, filepath.Dir(res.AgentStateDir): 0o700} {
		st, err := os.Stat(path)
		if err != nil || st.Mode().Perm() != want {
			t.Fatalf("expected %s mode %o, got %v (%v)", path, want, st, err)
		}
	}
	if !slices.Contains(runCall, "no-new-privileges:true") || !slices.Contains(runCall, "ALL") {
		t.Fatalf("expected hardened container flags, got: %v", runCall)
	}
	if strings.Contains(joined, "sk-") || strings.Contains(joined, "API_KEY") || strings.Contains(joined, "TOKEN") {
		t.Fatalf("secrets must NEVER enter container args: %s", joined)
	}

	insp, err := mgr.Inspect(context.Background(), "cid-abc123")
	if err != nil || !insp.Exists || !insp.Running {
		t.Fatalf("unexpected inspect: %+v err=%v", insp, err)
	}
	rm, err := mgr.Remove(context.Background(), "cid-abc123", true)
	if err != nil || !rm.Removed {
		t.Fatalf("unexpected remove: %+v err=%v", rm, err)
	}
}

func TestBindIdentityNeverRunsAsRoot(t *testing.T) {
	for _, tc := range []struct {
		rootless bool
		uid, gid int
		user     string
		mode     os.FileMode
	}{
		{false, 1234, 2345, "1234:2345", 0o700},
		{false, 0, 0, "10001:0", 0o770},
		{true, 1234, 2345, "10001:0", 0o770},
	} {
		user, mode := bindIdentity(tc.rootless, tc.uid, tc.gid)
		if user != tc.user || mode != tc.mode {
			t.Errorf("bindIdentity(%t, %d, %d) = %s, %o; want %s, %o", tc.rootless, tc.uid, tc.gid, user, mode, tc.user, tc.mode)
		}
	}
}

func TestSandboxInspectDetectsExternallyDestroyedContainer(t *testing.T) {
	runner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			return "", "Error: No such object: dead-cid", errors.New("exit 1")
		},
	}
	mgr := NewManager("/tmp/m", "/tmp/e", "/tmp/s", runner)
	insp, err := mgr.Inspect(context.Background(), "dead-cid")
	if err != nil {
		t.Fatalf("Inspect missing container must not error, got: %v", err)
	}
	if insp.Exists || insp.Running || insp.Status != "missing" {
		t.Fatalf("expected missing container, got: %+v", insp)
	}
}

func TestSandboxListParsesManagedContainerLabels(t *testing.T) {
	runner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			if args[0] == "ps" {
				return "cid-1|ws-alpha|running\ncid-2|ws-beta|exited\n", "", nil
			}
			return "", "unexpected", errors.New("unexpected")
		},
	}
	mgr := NewManager("/tmp/m", "/tmp/e", "/tmp/s", runner)
	res, err := mgr.List(context.Background())
	if err != nil {
		t.Fatalf("List failed: %v", err)
	}
	if len(res.Containers) != 2 {
		t.Fatalf("expected 2 containers, got %+v", res.Containers)
	}
	if res.Containers[0].EnvID != "ws-alpha" || !res.Containers[0].Running || res.Containers[1].EnvID != "ws-beta" || res.Containers[1].Running {
		t.Fatalf("unexpected containers parsed: %+v", res.Containers)
	}
}
