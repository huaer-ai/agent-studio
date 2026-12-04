package sandbox

import (
	"context"
	"errors"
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
	if !strings.Contains(joined, dir+"/egress:/run/agent-studio:rw") {
		t.Fatalf("expected egress UDS dir mount, got: %s", joined)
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

type fakeStdinRunner struct {
	fakeRunner
	stdinCalls []string
}

func (f *fakeStdinRunner) RunWithStdin(_ context.Context, stdin, name string, args ...string) (string, string, error) {
	f.calls = append(f.calls, append([]string{name}, args...))
	f.stdinCalls = append(f.stdinCalls, stdin)
	return f.fn(args)
}

func TestSandboxLabelsVolumeAndPrivateRegistryLogin(t *testing.T) {
	dir := t.TempDir()
	runner := &fakeStdinRunner{
		fakeRunner: fakeRunner{
			fn: func(args []string) (string, string, error) {
				switch args[0] {
				case "info":
					return "29.4.3|[name=rootless]", "", nil
				case "login":
					return "Login Succeeded\n", "", nil
				case "run":
					return "cid-priv\n", "", nil
				case "ps":
					return "cid-priv|ws-priv|running|owner-1|3\n", "", nil
				default:
					return "", "unexpected", errors.New("unexpected")
				}
			},
		},
	}
	mgr := NewManager(dir+"/managed", dir+"/egress", dir+"/state", runner)
	_, err := mgr.Create(context.Background(), proto.SandboxCreateParams{
		EnvID:           "ws-priv",
		Owner:           "owner-1",
		Generation:      3,
		WorkspaceVolume: "studio-vol-1",
		Image:           "registry.corp.internal/team/sandbox:v1",
		RegistryAuth:    &proto.RegistryAuth{Server: "registry.corp.internal", Username: "bot", Password: "secret-reg-password"},
	})
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	if len(runner.stdinCalls) != 1 || strings.TrimSpace(runner.stdinCalls[0]) != "secret-reg-password" {
		t.Fatalf("expected docker login password via stdin, got %+v", runner.stdinCalls)
	}
	runJoined := strings.Join(runner.calls[2], " ")
	if !strings.Contains(runJoined, "agent-studio.owner=owner-1") || !strings.Contains(runJoined, "agent-studio.generation=3") || !strings.Contains(runJoined, "studio-vol-1:/workspace:rw") {
		t.Fatalf("missing owner/generation labels or volume mount: %s", runJoined)
	}
	if strings.Contains(runJoined, "secret-reg-password") {
		t.Fatalf("registry password must NEVER appear in docker run args: %s", runJoined)
	}
	listRes, err := mgr.List(context.Background())
	if err != nil || len(listRes.Containers) != 1 || listRes.Containers[0].Owner != "owner-1" || listRes.Containers[0].Generation != 3 {
		t.Fatalf("unexpected list result: %+v err=%v", listRes, err)
	}
}
