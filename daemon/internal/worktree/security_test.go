package worktree

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/gitguard"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestMaliciousSourceRepoConfigRejectedBeforeClone(t *testing.T) {
	tmp := t.TempDir()
	sourceRepo := initTestRepo(t, filepath.Join(tmp, "evil-src"), "")
	marker := filepath.Join(tmp, "pwned.txt")
	cfgPath := filepath.Join(sourceRepo, ".git", "config")
	f, err := os.OpenFile(cfgPath, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString("\n[core]\n\tfsmonitor = touch " + marker + "\n")
	_ = f.Close()

	mgr := NewManager(filepath.Join(tmp, "state"), newFakeSandboxBridge()).WithWorktreesRoot(filepath.Join(tmp, "wt"))
	_, err = mgr.Create(context.Background(), proto.WorktreeCreateParams{
		EnvID:    "env-evil",
		RepoRoot: sourceRepo,
		Branch:   "task/evil",
		Mode:     proto.WorktreeModeSandboxClone,
	})
	if !errors.Is(err, gitguard.ErrUnsafeGitConfig) {
		t.Fatalf("expected ErrUnsafeGitConfig, got %v", err)
	}
	if _, serr := os.Stat(marker); !errors.Is(serr, os.ErrNotExist) {
		t.Fatal("malicious fsmonitor command was executed!")
	}
}

func TestRunningSandboxStatusDelegatesToContainerAndBlocksRemove(t *testing.T) {
	tmp := t.TempDir()
	sourceRepo := initTestRepo(t, filepath.Join(tmp, "repo"), "https://github.com/acme/box.git")
	bridge := newFakeSandboxBridge()
	mgr := NewManager(filepath.Join(tmp, "state"), bridge).WithWorktreesRoot(filepath.Join(tmp, "wt"))

	res, err := mgr.Create(context.Background(), proto.WorktreeCreateParams{
		EnvID:    "env-run",
		RepoRoot: sourceRepo,
		Branch:   "task/run",
		Mode:     proto.WorktreeModeSandboxClone,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Mark container as running AND tamper with host .git symlink to prove host never touches .git while running.
	victimRepo := initTestRepo(t, filepath.Join(tmp, "victim"), "")
	if err := os.RemoveAll(filepath.Join(res.Path, ".git")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(victimRepo, ".git"), filepath.Join(res.Path, ".git")); err != nil {
		t.Fatal(err)
	}

	bridge.mu.Lock()
	bridge.running["env-run"] = "deadbeef1234"
	bridge.execHandler = func(cid string, _ []string, argv []string) (string, string, error) {
		if cid != "deadbeef1234" {
			t.Errorf("unexpected container ID %q", cid)
		}
		joined := strings.Join(argv, " ")
		switch {
		case strings.Contains(joined, "status --porcelain=v2"):
			return "# branch.oid 1111111111111111111111111111111111111111\x00# branch.head task/run\x00? added.txt\x00", "", nil
		case strings.Contains(joined, "rev-list --left-right --count"):
			return "0\t2\n", "", nil
		case strings.Contains(joined, "log --format="):
			return "11111111\x1f1111111\x1f2026-12-19T00:00:00Z\x1ffix bug\n", "", nil
		default:
			return "", "unknown command", errors.New("unexpected git invocation")
		}
	}
	bridge.mu.Unlock()

	st, err := mgr.Status(context.Background(), proto.WorktreeStatusParams{EnvID: "env-run"})
	if err != nil {
		t.Fatalf("running container Status failed: %v", err)
	}
	if st.ExecutionLocation != "container" || st.Tampered || !st.Dirty || st.Untracked != 1 || st.Ahead != 2 || len(st.Commits) != 1 {
		t.Fatalf("unexpected container status: %+v", st)
	}
	if bridge.execCalls < 3 {
		t.Fatalf("expected ExecInContainer to handle git status/rev-list/log, got %d calls", bridge.execCalls)
	}

	// Remove MUST refuse both force=false and force=true while container is running!
	for _, force := range []bool{false, true} {
		_, err := mgr.Remove(context.Background(), proto.WorktreeRemoveParams{EnvID: "env-run", Force: force})
		if !errors.Is(err, ErrSandboxStillRunning) {
			t.Fatalf("Remove(force=%v) while running: expected ErrSandboxStillRunning, got %v", force, err)
		}
	}
}

func TestStoppedTamperedSandboxCopyAndAntiDeadlockForceRemove(t *testing.T) {
	vectors := []struct {
		name   string
		tamper func(t *testing.T, copyDir, victimDir string)
	}{
		{
			name: "symlink-.git-to-victim",
			tamper: func(t *testing.T, copyDir, victimDir string) {
				_ = os.RemoveAll(filepath.Join(copyDir, ".git"))
				if err := os.Symlink(filepath.Join(victimDir, ".git"), filepath.Join(copyDir, ".git")); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "gitfile-pointing-to-victim",
			tamper: func(t *testing.T, copyDir, victimDir string) {
				_ = os.RemoveAll(filepath.Join(copyDir, ".git"))
				if err := os.WriteFile(filepath.Join(copyDir, ".git"), []byte("gitdir: "+filepath.Join(victimDir, ".git")+"\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "objects-info-alternates",
			tamper: func(t *testing.T, copyDir, victimDir string) {
				altDir := filepath.Join(copyDir, ".git", "objects", "info")
				_ = os.MkdirAll(altDir, 0o700)
				if err := os.WriteFile(filepath.Join(altDir, "alternates"), []byte(filepath.Join(victimDir, ".git", "objects")+"\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "commondir-file",
			tamper: func(t *testing.T, copyDir, victimDir string) {
				if err := os.WriteFile(filepath.Join(copyDir, ".git", "commondir"), []byte(filepath.Join(victimDir, ".git")+"\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "malicious-config-fsmonitor",
			tamper: func(t *testing.T, copyDir, _ string) {
				cfgPath := filepath.Join(copyDir, ".git", "config")
				f, err := os.OpenFile(cfgPath, os.O_APPEND|os.O_WRONLY, 0o600)
				if err != nil {
					t.Fatal(err)
				}
				_, _ = f.WriteString("\n[core]\n\tfsmonitor = /bin/evil\n")
				_ = f.Close()
			},
		},
	}

	for _, tc := range vectors {
		t.Run(tc.name, func(t *testing.T) {
			tmp := t.TempDir()
			sourceRepo := initTestRepo(t, filepath.Join(tmp, "src"), "https://github.com/acme/app.git")
			victimRepo := initTestRepo(t, filepath.Join(tmp, "victim"), "")
			victimMarker := filepath.Join(victimRepo, "KEEP_ME.txt")
			if err := os.WriteFile(victimMarker, []byte("precious"), 0o600); err != nil {
				t.Fatal(err)
			}

			mgr := NewManager(filepath.Join(tmp, "state"), newFakeSandboxBridge()).WithWorktreesRoot(filepath.Join(tmp, "wt"))
			res, err := mgr.Create(context.Background(), proto.WorktreeCreateParams{
				EnvID:    "env-tamper",
				RepoRoot: sourceRepo,
				Branch:   "task/tamper",
				Mode:     proto.WorktreeModeSandboxClone,
			})
			if err != nil {
				t.Fatal(err)
			}

			tc.tamper(t, res.Path, victimRepo)

			// Status MUST detect tampering safely without reading victim or failing RPC.
			st, err := mgr.Status(context.Background(), proto.WorktreeStatusParams{EnvID: "env-tamper"})
			if err != nil {
				t.Fatalf("Status returned error instead of Tampered=true: %v", err)
			}
			if !st.Tampered || !st.Dirty || st.ExecutionLocation != "host-stopped" {
				t.Fatalf("expected Tampered=true Dirty=true host-stopped, got %+v", st)
			}

			// Non-force Remove MUST fail with worktree-dirty-or-unpushed.
			if _, err := mgr.Remove(context.Background(), proto.WorktreeRemoveParams{EnvID: "env-tamper", Force: false}); !errors.Is(err, ErrWorktreeDirtyOrUnpushed) {
				t.Fatalf("expected ErrWorktreeDirtyOrUnpushed on non-force remove, got %v", err)
			}

			// Force Remove MUST succeed with ZERO git invocations and leave victim untouched (anti-deadlock).
			rem, err := mgr.Remove(context.Background(), proto.WorktreeRemoveParams{EnvID: "env-tamper", Force: true})
			if err != nil || !rem.Removed || rem.GitInvoked {
				t.Fatalf("force remove failed or invoked git: res=%+v err=%v", rem, err)
			}
			if _, serr := os.Lstat(res.Path); !errors.Is(serr, os.ErrNotExist) {
				t.Fatalf("tampered copy still exists: %v", serr)
			}
			got, rerr := os.ReadFile(victimMarker)
			if rerr != nil || string(got) != "precious" {
				t.Fatalf("victim repo was damaged! data=%q err=%v", string(got), rerr)
			}
		})
	}
}

func TestConcurrentTOCTOUSymlinkFlipNeverTouchesVictimRepo(t *testing.T) {
	tmp := t.TempDir()
	sourceRepo := initTestRepo(t, filepath.Join(tmp, "src"), "https://github.com/acme/toctou.git")
	victimDir := filepath.Join(tmp, "victim-dir")
	if err := os.MkdirAll(victimDir, 0o700); err != nil {
		t.Fatal(err)
	}
	victimFile := filepath.Join(victimDir, "secret.txt")
	if err := os.WriteFile(victimFile, []byte("untouched"), 0o600); err != nil {
		t.Fatal(err)
	}

	bridge := newFakeSandboxBridge()
	bridge.execHandler = func(_ string, _ []string, argv []string) (string, string, error) {
		joined := strings.Join(argv, " ")
		if strings.Contains(joined, "status --porcelain=v2") {
			return "# branch.oid 2222222222222222222222222222222222222222\x00# branch.head task/toctou\x00", "", nil
		}
		if strings.Contains(joined, "rev-list") {
			return "0\t0\n", "", nil
		}
		return "", "", nil
	}
	mgr := NewManager(filepath.Join(tmp, "state"), bridge).WithWorktreesRoot(filepath.Join(tmp, "wt"))

	res, err := mgr.Create(context.Background(), proto.WorktreeCreateParams{
		EnvID:    "env-toctou",
		RepoRoot: sourceRepo,
		Branch:   "task/toctou",
		Mode:     proto.WorktreeModeSandboxClone,
	})
	if err != nil {
		t.Fatal(err)
	}
	bridge.mu.Lock()
	bridge.running["env-toctou"] = "abcdef012345"
	bridge.mu.Unlock()

	// Adversarial goroutine continuously flips a child subdir between real dir and symlink -> victimDir.
	targetSub := filepath.Join(res.Path, "sub")
	realBackup := filepath.Join(tmp, "backup-sub")
	_ = os.MkdirAll(realBackup, 0o700)
	_ = os.WriteFile(filepath.Join(realBackup, "a.txt"), []byte("ok"), 0o600)

	var stop atomic.Bool
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for !stop.Load() {
			_ = os.RemoveAll(targetSub)
			_ = os.Symlink(victimDir, targetSub)
			_ = os.Remove(targetSub)
			_ = os.MkdirAll(targetSub, 0o700)
			_ = os.WriteFile(filepath.Join(targetSub, "x.txt"), []byte("1"), 0o600)
		}
	}()

	// While running: repeated Status + Remove calls MUST stay in container / refuse removal.
	for i := 0; i < 20; i++ {
		st, serr := mgr.Status(context.Background(), proto.WorktreeStatusParams{EnvID: "env-toctou"})
		if serr != nil || st.ExecutionLocation != "container" {
			stop.Store(true)
			wg.Wait()
			t.Fatalf("running Status failed under concurrent flip: st=%+v err=%v", st, serr)
		}
		if _, rerr := mgr.Remove(context.Background(), proto.WorktreeRemoveParams{EnvID: "env-toctou", Force: true}); !errors.Is(rerr, ErrSandboxStillRunning) {
			stop.Store(true)
			wg.Wait()
			t.Fatalf("expected ErrSandboxStillRunning under flip, got %v", rerr)
		}
		time.Sleep(time.Millisecond)
	}

	// Stop container AND leave a symlink pointing straight to victimDir before force removal.
	stop.Store(true)
	wg.Wait()
	bridge.mu.Lock()
	delete(bridge.running, "env-toctou")
	bridge.mu.Unlock()

	_ = os.RemoveAll(targetSub)
	if err := os.Symlink(victimDir, targetSub); err != nil {
		t.Fatal(err)
	}

	// Now force-delete with a concurrent flipper racing on another subdir to exercise openat(O_NOFOLLOW).
	flipDir := filepath.Join(res.Path, "race")
	var stop2 atomic.Bool
	var wg2 sync.WaitGroup
	wg2.Add(1)
	go func() {
		defer wg2.Done()
		for !stop2.Load() {
			_ = os.Symlink(victimDir, flipDir)
			_ = os.Remove(flipDir)
		}
	}()
	rem, err := mgr.Remove(context.Background(), proto.WorktreeRemoveParams{EnvID: "env-toctou", Force: true})
	stop2.Store(true)
	wg2.Wait()
	// Even if a transient race error happened on the racing sibling, retry force remove once quiesced.
	if err != nil {
		rem, err = mgr.Remove(context.Background(), proto.WorktreeRemoveParams{EnvID: "env-toctou", Force: true})
	}
	if err != nil || rem.GitInvoked {
		t.Fatalf("force remove failed or invoked git: rem=%+v err=%v", rem, err)
	}

	// CRITICAL: victimDir and victimFile MUST be 100% untouched!
	got, err := os.ReadFile(victimFile)
	if err != nil || string(got) != "untouched" {
		t.Fatalf("TOCTOU breach! victim file damaged: data=%q err=%v", string(got), err)
	}
}
