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

func TestBuildCreateArgsAndCreateRejectUnsafeSandboxRoots(t *testing.T) {
	base := t.TempDir()
	customHome := filepath.Join(base, "users", "alice")
	t.Setenv("HOME", customHome)
	t.Setenv("DOCKER_HOST", "")

	stateParent := filepath.Join(base, "studio-state-wrap")
	stateRoot := filepath.Join(stateParent, "state")
	managedDir := filepath.Join(stateRoot, "managed")
	egressDir := filepath.Join(stateRoot, "egress")
	installParent := filepath.Join(base, "opt-daemon")
	installDir := filepath.Join(installParent, "bin")
	agentState := filepath.Join(stateRoot, "sandboxes", "ws-guard", "agent-state")

	projValid := filepath.Join(base, "projects", "app")
	homeProj := filepath.Join(customHome, "projects", "app")
	for _, d := range []string{customHome, stateRoot, managedDir, egressDir, installDir, projValid, homeProj} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatalf("MkdirAll(%q): %v", d, err)
		}
	}

	linkToHome := filepath.Join(base, "projects", "link-home")
	linkToEtc := filepath.Join(base, "projects", "link-etc")
	linkToState := filepath.Join(base, "projects", "link-state")
	linkToInstall := filepath.Join(base, "projects", "link-install")
	linkToValid := filepath.Join(base, "projects", "link-valid")
	for linkPath, target := range map[string]string{
		linkToHome:    customHome,
		linkToEtc:     "/etc",
		linkToState:   stateRoot,
		linkToInstall: installDir,
		linkToValid:   projValid,
	} {
		if err := os.Symlink(target, linkPath); err != nil {
			t.Fatalf("Symlink(%q -> %q): %v", linkPath, target, err)
		}
	}

	runCalls := 0
	runner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			_, _, sub := parseGlobalFlags(args)
			switch sub {
			case "context":
				return "unix:///run/user/1000/docker.sock\n", "", nil
			case "info":
				return "29.4.3|[name=rootless]", "", nil
			case "run":
				runCalls++
				return "cid-guard-1\n", "", nil
			default:
				return "", "unexpected", errors.New("unexpected")
			}
		},
	}

	mgr := NewManager(managedDir, egressDir, stateRoot, runner).WithInstallDir(installDir)

	rejected := []struct {
		name string
		root string
	}{
		{"filesystem root", "/"},
		{"top-level home", "/home"},
		{"named /home user root", "/home/alice"},
		{"env HOME root", customHome},
		{"/etc", "/etc"},
		{"/etc/systemd", "/etc/systemd"},
		{"/usr", "/usr"},
		{"/usr/local", "/usr/local"},
		{"/var", "/var"},
		{"/var/lib/docker", "/var/lib/docker"},
		{"/root", "/root"},
		{"/root/app", "/root/app"},
		{"/run", "/run"},
		{"/proc", "/proc"},
		{"/sys", "/sys"},
		{"/dev", "/dev"},
		{"/tmp", "/tmp"},
		{"stateRoot", stateRoot},
		{"stateRoot parent", stateParent},
		{"stateRoot child", filepath.Join(stateRoot, "sandboxes")},
		{"managedConfigDir", managedDir},
		{"managedConfigDir child", filepath.Join(managedDir, "backends")},
		{"egressSocketDir", egressDir},
		{"egressSocketDir child", filepath.Join(egressDir, "sub")},
		{"installDir", installDir},
		{"installDir parent", installParent},
		{"installDir child", filepath.Join(installDir, "sub")},
		{"dot-agent-studio", filepath.Join(customHome, ".agent-studio")},
		{"dot-agent-studio-daemon", filepath.Join(customHome, ".agent-studio-daemon", "managed")},
		{"symlink to HOME", linkToHome},
		{"symlink to /etc", linkToEtc},
		{"symlink to stateRoot", linkToState},
		{"symlink to installDir", linkToInstall},
		{"non-existent child under evil symlink", filepath.Join(linkToEtc, "nonexistent-sub")},
	}

	for _, tc := range rejected {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			params := proto.SandboxCreateParams{EnvID: "ws-guard", WorkspaceRoot: tc.root, Image: "img:1"}
			if _, err := mgr.BuildCreateArgs(params, agentState, "0:0", true); !errors.Is(err, ErrUnsafeSandboxRoot) {
				t.Fatalf("BuildCreateArgs(%q) err=%v; want ErrUnsafeSandboxRoot", tc.root, err)
			}
			beforeCalls := runCalls
			if _, err := mgr.Create(context.Background(), params); !errors.Is(err, ErrUnsafeSandboxRoot) {
				t.Fatalf("Create(%q) err=%v; want ErrUnsafeSandboxRoot", tc.root, err)
			}
			if runCalls != beforeCalls {
				t.Fatalf("docker run must NOT be invoked for unsafe root %q", tc.root)
			}
		})
	}

	allowed := []struct {
		name      string
		root      string
		wantMount string
	}{
		{"srv project", "/srv/project", "/srv/project:/workspace:rw"},
		{"home alice project", "/home/alice/projects/app", "/home/alice/projects/app:/workspace:rw"},
		{"env HOME project", homeProj, homeProj + ":/workspace:rw"},
		{"sibling of daemon state and install", projValid, projValid + ":/workspace:rw"},
		{"symlink to safe project resolves target", linkToValid, projValid + ":/workspace:rw"},
	}

	for _, tc := range allowed {
		t.Run("allow/"+tc.name, func(t *testing.T) {
			params := proto.SandboxCreateParams{EnvID: "ws-ok", WorkspaceRoot: tc.root, Image: "img:1"}
			args, err := mgr.BuildCreateArgs(params, agentState, "0:0", true)
			if err != nil {
				t.Fatalf("BuildCreateArgs(%q) unexpected error: %v", tc.root, err)
			}
			if !slices.Contains(args, tc.wantMount) {
				t.Fatalf("BuildCreateArgs(%q) expected mount %q in %v", tc.root, tc.wantMount, strings.Join(args, " "))
			}
		})
	}
}
