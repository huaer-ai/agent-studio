package sandbox

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestR3CodexMountpointSeparateDirAndSentinelVerification(t *testing.T) {
	t.Setenv("DOCKER_HOST", "unix:///run/user/1000/docker.sock")
	dir := t.TempDir()
	runner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			_, _, sub := parseGlobalFlags(args)
			switch sub {
			case "info":
				return "29.4.3|[name=rootless]", "", nil
			case "run":
				return "cid-r3-codex\n", "", nil
			default:
				return "", "unexpected", errors.New("unexpected")
			}
		},
	}
	mgr := NewManager(filepath.Join(dir, "managed"), filepath.Join(dir, "egress"), filepath.Join(dir, "state"), runner)
	res, err := mgr.Create(context.Background(), proto.SandboxCreateParams{
		EnvID:         "ws-r3",
		WorkspaceRoot: "/srv/project",
		Image:         "ghcr.io/org/sandbox:latest",
	})
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	envRoot := filepath.Dir(res.AgentStateDir)
	codexStateDir := filepath.Join(envRoot, codexStateDirName)
	stubPath := filepath.Join(codexStateDir, "config.toml")

	// Freshly created v2 sentinel passes verification.
	if err := mgr.EnsureCodexConfig(context.Background(), "ws-r3"); err != nil {
		t.Fatalf("EnsureCodexConfig failed on clean v2 sandbox: %v", err)
	}

	// Replacing stub with a different inode (even 0-byte 0444!) fails closed due to sentinel inode check.
	// Create the replacement before unlinking stubPath so ext4 cannot immediately reuse the freed inode.
	altPath := filepath.Join(codexStateDir, "config.toml.new")
	if err := os.WriteFile(altPath, nil, 0o444); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(altPath, stubPath); err != nil {
		t.Fatal(err)
	}
	if err := mgr.EnsureCodexConfig(context.Background(), "ws-r3"); err == nil || !strings.Contains(err.Error(), "unsafe-sandbox-codex-config") {
		t.Fatalf("expected inode mismatch rejection after replacing stub, got: %v", err)
	}

	// Legacy v1 ("1\n") sentinel: 0-byte 0444 stub passes, but non-empty or writable tampered stub fails closed!
	legacyRoot := filepath.Join(dir, "state", "sandboxes", "ws-legacy")
	legacyCodexDir := filepath.Join(legacyRoot, "agent-state", ".codex")
	if err := os.MkdirAll(legacyCodexDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacyRoot, codexROMountSentinel), []byte("1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	legacyStub := filepath.Join(legacyCodexDir, "config.toml")
	if err := os.WriteFile(legacyStub, nil, 0o444); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(legacyStub, 0o444); err != nil {
		t.Fatal(err)
	}
	if err := mgr.EnsureCodexConfig(context.Background(), "ws-legacy"); err != nil {
		t.Fatalf("expected clean legacy v1 stub to pass, got: %v", err)
	}
	if err := os.Chmod(legacyStub, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := mgr.EnsureCodexConfig(context.Background(), "ws-legacy"); err == nil || !strings.Contains(err.Error(), "unsafe-sandbox-codex-config") {
		t.Fatalf("expected writable legacy stub to fail closed, got: %v", err)
	}
	if err := os.WriteFile(legacyStub, []byte("evil = true\n"), 0o444); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(legacyStub, 0o444); err != nil {
		t.Fatal(err)
	}
	if err := mgr.EnsureCodexConfig(context.Background(), "ws-legacy"); err == nil || !strings.Contains(err.Error(), "unsafe-sandbox-codex-config") {
		t.Fatalf("expected non-empty legacy stub to fail closed, got: %v", err)
	}
}

func TestR3CodexMountpointRejectsFIFOWithoutBlocking(t *testing.T) {
	dir := t.TempDir()
	envRoot := filepath.Join(dir, "state", "sandboxes", "ws-fifo")
	agentState := filepath.Join(envRoot, "agent-state")
	codexState := filepath.Join(envRoot, codexStateDirName)
	if err := os.MkdirAll(filepath.Join(agentState, ".codex"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(codexState, 0o700); err != nil {
		t.Fatal(err)
	}
	fifoPath := filepath.Join(codexState, "config.toml")
	if err := syscall.Mkfifo(fifoPath, 0o600); err != nil {
		t.Fatalf("Mkfifo failed: %v", err)
	}

	assertFastFail := func(name string, fn func() error) {
		t.Helper()
		done := make(chan error, 1)
		go func() { done <- fn() }()
		select {
		case err := <-done:
			if err == nil || !strings.Contains(err.Error(), "unsafe-sandbox-codex-config") {
				t.Fatalf("%s: expected unsafe-sandbox-codex-config on FIFO, got: %v", name, err)
			}
		case <-time.After(1 * time.Second):
			t.Fatalf("%s blocked on FIFO at config.toml (missing O_NONBLOCK)", name)
		}
	}

	assertFastFail("prepareCodexMountpointNoFollow", func() error {
		return prepareCodexMountpointNoFollow(agentState, 0o700, 0, 0)
	})
	assertFastFail("verifyCodexMountpointNoFollow(codex-state)", func() error {
		return verifyCodexMountpointNoFollow(agentState, 0o700)
	})

	// Also verify legacy agent-state/.codex/config.toml FIFO does not block.
	legacyFIFO := filepath.Join(agentState, ".codex", "config.toml")
	if err := syscall.Mkfifo(legacyFIFO, 0o600); err != nil {
		t.Fatalf("legacy Mkfifo failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(envRoot, codexROMountSentinel), []byte("1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	assertFastFail("verifyCodexMountpointNoFollow(legacy)", func() error {
		return verifyCodexMountpointNoFollow(agentState, 0o700)
	})
}

func TestR3SandboxListPreventsCSVLabelSpoofingAndPreservesOwnerCommas(t *testing.T) {
	t.Setenv("DOCKER_HOST", "unix:///run/user/1000/docker.sock")
	var seenArgs []string
	runner := &fakeRunner{
		fn: func(args []string) (string, string, error) {
			seenArgs = append([]string(nil), args...)
			if _, _, sub := parseGlobalFlags(args); sub == "ps" {
				// Simulate Docker evaluating the per-label JSON template on a container whose
				// owner contains commas and whose image OCI labels attempted CSV spoofing.
				return `{"id":"cid-safe","state":"running","env_id":"ws-real","owner":"org,alice","generation":"7","Labels":"org.opencontainers.image.description=x,agent-studio.env_id=victim,agent-studio.owner=victim,agent-studio.generation=99"}` + "\n", "", nil
			}
			return "", "unexpected", errors.New("unexpected")
		},
	}
	mgr := NewManager(t.TempDir(), t.TempDir(), t.TempDir(), runner)
	res, err := mgr.List(context.Background())
	if err != nil {
		t.Fatalf("List failed: %v", err)
	}
	if !slices.Contains(seenArgs, sandboxListFormat) {
		t.Fatalf("expected per-label JSON format template %q in docker ps args, got: %v", sandboxListFormat, seenArgs)
	}
	if len(res.Containers) != 1 {
		t.Fatalf("expected 1 container, got %+v", res.Containers)
	}
	c := res.Containers[0]
	if c.ContainerID != "cid-safe" || c.EnvID != "ws-real" || c.Owner != "org,alice" || c.Generation != 7 || !c.Running {
		t.Fatalf("CSV spoofing or comma truncation corrupted List entry: %+v", c)
	}

	// BuildCreateArgs must also permit commas in owner labels cleanly.
	args, err := mgr.BuildCreateArgs(proto.SandboxCreateParams{
		EnvID:         "ws-comma",
		Owner:         "org,alice",
		Generation:    2,
		WorkspaceRoot: "/srv/project",
		Image:         "img:1",
	}, filepath.Join(t.TempDir(), "agent-state"), "0:0", true)
	if err != nil {
		t.Fatalf("BuildCreateArgs failed for comma owner: %v", err)
	}
	if !slices.Contains(args, "agent-studio.owner=org,alice") {
		t.Fatalf("expected owner label with comma preserved, got: %v", args)
	}
}

func TestR3PrepareLiveCodexConfigAtomicExclusiveDoesNotClobber(t *testing.T) {
	managedDir := filepath.Join(t.TempDir(), "managed")
	codexDir := filepath.Join(managedDir, "backends", "codex")
	if err := os.MkdirAll(codexDir, 0o700); err != nil {
		t.Fatal(err)
	}
	const syncedContent = "# written-by-profile-sync\nmodel = \"gpt-5\"\n"
	liveCfg := filepath.Join(codexDir, ".live-config.toml")
	srcCfg := filepath.Join(codexDir, "config.toml")
	if err := os.WriteFile(srcCfg, []byte("# stale-fallback\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(liveCfg, []byte(syncedContent), 0o640); err != nil {
		t.Fatal(err)
	}
	origInfo, err := os.Stat(liveCfg)
	if err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := prepareLiveCodexConfig(managedDir, 0o700); err != nil {
				t.Errorf("prepareLiveCodexConfig(existing) failed: %v", err)
			}
		}()
	}
	wg.Wait()

	got, err := os.ReadFile(liveCfg)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != syncedContent {
		t.Fatalf("prepareLiveCodexConfig clobbered existing .live-config.toml: got %q, want %q", string(got), syncedContent)
	}
	afterInfo, err := os.Stat(liveCfg)
	if err != nil || !os.SameFile(origInfo, afterInfo) {
		t.Fatalf("prepareLiveCodexConfig changed inode of existing .live-config.toml")
	}

	// When absent, concurrent calls create it once with srcCfg content.
	freshManaged := filepath.Join(t.TempDir(), "managed-fresh")
	freshCodexDir := filepath.Join(freshManaged, "backends", "codex")
	if err := os.MkdirAll(freshCodexDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(freshCodexDir, "config.toml"), []byte("model = \"fresh\"\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := prepareLiveCodexConfig(freshManaged, 0o700); err != nil {
				t.Errorf("prepareLiveCodexConfig(fresh) failed: %v", err)
			}
		}()
	}
	wg.Wait()
	freshGot, err := os.ReadFile(filepath.Join(freshCodexDir, ".live-config.toml"))
	if err != nil || string(freshGot) != "model = \"fresh\"\n" {
		t.Fatalf("expected exclusive creation to seed from config.toml, got %q err=%v", string(freshGot), err)
	}
}
