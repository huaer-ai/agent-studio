package sandbox

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
)

func TestSandboxContainerIDValidationAndManagedLabelGuard_N2(t *testing.T) {
	t.Setenv("DOCKER_HOST", "")
	dir := t.TempDir()

	// 1. Invalid / flag-like container IDs are rejected before calling docker at all.
	runner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			return "", "", errors.New("docker must not be called for invalid container_id")
		},
	}
	mgr := NewManager(dir+"/managed", dir+"/egress", dir+"/state", runner)
	for _, bad := range []string{"", "   ", "--privileged", "-f", "abc/def", "cid with space"} {
		if _, err := mgr.Start(context.Background(), bad); err == nil || !strings.Contains(err.Error(), "invalid-container-id") {
			t.Fatalf("Start(%q) expected invalid-container-id, got %v", bad, err)
		}
		if _, err := mgr.Inspect(context.Background(), bad); err == nil || !strings.Contains(err.Error(), "invalid-container-id") {
			t.Fatalf("Inspect(%q) expected invalid-container-id, got %v", bad, err)
		}
		if _, err := mgr.Remove(context.Background(), bad, true); err == nil || !strings.Contains(err.Error(), "invalid-container-id") {
			t.Fatalf("Remove(%q) expected invalid-container-id, got %v", bad, err)
		}
	}
	if len(runner.calls) != 0 {
		t.Fatalf("expected zero docker calls for invalid IDs, got %v", runner.calls)
	}

	// 2. Start refuses unmanaged container (agent-studio.managed != true) without invoking docker start.
	unmanagedRunner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			_, _, sub := parseGlobalFlags(args)
			switch sub {
			case "context":
				return "unix:///var/run/docker.sock\n", "", nil
			case "info":
				return "29.4.3|[]", "", nil
			case "inspect":
				return "\n", "", nil
			default:
				return "", "unexpected subcmd: " + sub, errors.New("unexpected")
			}
		},
	}
	mgr2 := NewManager(dir+"/managed", dir+"/egress", dir+"/state", unmanagedRunner)
	if _, err := mgr2.Start(context.Background(), "cid-unmanaged"); err == nil || !strings.Contains(err.Error(), "container-not-managed") {
		t.Fatalf("expected container-not-managed error, got %v", err)
	}
	for _, call := range unmanagedRunner.calls {
		if _, _, sub := parseGlobalFlags(call[1:]); sub == "start" {
			t.Fatalf("docker start must NOT run on unmanaged container: %v", call)
		}
	}

	// 3. Start succeeds on managed container, passing `--` before containerID.
	inspectStep := 0
	managedRunner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			_, _, sub := parseGlobalFlags(args)
			switch sub {
			case "context":
				return "unix:///var/run/docker.sock\n", "", nil
			case "info":
				return "29.4.3|[]", "", nil
			case "inspect":
				if !slices.Contains(args, "--") {
					t.Errorf("expected `--` separator in inspect args: %v", args)
				}
				inspectStep++
				if inspectStep == 1 {
					return `false|exited|true|[{"Type":"bind","Source":"/srv/project","Destination":"/workspace"}]`, "", nil
				}
				return `true|running|true|[{"Type":"bind","Source":"/srv/project","Destination":"/workspace"}]`, "", nil
			case "start":
				if !slices.Contains(args, "--") {
					t.Errorf("expected `--` separator in start args: %v", args)
				}
				return "cid-managed\n", "", nil
			default:
				return "", "unexpected", errors.New("unexpected")
			}
		},
	}
	mgr3 := NewManager(dir+"/managed", dir+"/egress", dir+"/state", managedRunner)
	res, err := mgr3.Start(context.Background(), "cid-managed")
	if err != nil {
		t.Fatalf("Start managed failed: %v", err)
	}
	if !res.Exists || !res.Running || res.ContainerID != "cid-managed" {
		t.Fatalf("unexpected Start result: %+v", res)
	}
}
