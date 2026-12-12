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

func TestSandboxCreateRootfulAlignsHostIdentityAndFixesPermissions(t *testing.T) {
	t.Setenv("DOCKER_HOST", "")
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
			_, _, sub := parseGlobalFlags(args)
			switch sub {
			case "context":
				return "unix:///var/run/docker.sock\n", "", nil
			case "info":
				return "29.4.3|[name=seccomp,profile=builtin]", "", nil
			case "run":
				return "cid-rootful\n", "", nil
			default:
				return "", "unexpected", errors.New("unexpected")
			}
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
	if !strings.Contains(joined, "--user "+wantUser+" ") {
		t.Fatalf("expected --user %s, got: %s", wantUser, joined)
	}
	if !slices.Contains(runCall, "--read-only") {
		t.Fatalf("rootful container must also enforce --read-only (#58): %s", joined)
	}
	if !strings.Contains(joined, "--tmpfs /tmp:rw,nosuid,nodev,size=512m") {
		t.Fatalf("rootful container must bound /tmp tmpfs size (#58): %s", joined)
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
		{false, 0, 0, "10001:10001", 0o770, 0o750},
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
		{"10001:0", false, false},
		{"10001:10001", false, true},
		{"0:0", true, true},
	} {
		_, err := mgr.BuildCreateArgs(base, "/tmp/s/sandboxes/ws-u/agent-state", tc.user, tc.rootless)
		if (err == nil) != tc.wantOK {
			t.Errorf("BuildCreateArgs(user=%q, rootless=%t) err=%v; wantOK=%t", tc.user, tc.rootless, err, tc.wantOK)
		}
	}
}
