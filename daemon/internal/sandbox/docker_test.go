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

func parseGlobalFlags(args []string) (host, cfgDir, subcmd string) {
	i := 0
	for i < len(args) {
		if args[i] == "-H" && i+1 < len(args) {
			host = args[i+1]
			i += 2
			continue
		}
		if args[i] == "--config" && i+1 < len(args) {
			cfgDir = args[i+1]
			i += 2
			continue
		}
		return host, cfgDir, args[i]
	}
	return host, cfgDir, ""
}

func TestSandboxCreateEnforcesNetworkNoneAndReadOnlyManagedMounts(t *testing.T) {
	t.Setenv("DOCKER_HOST", "")
	dir := t.TempDir()
	runner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			_, _, sub := parseGlobalFlags(args)
			switch sub {
			case "context":
				return "unix:///run/user/1000/docker.sock\n", "", nil
			case "info":
				return "29.4.3|[name=rootless]", "", nil
			case "run":
				return "cid-abc123\n", "", nil
			case "inspect":
				return `true|running|true|[{"Type":"bind","Source":"/srv/project","Destination":"/workspace"}]`, "", nil
			case "rm":
				return "cid-abc123\n", "", nil
			default:
				return "", "unknown", errors.New("unknown")
			}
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

	var runCall []string
	for _, c := range runner.calls {
		if _, _, sub := parseGlobalFlags(c[1:]); sub == "run" {
			runCall = c
		}
	}
	if len(runCall) == 0 {
		t.Fatalf("expected docker run call, got %v", runner.calls)
	}
	joined := strings.Join(runCall, " ")
	if !strings.Contains(joined, "-H unix:///run/user/1000/docker.sock") {
		t.Fatalf("expected pinned rootless engine endpoint, got: %s", joined)
	}
	if !strings.Contains(joined, "--network none") {
		t.Fatalf("expected mandatory --network none, got: %s", joined)
	}
	if !strings.Contains(joined, dir+"/managed:/etc/agent-studio/managed:ro") {
		t.Fatalf("expected read-only managed mount, got: %s", joined)
	}
	if !strings.Contains(joined, dir+"/egress:/run/agent-studio:ro") || !strings.Contains(joined, "--user 0:0 ") {
		t.Fatalf("expected read-only egress mount and rootless userns-mapped 0:0 identity, got: %s", joined)
	}
	if !slices.Contains(runCall, "--read-only") || !strings.Contains(joined, "--tmpfs /tmp:rw,nosuid,nodev") {
		t.Fatalf("expected rootless --read-only rootfs with /tmp tmpfs, got: %s", joined)
	}
	identityDir := filepath.Join(filepath.Dir(res.AgentStateDir), "identity")
	if !strings.Contains(joined, identityDir+"/passwd:/etc/passwd:ro") || !strings.Contains(joined, identityDir+"/group:/etc/group:ro") {
		t.Fatalf("expected synthesized read-only /etc/passwd and /etc/group mounts, got: %s", joined)
	}
	codexStateDir := filepath.Join(filepath.Dir(res.AgentStateDir), "codex-state")
	for path, want := range map[string]os.FileMode{
		res.AgentStateDir:                           0o700,
		filepath.Join(res.AgentStateDir, ".codex"):  0o700,
		codexStateDir:                               0o700,
		filepath.Dir(res.AgentStateDir):             0o700,
		dir + "/managed":                            0o700,
		dir + "/egress":                             0o700,
		filepath.Join(identityDir, "passwd"):        0o444,
		filepath.Join(identityDir, "group"):         0o444,
	} {
		st, err := os.Stat(path)
		if err != nil || st.Mode().Perm() != want {
			t.Fatalf("expected %s mode %o, got %v (%v)", path, want, st, err)
		}
	}
	codexMount := filepath.Join(codexStateDir, "config.toml")
	if st, err := os.Lstat(codexMount); err != nil || !st.Mode().IsRegular() || st.Size() != 0 || st.Mode().Perm() != 0o444 {
		t.Fatalf("expected 0-byte 0444 regular-file RO bind-mount target at codex-state/config.toml, got %v (%v)", st, err)
	}
	codexDirMountArg := codexStateDir + ":/var/lib/agent-studio/state/.codex:rw"
	codexFileMountArg := filepath.Join(dir, "managed", "backends", "codex", ".live-config.toml") + ":/var/lib/agent-studio/state/.codex/config.toml:ro"
	dirIdx := strings.Index(joined, codexDirMountArg)
	fileIdx := strings.Index(joined, codexFileMountArg)
	if dirIdx < 0 || fileIdx < 0 || dirIdx >= fileIdx {
		t.Fatalf("expected .codex mountpoint (%s) BEFORE config.toml:ro mount (%s), got: %s", codexDirMountArg, codexFileMountArg, joined)
	}
	if err := mgr.EnsureCodexConfig(context.Background(), "ws-1"); err != nil {
		t.Fatalf("EnsureCodexConfig on newly created RO-mounted sandbox failed: %v", err)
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

	// Transient Docker errors (daemon restart, socket unavailable, timeout) MUST return error (never false missing!).
	for _, tc := range []struct{ name, stderr string }{
		{"daemon-down", "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"},
		{"timeout", "context deadline exceeded"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			errRunner := &fakeRunner{fn: func(args []string) (string, string, error) { return "", tc.stderr, errors.New("exit 1") }}
			m := NewManager("/tmp/m", "/tmp/e", "/tmp/s", errRunner)
			if _, err := m.Inspect(context.Background(), "live-cid"); err == nil || !strings.Contains(err.Error(), "docker-inspect-failed") {
				t.Fatalf("expected docker-inspect-failed error for %s, got %v", tc.name, err)
			}
		})
	}
}

func TestEnsureCodexConfigRefusesSymlinkAttackInsideWritableStateDir(t *testing.T) {
	tmp := t.TempDir()
	victimDir := filepath.Join(tmp, "host-victim")
	if err := os.MkdirAll(victimDir, 0o700); err != nil {
		t.Fatal(err)
	}
	victimFile := filepath.Join(victimDir, "config.toml")
	if err := os.WriteFile(victimFile, []byte("HOST_VICTIM_UNTOUCHED\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	stateRoot := filepath.Join(tmp, "state")
	agentStateDir := filepath.Join(stateRoot, "sandboxes", "ws-evil", "agent-state")
	if err := os.MkdirAll(agentStateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// Malicious container process replaces .codex with a symlink to an arbitrary host directory!
	if err := os.Symlink(victimDir, filepath.Join(agentStateDir, ".codex")); err != nil {
		t.Fatal(err)
	}

	okDocker := &fakeRunner{fn: func(args []string) (string, string, error) {
		if _, _, sub := parseGlobalFlags(args); sub == "info" {
			return `{"ServerVersion":"27.0.0","SecurityOptions":["name=rootless"]}`, "", nil
		}
		return "", "unexpected", errors.New("unexpected")
	}}
	mgr := NewManager(filepath.Join(tmp, "managed"), filepath.Join(tmp, "egress"), stateRoot, okDocker)
	if err := mgr.EnsureCodexConfig(context.Background(), "ws-evil"); err == nil || !strings.Contains(err.Error(), "unsafe-sandbox-codex-dir") {
		t.Fatalf("expected EnsureCodexConfig to refuse symlinked .codex dir, got: %v", err)
	}
	if got, _ := os.ReadFile(victimFile); string(got) != "HOST_VICTIM_UNTOUCHED\n" {
		t.Fatalf("host victim file was modified through symlink: %q", string(got))
	}

	// Hostile regular file at .codex/config.toml must also fail closed without clobbering.
	agentStateDir2 := filepath.Join(stateRoot, "sandboxes", "ws-evil2", "agent-state")
	if err := os.MkdirAll(filepath.Join(agentStateDir2, ".codex"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(agentStateDir2, ".codex", "config.toml"), []byte("user-file"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := mgr.EnsureCodexConfig(context.Background(), "ws-evil2"); err == nil || !strings.Contains(err.Error(), "unsafe-sandbox-codex-config") {
		t.Fatalf("expected EnsureCodexConfig to fail closed on non-symlink config.toml, got: %v", err)
	}

	// Failed Docker probe MUST fail closed without assuming rootful mode or chmodding agent-state.
	downMgr := NewManager(filepath.Join(tmp, "managed"), filepath.Join(tmp, "egress"), stateRoot, &fakeRunner{
		fn: func([]string) (string, string, error) { return "", "daemon down", errors.New("exit 1") },
	})
	downState := filepath.Join(stateRoot, "sandboxes", "ws-down", "agent-state")
	if err := os.MkdirAll(downState, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := downMgr.EnsureCodexConfig(context.Background(), "ws-down"); err == nil || !strings.Contains(err.Error(), "docker-unavailable") {
		t.Fatalf("expected docker-unavailable when probe fails, got: %v", err)
	}
	if fi, err := os.Stat(downState); err != nil || fi.Mode().Perm() != 0o700 {
		t.Fatalf("failed probe must not chmod agent-state to 0777: mode=%v err=%v", fi.Mode().Perm(), err)
	}
}

func TestSandboxListParsesManagedContainerLabels(t *testing.T) {
	t.Setenv("DOCKER_HOST", "unix:///run/user/1000/docker.sock")
	runner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			if _, _, sub := parseGlobalFlags(args); sub == "ps" {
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
	t.Setenv("DOCKER_HOST", "unix:///run/user/1000/docker.sock")
	dir := t.TempDir()
	runner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			if _, _, sub := parseGlobalFlags(args); sub == "info" {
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

func TestSandboxLabelsAndEphemeralRegistryAuthPreservesHostConfigAndPinnedEngine(t *testing.T) {
	t.Setenv("DOCKER_HOST", "")
	const rootlessEndpoint = "unix:///run/user/1000/docker.sock"
	dir := t.TempDir()
	hostDockerCfgDir := filepath.Join(dir, "host-docker-config")
	if err := os.MkdirAll(hostDockerCfgDir, 0o700); err != nil {
		t.Fatalf("mkdir host docker config: %v", err)
	}
	hostCfgPath := filepath.Join(hostDockerCfgDir, "config.json")
	originalHostCfg := `{"auths":{"registry.corp.internal:443":{"auth":"b3JpZ2luYWw6YWNjb3VudA=="}},"credsStore":"secretservice","currentContext":"rootless"}`
	if err := os.WriteFile(hostCfgPath, []byte(originalHostCfg), 0o600); err != nil {
		t.Fatalf("write host docker config: %v", err)
	}
	t.Setenv("DOCKER_CONFIG", hostDockerCfgDir)

	var seenCfgDirs []string
	var seenRunCalls [][]string
	failRun := false
	runner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			host, cfgDir, sub := parseGlobalFlags(args)
			if sub == "context" {
				if cfgDir != "" {
					t.Fatalf("context inspect must use host config, not ephemeral --config: %v", args)
				}
				return rootlessEndpoint + "\n", "", nil
			}
			if host != rootlessEndpoint {
				t.Fatalf("expected every docker command (%s) to pin -H %s, got args=%v", sub, rootlessEndpoint, args)
			}
			if sub == "info" {
				return "29.4.3|[name=rootless]", "", nil
			}
			if sub == "login" || slices.Contains(args, "login") {
				t.Fatalf("must NOT invoke persistent docker login: %v", args)
			}
			if sub == "run" {
				if cfgDir == "" || cfgDir == hostDockerCfgDir {
					t.Fatalf("expected isolated ephemeral --config dir, got %q", cfgDir)
				}
				seenCfgDirs = append(seenCfgDirs, cfgDir)
				seenRunCalls = append(seenRunCalls, append([]string{"docker"}, args...))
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
				entry, _ := auths["registry.corp.internal:443"].(map[string]any)
				if entry["auth"] != wantAuth {
					t.Fatalf("expected exact non-Hub lookup key registry.corp.internal:443 in ephemeral auths: %s", string(raw))
				}
				if failRun {
					return "", "pull access denied", errors.New("exit 125")
				}
				return "cid-priv\n", "", nil
			}
			if sub == "ps" {
				return "cid-priv|ws-priv|running|owner-1|3\n", "", nil
			}
			if sub == "inspect" {
				return `true|running|true|[{"Type":"bind","Source":"/srv/project","Destination":"/workspace"}]`, "", nil
			}
			if sub == "rm" {
				return "cid-priv\n", "", nil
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
		Image:         "registry.corp.internal:443/team/sandbox:v1",
		RegistryAuth:  &proto.RegistryAuth{Server: "registry.corp.internal:443", Username: "bot", Password: "secret-reg-password"},
	}

	// 1. Success path: pinned rootless endpoint + ephemeral config removed + host config untouched.
	res, err := mgr.Create(context.Background(), params)
	if err != nil || !res.Rootless {
		t.Fatalf("Create failed: res=%+v err=%v", res, err)
	}
	runJoined := strings.Join(seenRunCalls[0], " ")
	if !strings.Contains(runJoined, "agent-studio.owner=owner-1") || !strings.Contains(runJoined, "agent-studio.generation=3") || !strings.Contains(runJoined, "/srv/project:/workspace:rw") {
		t.Fatalf("missing owner/generation labels or bind mount: %s", runJoined)
	}
	if strings.Contains(runJoined, "secret-reg-password") {
		t.Fatalf("registry password must NEVER appear in docker run args: %s", runJoined)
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

	// 3. List, Inspect, Remove ALL reuse the exact same pinned rootless engine endpoint.
	listRes, err := mgr.List(context.Background())
	if err != nil || len(listRes.Containers) != 1 || listRes.Containers[0].Owner != "owner-1" || listRes.Containers[0].Generation != 3 {
		t.Fatalf("unexpected list result: %+v err=%v", listRes, err)
	}
	if insp, err := mgr.Inspect(context.Background(), "cid-priv"); err != nil || !insp.Exists {
		t.Fatalf("unexpected inspect: %+v err=%v", insp, err)
	}
	if rm, err := mgr.Remove(context.Background(), "cid-priv", true); err != nil || !rm.Removed {
		t.Fatalf("unexpected remove: %+v err=%v", rm, err)
	}
}

func TestSandboxRefusesIsolatedRegistryAuthWhenEngineEndpointUnresolved(t *testing.T) {
	t.Setenv("DOCKER_HOST", "")
	dir := t.TempDir()
	runner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			_, _, sub := parseGlobalFlags(args)
			switch sub {
			case "context":
				return "", "unknown command: context", errors.New("exit 1")
			case "info":
				return "29.4.3|[name=rootless]", "", nil
			default:
				t.Fatalf("must NOT call docker %s when engine endpoint cannot be pinned", sub)
				return "", "", errors.New("unexpected")
			}
		},
	}
	mgr := NewManager(dir+"/managed", dir+"/egress", dir+"/state", runner)
	_, err := mgr.Create(context.Background(), proto.SandboxCreateParams{
		EnvID:         "ws-noctx",
		WorkspaceRoot: "/srv/project",
		Image:         "registry.corp.internal/team/sandbox:v1",
		RegistryAuth:  &proto.RegistryAuth{Server: "registry.corp.internal", Username: "bot", Password: "pw"},
	})
	if err == nil || !strings.Contains(err.Error(), "pinned docker host endpoint") {
		t.Fatalf("expected fail-closed error when docker endpoint cannot be pinned, got: %v", err)
	}
}
