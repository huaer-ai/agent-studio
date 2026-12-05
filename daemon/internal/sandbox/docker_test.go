package sandbox

import (
	"context"
	"errors"
	"fmt"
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
	for path, want := range map[string]os.FileMode{
		res.AgentStateDir:                   0o700,
		filepath.Dir(res.AgentStateDir):     0o700,
		dir + "/managed":                    0o700,
		dir + "/egress":                     0o700,
		filepath.Join(identityDir, "passwd"): 0o444,
		filepath.Join(identityDir, "group"):  0o444,
	} {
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

func TestSandboxCreateRootfulAlignsHostIdentityAndFixesPermissions(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	egressDir := filepath.Join(dir, "egress")
	stateRoot := filepath.Join(dir, "state")
	existingState := filepath.Join(stateRoot, "sandboxes", "ws-rf", "agent-state")
	// Pre-create with overly broad / wrong modes to verify explicit Chmod overrides umask and pre-existing perms.
	for _, p := range []string{managed, egressDir, existingState} {
		if err := os.MkdirAll(p, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(p, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	runner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			if args[0] == "info" {
				return "29.4.3|[name=seccomp,profile=builtin]", "", nil
			}
			if args[0] == "run" {
				return "cid-rootful\n", "", nil
			}
			return "", "unexpected", errors.New("unexpected")
		},
	}

	mgr := NewManager(managed, egressDir, stateRoot, runner)
	res, err := mgr.Create(context.Background(), proto.SandboxCreateParams{
		EnvID:         "ws-rf",
		WorkspaceRoot: "/srv/project",
		Image:         "ghcr.io/org/agent-sandbox:latest",
	})
	if err != nil {
		t.Fatalf("rootful Create failed: %v", err)
	}
	if res.Rootless {
		t.Fatalf("expected rootless=false, got %+v", res)
	}

	wantUser, wantStateMode, wantSharedMode := bindIdentity(false, os.Geteuid(), os.Getegid())
	runCall := runner.calls[1]
	joined := strings.Join(runCall, " ")
	if !strings.Contains(joined, "--user "+wantUser+" ") {
		t.Fatalf("expected --user %s, got: %s", wantUser, joined)
	}
	if slices.Contains(runCall, "--read-only") {
		t.Fatalf("rootful non-root container should not force --read-only: %s", joined)
	}
	if !strings.Contains(joined, "-e USER=agent") || !strings.Contains(joined, "-e LOGNAME=agent") {
		t.Fatalf("expected USER/LOGNAME=agent env vars, got: %s", joined)
	}

	for path, want := range map[string]os.FileMode{
		res.AgentStateDir: wantStateMode,
		managed:           wantSharedMode,
		egressDir:         wantSharedMode,
	} {
		st, err := os.Stat(path)
		if err != nil || st.Mode().Perm() != want {
			t.Fatalf("expected %s mode %o after Create, got %v (%v)", path, want, st, err)
		}
	}

	identityDir := filepath.Join(filepath.Dir(res.AgentStateDir), "identity")
	passwdBytes, err := os.ReadFile(filepath.Join(identityDir, "passwd"))
	if err != nil {
		t.Fatalf("read synthesized passwd failed: %v", err)
	}
	wantUID, wantGID, _ := parseContainerUser(wantUser, false)
	wantLine := fmt.Sprintf("agent:x:%d:%d:", wantUID, wantGID)
	if !strings.Contains(string(passwdBytes), wantLine) {
		t.Fatalf("synthesized passwd missing %q:\n%s", wantLine, string(passwdBytes))
	}
}

func TestIdentityFilesRebuildAfterInterruptedWrite(t *testing.T) {
	dir := t.TempDir()
	if err := writeContainerIdentityFiles(dir, 1001, 1002); err != nil {
		t.Fatal(err)
	}
	// An older daemon stopped after chmod but before rename. Rebuilding must
	// not reopen those files, even if the daemon has permission to do so.
	for _, name := range []string{"passwd.tmp", "group.tmp"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("interrupted"), 0o444); err != nil {
			t.Fatal(err)
		}
	}
	if err := writeContainerIdentityFiles(dir, 2001, 2002); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{"passwd": "agent:x:2001:2002:", "group": "agent:x:2002:"} {
		path := filepath.Join(dir, name)
		body, err := os.ReadFile(path)
		if err != nil || !strings.Contains(string(body), want) {
			t.Fatalf("rebuilt %s: want %q in %q, err=%v", name, want, body, err)
		}
		st, err := os.Stat(path)
		if err != nil || st.Mode().Perm() != 0o444 {
			t.Fatalf("rebuilt %s: want mode 0444, got %v, err=%v", name, st, err)
		}
		stale, err := os.ReadFile(path + ".tmp")
		if err != nil || string(stale) != "interrupted" {
			t.Fatalf("rebuild touched preexisting %s.tmp: got %q, err=%v", name, stale, err)
		}
	}
}

func TestIdentityFilesCleanUpAfterRenameFailure(t *testing.T) {
	dir := t.TempDir()
	// A directory cannot be replaced by a regular file, even when running as root.
	for _, name := range []string{"passwd", "group"} {
		if err := os.Mkdir(filepath.Join(dir, name), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := writeContainerIdentityFiles(dir, 1001, 1002); err == nil {
		t.Fatal("expected rename to fail")
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 2 {
		t.Fatalf("expected only original directories after failed rename, got %v, err=%v", entries, err)
	}
}

func TestBindIdentityMapping(t *testing.T) {
	for _, tc := range []struct {
		rootless   bool
		uid, gid   int
		user       string
		stateMode  os.FileMode
		sharedMode os.FileMode
	}{
		{false, 1234, 2345, "1234:2345", 0o700, 0o700},
		{false, 0, 0, "10001:0", 0o770, 0o750},
		{true, 1234, 2345, "0:0", 0o700, 0o700},
	} {
		user, stateMode, sharedMode := bindIdentity(tc.rootless, tc.uid, tc.gid)
		if user != tc.user || stateMode != tc.stateMode || sharedMode != tc.sharedMode {
			t.Errorf("bindIdentity(%t, %d, %d) = (%s, %o, %o); want (%s, %o, %o)",
				tc.rootless, tc.uid, tc.gid, user, stateMode, sharedMode, tc.user, tc.stateMode, tc.sharedMode)
		}
	}
}

func TestBuildCreateArgsValidatesUserParameter(t *testing.T) {
	mgr := NewManager("/tmp/m", "/tmp/e", "/tmp/s", nil)
	base := proto.SandboxCreateParams{EnvID: "ws-u", WorkspaceRoot: "/srv/proj", Image: "img:1"}

	for _, tc := range []struct {
		user     string
		rootless bool
		wantOK   bool
	}{
		{"", false, false},
		{"root", false, false},
		{"agent", false, false},
		{"1000", false, false},
		{"-1:1000", false, false},
		{"0:0", false, false},
		{"0:1000", false, false},
		{"0:1000", true, false},
		{"1000:1000", false, true},
		{"10001:0", false, true},
		{"0:0", true, true},
	} {
		_, err := mgr.BuildCreateArgs(base, "/tmp/s/sandboxes/ws-u/agent-state", tc.user, tc.rootless)
		if (err == nil) != tc.wantOK {
			t.Errorf("BuildCreateArgs(user=%q, rootless=%t) err=%v; wantOK=%t", tc.user, tc.rootless, err, tc.wantOK)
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
