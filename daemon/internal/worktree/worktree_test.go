package worktree

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/gitguard"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

type fakeSandboxBridge struct {
	mu          sync.Mutex
	running     map[string]string
	execCalls   int
	execHandler func(cid string, env []string, argv []string) (string, string, error)
}

func newFakeSandboxBridge() *fakeSandboxBridge {
	return &fakeSandboxBridge{running: make(map[string]string)}
}

func (f *fakeSandboxBridge) ValidateWorkspaceRoot(rawRoot, _ string, _ ...string) (string, error) {
	return filepath.EvalSymlinks(filepath.Clean(rawRoot))
}

func (f *fakeSandboxBridge) HasRunningContainerForEnv(_ context.Context, envID string) (string, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cid, ok := f.running[envID]
	return cid, ok && cid != "", nil
}

func (f *fakeSandboxBridge) ExecInContainer(_ context.Context, cid string, env []string, argv ...string) (string, string, error) {
	f.mu.Lock()
	f.execCalls++
	handler := f.execHandler
	f.mu.Unlock()
	if handler != nil {
		return handler(cid, env, argv)
	}
	return "", "", errors.New("unexpected ExecInContainer call")
}

func (f *fakeSandboxBridge) Probe(_ context.Context) proto.DockerInfo {
	return proto.DockerInfo{Available: true, Rootless: true}
}

func runTestGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=Tester",
		"GIT_AUTHOR_EMAIL=tester@example.com",
		"GIT_COMMITTER_NAME=Tester",
		"GIT_COMMITTER_EMAIL=tester@example.com",
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL=/dev/null",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
	return strings.TrimSpace(string(out))
}

func initTestRepo(t *testing.T, root, originURL string) string {
	t.Helper()
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, root, "init", "-b", "main")
	if err := os.WriteFile(filepath.Join(root, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, root, "add", "README.md")
	runTestGit(t, root, "commit", "-m", "initial commit")
	if originURL != "" {
		runTestGit(t, root, "remote", "add", "origin", originURL)
	}
	return root
}

func TestThreeConcurrentSandboxClonesCommitIndependently(t *testing.T) {
	tmp := t.TempDir()
	sourceRepo := initTestRepo(t, filepath.Join(tmp, "repo"), "git@github.com:acme/studio.git")
	sourceHeadBefore := runTestGit(t, sourceRepo, "rev-parse", "HEAD")

	wtRoot := filepath.Join(tmp, "worktrees")
	mgr := NewManager(filepath.Join(tmp, "state"), newFakeSandboxBridge()).WithWorktreesRoot(wtRoot)

	type job struct {
		envID  string
		branch string
	}
	jobs := []job{
		{envID: "env-a", branch: "task/fix-a"},
		{envID: "env-b", branch: "task/fix-b"},
		{envID: "env-c", branch: "task/fix-c"},
	}

	results := make([]proto.WorktreeCreateResult, len(jobs))
	errs := make([]error, len(jobs))
	var wg sync.WaitGroup
	for i, j := range jobs {
		wg.Add(1)
		go func(idx int, item job) {
			defer wg.Done()
			results[idx], errs[idx] = mgr.Create(context.Background(), proto.WorktreeCreateParams{
				EnvID:               item.envID,
				RepoRoot:            sourceRepo,
				Branch:              item.branch,
				Mode:                proto.WorktreeModeSandboxClone,
				AllowedGitHosts:     []string{"github.com"},
				EnforceAllowedHosts: true,
			})
		}(i, j)
	}
	wg.Wait()

	for i, err := range errs {
		if err != nil {
			t.Fatalf("clone %s failed: %v", jobs[i].envID, err)
		}
		res := results[i]
		if !res.HasUpstream || res.UpstreamURL != "https://github.com/acme/studio.git" {
			t.Fatalf("expected canonical https upstream, got has=%v url=%q", res.HasUpstream, res.UpstreamURL)
		}
		// Verify origin in cloned .git/config is canonical https:// (never host path or gateway URL).
		origin := runTestGit(t, res.Path, "remote", "get-url", "origin")
		if origin != "https://github.com/acme/studio.git" {
			t.Fatalf("unexpected cloned origin: %q", origin)
		}
		// Verify ManagedPathFor authorizes exact env copy.
		managedPath, ok := mgr.ManagedPathFor(jobs[i].envID)
		if !ok || managedPath != res.Path {
			t.Fatalf("ManagedPathFor(%s) = (%q, %v), want %q", jobs[i].envID, managedPath, ok, res.Path)
		}
		// Commit independently inside each copy.
		if err := os.WriteFile(filepath.Join(res.Path, jobs[i].envID+".txt"), []byte(jobs[i].branch+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		runTestGit(t, res.Path, "add", ".")
		runTestGit(t, res.Path, "commit", "-m", "commit on "+jobs[i].branch)

		st, serr := mgr.Status(context.Background(), proto.WorktreeStatusParams{EnvID: jobs[i].envID})
		if serr != nil {
			t.Fatalf("status %s failed: %v", jobs[i].envID, serr)
		}
		if st.ExecutionLocation != "host-stopped" || st.Dirty || st.Ahead != 1 || len(st.Commits) != 1 || st.Branch != jobs[i].branch {
			t.Fatalf("unexpected status for %s: %+v", jobs[i].envID, st)
		}
	}

	// Source repository MUST remain completely untouched.
	if headNow := runTestGit(t, sourceRepo, "rev-parse", "HEAD"); headNow != sourceHeadBefore {
		t.Fatalf("source HEAD changed: %s -> %s", sourceHeadBefore, headNow)
	}
	if statusOut := runTestGit(t, sourceRepo, "status", "--porcelain"); statusOut != "" {
		t.Fatalf("source repo became dirty: %q", statusOut)
	}
}

func TestUpstreamAllowlistAndNoUpstreamRepo(t *testing.T) {
	tmp := t.TempDir()
	noOriginRepo := initTestRepo(t, filepath.Join(tmp, "local-only"), "")
	disallowedRepo := initTestRepo(t, filepath.Join(tmp, "evil-origin"), "https://evil.example.com/org/repo.git")
	mgr := NewManager(filepath.Join(tmp, "state"), newFakeSandboxBridge()).WithWorktreesRoot(filepath.Join(tmp, "wt"))

	// Local-only repo -> has_upstream=false and origin remote removed cleanly.
	res, err := mgr.Create(context.Background(), proto.WorktreeCreateParams{
		EnvID:    "env-local",
		RepoRoot: noOriginRepo,
		Branch:   "task/local",
		Mode:     proto.WorktreeModeSandboxClone,
	})
	if err != nil {
		t.Fatalf("no-upstream create failed: %v", err)
	}
	if res.HasUpstream || res.UpstreamURL != "" {
		t.Fatalf("expected has_upstream=false, got %+v", res)
	}
	if remotes := runTestGit(t, res.Path, "remote"); remotes != "" {
		t.Fatalf("expected origin removed on no-upstream clone, got remotes=%q", remotes)
	}

	// Unlisted upstream host with EnforceAllowedHosts=true -> rejected cleanly.
	_, err = mgr.Create(context.Background(), proto.WorktreeCreateParams{
		EnvID:               "env-blocked",
		RepoRoot:            disallowedRepo,
		Branch:              "task/blocked",
		Mode:                proto.WorktreeModeSandboxClone,
		AllowedGitHosts:     []string{"github.com"},
		EnforceAllowedHosts: true,
	})
	if !errors.Is(err, gitguard.ErrUpstreamHostForbidden) {
		t.Fatalf("expected ErrUpstreamHostForbidden, got %v", err)
	}
}

func TestHostWorktreeLifecycleAndDirtyGuard(t *testing.T) {
	tmp := t.TempDir()
	sourceRepo := initTestRepo(t, filepath.Join(tmp, "host-repo"), "https://github.com/acme/host.git")
	mgr := NewManager(filepath.Join(tmp, "state"), newFakeSandboxBridge()).WithWorktreesRoot(filepath.Join(tmp, "wt"))

	res, err := mgr.Create(context.Background(), proto.WorktreeCreateParams{
		EnvID:    "env-host-1",
		RepoRoot: sourceRepo,
		Branch:   "task/host-1",
		Mode:     proto.WorktreeModeHostWorktree,
	})
	if err != nil {
		t.Fatalf("host-worktree create failed: %v", err)
	}
	// host-worktree MUST NOT authorize sandbox bind-mount via ManagedPathFor.
	if _, ok := mgr.ManagedPathFor("env-host-1"); ok {
		t.Fatal("host-worktree must not be authorized as a sandbox-clone managed mount")
	}

	// Untracked file makes it dirty -> Remove(force=false) must refuse.
	if err := os.WriteFile(filepath.Join(res.Path, "scratch.txt"), []byte("wip\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	st, err := mgr.Status(context.Background(), proto.WorktreeStatusParams{EnvID: "env-host-1"})
	if err != nil {
		t.Fatalf("host-worktree status failed: %v", err)
	}
	if st.ExecutionLocation != "host" || !st.Dirty || st.Untracked != 1 {
		t.Fatalf("unexpected host-worktree status: %+v", st)
	}
	if _, err := mgr.Remove(context.Background(), proto.WorktreeRemoveParams{EnvID: "env-host-1", Force: false}); !errors.Is(err, ErrWorktreeDirtyOrUnpushed) {
		t.Fatalf("expected ErrWorktreeDirtyOrUnpushed, got %v", err)
	}

	// Force remove deletes copy and prunes parent repo worktree registry cleanly.
	rem, err := mgr.Remove(context.Background(), proto.WorktreeRemoveParams{EnvID: "env-host-1", Force: true})
	if err != nil || !rem.Removed {
		t.Fatalf("force remove host-worktree failed: res=%+v err=%v", rem, err)
	}
	if _, serr := os.Lstat(res.Path); !errors.Is(serr, os.ErrNotExist) {
		t.Fatalf("expected worktree dir removed, lstat err=%v", serr)
	}
	wtList := runTestGit(t, sourceRepo, "worktree", "list")
	if strings.Contains(wtList, "env-host-1") {
		t.Fatalf("parent repo still lists removed worktree:\n%s", wtList)
	}
}

func TestOrphanDiscoveryAndReclaim(t *testing.T) {
	tmp := t.TempDir()
	wtRoot := filepath.Join(tmp, "wt")
	orphanDir := filepath.Join(wtRoot, "orphan-env-9")
	if err := os.MkdirAll(orphanDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(orphanDir, "leftover.txt"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(filepath.Join(tmp, "state"), newFakeSandboxBridge()).WithWorktreesRoot(wtRoot)
	listed, err := mgr.List(context.Background())
	if err != nil {
		t.Fatalf("List failed: %v", err)
	}
	if len(listed.Orphans) != 1 || listed.Orphans[0].EnvID != "orphan-env-9" {
		t.Fatalf("expected 1 orphan orphan-env-9, got %+v", listed.Orphans)
	}
	if _, err := mgr.Remove(context.Background(), proto.WorktreeRemoveParams{EnvID: "orphan-env-9", Force: false}); !errors.Is(err, ErrWorktreeDirtyOrUnpushed) {
		t.Fatalf("expected orphan remove without force to fail, got %v", err)
	}
	rem, err := mgr.Remove(context.Background(), proto.WorktreeRemoveParams{EnvID: "orphan-env-9", Force: true})
	if err != nil || !rem.Removed || !rem.WasOrphan || rem.GitInvoked {
		t.Fatalf("expected force orphan reclaim with GitInvoked=false, got %+v err=%v", rem, err)
	}
}
