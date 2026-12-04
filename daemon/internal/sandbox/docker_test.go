package sandbox

import (
	"context"
	"encoding/base64"
	"encoding/json"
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

func TestSandboxRejectsWorkspaceVolumeFailClosed(t *testing.T) {
	dir := t.TempDir()
	runner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			if args[0] == "info" {
				return "29.4.3|[name=rootless]", "", nil
			}
			t.Fatalf("unexpected docker call after workspace_volume rejection: %v", args)
			return "", "", errors.New("unexpected")
		},
	}
	mgr := NewManager(dir+"/managed", dir+"/egress", dir+"/state", runner)
	_, err := mgr.Create(context.Background(), proto.SandboxCreateParams{
		EnvID:           "ws-vol",
		WorkspaceRoot:   "/srv/project",
		WorkspaceVolume: "studio-vol-1",
		Image:           "ghcr.io/org/agent-sandbox:latest",
	})
	if err == nil || !strings.Contains(err.Error(), "unsupported-workspace-volume") {
		t.Fatalf("expected unsupported-workspace-volume error, got: %v", err)
	}
}

func TestSandboxLabelsAndEphemeralRegistryAuthPreservesHostConfig(t *testing.T) {
	dir := t.TempDir()
	hostDockerCfgDir := filepath.Join(dir, "host-docker-config")
	if err := os.MkdirAll(hostDockerCfgDir, 0o700); err != nil {
		t.Fatalf("mkdir host docker config: %v", err)
	}
	hostCfgPath := filepath.Join(hostDockerCfgDir, "config.json")
	originalHostCfg := `{"auths":{"registry.corp.internal":{"auth":"b3JpZ2luYWw6YWNjb3VudA=="}},"credsStore":"secretservice"}`
	if err := os.WriteFile(hostCfgPath, []byte(originalHostCfg), 0o600); err != nil {
		t.Fatalf("write host docker config: %v", err)
	}
	t.Setenv("DOCKER_CONFIG", hostDockerCfgDir)

	var seenCfgDirs []string
	failRun := false
	runner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			if args[0] == "info" {
				return "29.4.3|[name=rootless]", "", nil
			}
			if args[0] == "login" || slices.Contains(args, "login") {
				t.Fatalf("must NOT invoke persistent docker login: %v", args)
			}
			if args[0] == "--config" && len(args) >= 3 && args[2] == "run" {
				cfgDir := args[1]
				seenCfgDirs = append(seenCfgDirs, cfgDir)
				if cfgDir == hostDockerCfgDir {
					t.Fatalf("must not use host DOCKER_CONFIG dir: %s", cfgDir)
				}
				raw, err := os.ReadFile(filepath.Join(cfgDir, "config.json"))
				if err != nil {
					t.Fatalf("read ephemeral config.json during docker run: %v", err)
				}
				var parsed map[string]any
				if err := json.Unmarshal(raw, &parsed); err != nil {
					t.Fatalf("unmarshal ephemeral config.json: %v", err)
				}
				if _, hasStore := parsed["credsStore"]; hasStore {
					t.Fatalf("ephemeral config must not set credsStore: %s", string(raw))
				}
				wantAuth := base64.StdEncoding.EncodeToString([]byte("bot:secret-reg-password"))
				auths, _ := parsed["auths"].(map[string]any)
				entry, _ := auths["registry.corp.internal"].(map[string]any)
				if entry["auth"] != wantAuth {
					t.Fatalf("unexpected ephemeral auth entry: %s", string(raw))
				}
				if failRun {
					return "", "pull access denied", errors.New("exit 125")
				}
				return "cid-priv\n", "", nil
			}
			if args[0] == "ps" {
				return "cid-priv|ws-priv|running|owner-1|3\n", "", nil
			}
			return "", "unexpected", errors.New("unexpected")
		},
	}

	mgr := NewManager(dir+"/managed", dir+"/egress", dir+"/state", runner)
	params := proto.SandboxCreateParams{
		EnvID:         "ws-priv",
		Owner:         "owner-1",
		Generation:    3,
		WorkspaceRoot: "/srv/project",
		Image:         "registry.corp.internal/team/sandbox:v1",
		RegistryAuth:  &proto.RegistryAuth{Server: "registry.corp.internal", Username: "bot", Password: "secret-reg-password"},
	}

	// 1. Success path: ephemeral config used for run, removed immediately after, host config untouched.
	if _, err := mgr.Create(context.Background(), params); err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	runJoined := strings.Join(runner.calls[1], " ")
	if !strings.Contains(runJoined, "agent-studio.owner=owner-1") || !strings.Contains(runJoined, "agent-studio.generation=3") || !strings.Contains(runJoined, "/srv/project:/workspace:rw") {
		t.Fatalf("missing owner/generation labels or bind mount: %s", runJoined)
	}
	if strings.Contains(runJoined, "secret-reg-password") {
		t.Fatalf("registry password must NEVER appear in docker run args: %s", runJoined)
	}
	if len(seenCfgDirs) != 1 {
		t.Fatalf("expected 1 ephemeral config dir, got %v", seenCfgDirs)
	}
	if _, err := os.Stat(seenCfgDirs[0]); !os.IsNotExist(err) {
		t.Fatalf("ephemeral auth dir must be removed after Create success: %v", err)
	}
	afterSuccess, _ := os.ReadFile(hostCfgPath)
	if string(afterSuccess) != originalHostCfg {
		t.Fatalf("host DOCKER_CONFIG mutated on success: %s", string(afterSuccess))
	}

	// 2. Failure path: docker run fails -> ephemeral config STILL removed, host config untouched.
	failRun = true
	if _, err := mgr.Create(context.Background(), params); err == nil {
		t.Fatalf("expected Create failure when docker run fails")
	}
	if len(seenCfgDirs) != 2 {
		t.Fatalf("expected 2 ephemeral config dirs, got %v", seenCfgDirs)
	}
	if _, err := os.Stat(seenCfgDirs[1]); !os.IsNotExist(err) {
		t.Fatalf("ephemeral auth dir must be removed after Create failure: %v", err)
	}
	afterFailure, _ := os.ReadFile(hostCfgPath)
	if string(afterFailure) != originalHostCfg {
		t.Fatalf("host DOCKER_CONFIG mutated on failure: %s", string(afterFailure))
	}

	listRes, err := mgr.List(context.Background())
	if err != nil || len(listRes.Containers) != 1 || listRes.Containers[0].Owner != "owner-1" || listRes.Containers[0].Generation != 3 {
		t.Fatalf("unexpected list result: %+v err=%v", listRes, err)
	}
}
