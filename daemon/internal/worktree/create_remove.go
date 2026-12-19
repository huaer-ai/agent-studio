package worktree

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/gitguard"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
)

// Create creates a managed sandbox-clone or host-worktree under worktreesRoot and registers it in stateRoot/worktrees.json.
func (m *Manager) Create(ctx context.Context, p proto.WorktreeCreateParams) (proto.WorktreeCreateResult, error) {
	if !safeEnvIDRe.MatchString(p.EnvID) {
		return proto.WorktreeCreateResult{}, fmt.Errorf("%w: invalid env_id %q", ErrInvalidWorktreeParam, p.EnvID)
	}
	mode := strings.TrimSpace(p.Mode)
	if mode != proto.WorktreeModeSandboxClone && mode != proto.WorktreeModeHostWorktree {
		return proto.WorktreeCreateResult{}, fmt.Errorf("%w: unsupported mode %q", ErrInvalidWorktreeParam, p.Mode)
	}
	branch, err := gitguard.ValidateRefName(ctx, p.Branch, true)
	if err != nil {
		return proto.WorktreeCreateResult{}, err
	}
	realWorktreesRoot, err := m.ensureWorktreesRoot()
	if err != nil {
		return proto.WorktreeCreateResult{}, err
	}
	realRepo, sourceGitDir, sourceCommonDir, err := m.validateSourceRepo(ctx, p, realWorktreesRoot)
	if err != nil {
		return proto.WorktreeCreateResult{}, err
	}
	baseLabel, baseCommit, err := resolveSourceBase(ctx, realRepo, p.BaseRef)
	if err != nil {
		return proto.WorktreeCreateResult{}, err
	}
	upstreamURL, hasUpstream, err := resolveSourceUpstream(ctx, sourceCommonDir, p.AllowedGitHosts, p.EnforceAllowedHosts)
	if err != nil {
		return proto.WorktreeCreateResult{}, err
	}

	release, err := m.reserveEnv(p.EnvID)
	if err != nil {
		return proto.WorktreeCreateResult{}, err
	}
	defer release()

	targetPath := filepath.Join(realWorktreesRoot, p.EnvID)
	m.mu.Lock()
	idx, err := m.loadIndexLocked()
	m.mu.Unlock()
	if err != nil {
		return proto.WorktreeCreateResult{}, err
	}
	if _, exists := idx.Records[p.EnvID]; exists {
		return proto.WorktreeCreateResult{}, fmt.Errorf("%w: env %s already has a managed worktree", ErrWorktreeExists, p.EnvID)
	}
	if _, serr := os.Lstat(targetPath); serr == nil {
		return proto.WorktreeCreateResult{}, fmt.Errorf("%w: directory %s already exists", ErrWorktreeExists, targetPath)
	}

	parentRepoRoot := realRepo
	if mode == proto.WorktreeModeHostWorktree && filepath.Base(sourceCommonDir) == ".git" {
		parentRepoRoot = filepath.Dir(sourceCommonDir)
	}

	if mode == proto.WorktreeModeSandboxClone {
		err = m.createSandboxClone(ctx, realWorktreesRoot, realRepo, sourceGitDir != sourceCommonDir, targetPath, p.EnvID, branch, baseCommit, upstreamURL, hasUpstream)
	} else {
		err = m.createHostWorktree(ctx, realRepo, targetPath, branch, baseCommit)
	}
	if err != nil {
		return proto.WorktreeCreateResult{}, err
	}

	rec := proto.WorktreeRecord{
		EnvID:          p.EnvID,
		Path:           targetPath,
		Mode:           mode,
		ParentRepoRoot: parentRepoRoot,
		BaseRef:        baseLabel,
		BaseCommit:     baseCommit,
		Branch:         branch,
		HasUpstream:    hasUpstream,
		UpstreamURL:    upstreamURL,
		CreatedAt:      time.Now().UTC().Format(time.RFC3339),
	}
	m.mu.Lock()
	latest, lerr := m.loadIndexLocked()
	if lerr == nil {
		latest.Records[p.EnvID] = rec
		lerr = m.saveIndexLocked(latest)
	}
	m.mu.Unlock()
	if lerr != nil {
		_ = gitguard.RemoveDirNoFollow(realWorktreesRoot, targetPath)
		return proto.WorktreeCreateResult{}, lerr
	}

	return proto.WorktreeCreateResult{
		EnvID:          rec.EnvID,
		Path:           rec.Path,
		Mode:           rec.Mode,
		ParentRepoRoot: rec.ParentRepoRoot,
		BaseRef:        rec.BaseRef,
		BaseCommit:     rec.BaseCommit,
		Branch:         rec.Branch,
		Head:           baseCommit,
		HasUpstream:    rec.HasUpstream,
		UpstreamURL:    rec.UpstreamURL,
	}, nil
}

func (m *Manager) createSandboxClone(
	ctx context.Context,
	realWorktreesRoot, realRepo string,
	sourceIsGitfile bool,
	targetPath, envID, branch, baseCommit, upstreamURL string,
	hasUpstream bool,
) error {
	stageDir, err := os.MkdirTemp(realWorktreesRoot, ".stage-"+envID+"-")
	if err != nil {
		return fmt.Errorf("create worktree staging dir: %w", err)
	}
	stageName := filepath.Base(stageDir)
	m.mu.Lock()
	m.stagingDirs[stageName] = struct{}{}
	m.mu.Unlock()
	committed := false
	defer func() {
		if !committed {
			_ = gitguard.RemoveDirNoFollow(realWorktreesRoot, stageDir)
		}
		m.mu.Lock()
		delete(m.stagingDirs, stageName)
		m.mu.Unlock()
	}()

	cloneArgs := []string{"clone", "--local", "--no-hardlinks", "--no-checkout", "--", realRepo, stageDir}
	if sourceIsGitfile {
		cloneArgs = []string{"clone", "--no-local", "--no-checkout", "--", realRepo, stageDir}
	}
	if _, stderr, err := gitguard.RunGit(ctx, "", true, nil, cloneArgs...); err != nil {
		return fmt.Errorf("git clone failed: %s (%w)", strings.TrimSpace(stderr), err)
	}
	if _, stderr, err := gitguard.RunGit(ctx, stageDir, false, nil, "checkout", "-B", branch, baseCommit); err != nil {
		return fmt.Errorf("git checkout branch %s failed: %s (%w)", branch, strings.TrimSpace(stderr), err)
	}
	if hasUpstream {
		if _, stderr, err := gitguard.RunGit(ctx, stageDir, false, nil, "remote", "set-url", "origin", upstreamURL); err != nil {
			return fmt.Errorf("git remote set-url origin failed: %s (%w)", strings.TrimSpace(stderr), err)
		}
	} else {
		if _, stderr, err := gitguard.RunGit(ctx, stageDir, false, nil, "remote", "remove", "origin"); err != nil {
			return fmt.Errorf("git remote remove origin failed: %s (%w)", strings.TrimSpace(stderr), err)
		}
	}
	if _, err := gitguard.VerifyCopyGitDir(realWorktreesRoot, stageDir); err != nil {
		return err
	}
	if err := gitguard.CheckUnsafeRepoConfig(ctx, filepath.Join(stageDir, ".git"), true); err != nil {
		return err
	}
	if err := m.alignRootfulOwnership(ctx, realRepo, stageDir); err != nil {
		return err
	}
	if err := os.Rename(stageDir, targetPath); err != nil {
		return fmt.Errorf("commit managed worktree: %w", err)
	}
	committed = true
	return nil
}

func (m *Manager) createHostWorktree(ctx context.Context, realRepo, targetPath, branch, baseCommit string) error {
	if _, stderr, err := gitguard.RunGit(ctx, realRepo, true, nil, "worktree", "add", "-b", branch, "--", targetPath, baseCommit); err != nil {
		return fmt.Errorf("git worktree add failed: %s (%w)", strings.TrimSpace(stderr), err)
	}
	return nil
}

// Remove deletes a managed worktree (or untracked orphan when force=true) while enforcing:
// 1. Running sandbox containers MUST block removal even with force=true (sandbox-still-running).
// 2. Non-force removal refuses dirty/unpushed/tampered copies (worktree-dirty-or-unpushed).
// 3. Sandbox-clone removal NEVER invokes git and NEVER follows symlinks (anti-deadlock).
func (m *Manager) Remove(ctx context.Context, p proto.WorktreeRemoveParams) (proto.WorktreeRemoveResult, error) {
	id := strings.TrimSpace(p.EnvID)
	if id == "" || id == "." || id == ".." || strings.ContainsAny(id, "/\\") || !safeOrphanNameRe.MatchString(id) {
		return proto.WorktreeRemoveResult{}, fmt.Errorf("%w: invalid env_id %q", ErrInvalidWorktreeParam, p.EnvID)
	}
	release, err := m.reserveEnv(id)
	if err != nil {
		return proto.WorktreeRemoveResult{}, err
	}
	defer release()

	m.mu.Lock()
	idx, err := m.loadIndexLocked()
	m.mu.Unlock()
	if err != nil {
		return proto.WorktreeRemoveResult{}, err
	}
	rec, tracked := idx.Records[id]

	if (!tracked || rec.Mode == proto.WorktreeModeSandboxClone) && m.sandbox != nil && safeEnvIDRe.MatchString(id) {
		cid, running, rerr := m.sandbox.HasRunningContainerForEnv(ctx, id)
		if rerr != nil {
			return proto.WorktreeRemoveResult{}, fmt.Errorf("check running container for %s: %w", id, rerr)
		}
		if running {
			return proto.WorktreeRemoveResult{}, fmt.Errorf("%w: container %s is still running for env %s", ErrSandboxStillRunning, cid, id)
		}
	}

	if !tracked {
		orphanPath := filepath.Join(m.worktreesRoot, id)
		if _, serr := os.Lstat(orphanPath); serr != nil {
			if errors.Is(serr, os.ErrNotExist) {
				return proto.WorktreeRemoveResult{EnvID: id, Removed: false, GitInvoked: false}, nil
			}
			return proto.WorktreeRemoveResult{}, serr
		}
		if !p.Force {
			return proto.WorktreeRemoveResult{}, fmt.Errorf("%w: untracked orphan worktree %s requires force=true", ErrWorktreeDirtyOrUnpushed, id)
		}
		if err := gitguard.RemoveDirNoFollow(m.worktreesRoot, orphanPath); err != nil {
			return proto.WorktreeRemoveResult{}, err
		}
		return proto.WorktreeRemoveResult{EnvID: id, Path: orphanPath, Removed: true, WasOrphan: true, GitInvoked: false}, nil
	}

	if rec.Mode == proto.WorktreeModeSandboxClone {
		if !p.Force {
			st, serr := m.statusSandboxStopped(ctx, rec)
			if serr != nil {
				return proto.WorktreeRemoveResult{}, serr
			}
			if st.Tampered || st.Dirty || st.Ahead > 0 {
				return proto.WorktreeRemoveResult{}, fmt.Errorf("%w: tampered=%v dirty=%v ahead=%d %s", ErrWorktreeDirtyOrUnpushed, st.Tampered, st.Dirty, st.Ahead, st.TamperReason)
			}
		}
		// Anti-deadlock (M2 §3.5): zero git invocations on sandbox-clone removal.
		if err := gitguard.RemoveDirNoFollow(m.worktreesRoot, rec.Path); err != nil {
			return proto.WorktreeRemoveResult{}, err
		}
		if err := m.deleteRecord(id); err != nil {
			return proto.WorktreeRemoveResult{}, err
		}
		return proto.WorktreeRemoveResult{EnvID: id, Path: rec.Path, Removed: true, GitInvoked: false}, nil
	}

	// host-worktree removal.
	if !p.Force {
		st, serr := m.statusHostWorktree(ctx, rec)
		if serr != nil {
			return proto.WorktreeRemoveResult{}, serr
		}
		if st.Tampered || st.Dirty || st.Ahead > 0 {
			return proto.WorktreeRemoveResult{}, fmt.Errorf("%w: tampered=%v dirty=%v ahead=%d %s", ErrWorktreeDirtyOrUnpushed, st.Tampered, st.Dirty, st.Ahead, st.TamperReason)
		}
	}
	if err := gitguard.RemoveDirNoFollow(m.worktreesRoot, rec.Path); err != nil {
		return proto.WorktreeRemoveResult{}, err
	}
	gitInvoked := false
	parentGitDir := filepath.Join(rec.ParentRepoRoot, ".git")
	if _, serr := os.Lstat(parentGitDir); serr == nil {
		if gitguard.CheckUnsafeRepoConfig(ctx, parentGitDir, false) == nil {
			gitInvoked = true
			_, _, _ = gitguard.RunGit(ctx, rec.ParentRepoRoot, false, nil, "worktree", "prune")
		}
	}
	if err := m.deleteRecord(id); err != nil {
		return proto.WorktreeRemoveResult{}, err
	}
	return proto.WorktreeRemoveResult{EnvID: id, Path: rec.Path, Removed: true, GitInvoked: gitInvoked}, nil
}

func (m *Manager) deleteRecord(envID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	idx, err := m.loadIndexLocked()
	if err != nil {
		return err
	}
	delete(idx.Records, envID)
	return m.saveIndexLocked(idx)
}

func (m *Manager) validateSourceRepo(ctx context.Context, p proto.WorktreeCreateParams, realWorktreesRoot string) (realRepo, gitDir, commonDir string, err error) {
	rawRepo := strings.TrimSpace(p.RepoRoot)
	if rawRepo == "" || !filepath.IsAbs(rawRepo) {
		return "", "", "", fmt.Errorf("%w: repo_root must be an absolute path", ErrInvalidWorktreeParam)
	}
	if m.sandbox != nil {
		protected := append([]string{p.GuardDshHome}, p.ProtectedRoots...)
		realRepo, err = m.sandbox.ValidateWorkspaceRoot(rawRepo, "", protected...)
		if err != nil {
			return "", "", "", err
		}
	} else {
		realRepo, err = filepath.EvalSymlinks(filepath.Clean(rawRepo))
		if err != nil {
			return "", "", "", fmt.Errorf("%w: invalid repo_root: %v", ErrInvalidWorktreeParam, err)
		}
	}
	if pathOverlaps(realRepo, realWorktreesRoot) {
		return "", "", "", fmt.Errorf("%w: repo_root cannot overlap managed worktrees root %s", ErrUnsafeSourceRepo, realWorktreesRoot)
	}
	gitEntry := filepath.Join(realRepo, ".git")
	fi, lerr := os.Lstat(gitEntry)
	if lerr != nil {
		return "", "", "", fmt.Errorf("%w: repo_root is not a git repository: %v", ErrUnsafeSourceRepo, lerr)
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		return "", "", "", fmt.Errorf("%w: symlinked .git in source repository refused", ErrUnsafeSourceRepo)
	}
	if fi.IsDir() {
		gitDir = gitEntry
		commonDir = gitEntry
	} else if fi.Mode().IsRegular() {
		raw, rerr := os.ReadFile(gitEntry)
		if rerr != nil || len(raw) > 4096 {
			return "", "", "", fmt.Errorf("%w: unreadable source .git gitfile", ErrUnsafeSourceRepo)
		}
		line := strings.TrimSpace(string(raw))
		if !strings.HasPrefix(line, "gitdir:") {
			return "", "", "", fmt.Errorf("%w: malformed source .git gitfile", ErrUnsafeSourceRepo)
		}
		target := strings.TrimSpace(strings.TrimPrefix(line, "gitdir:"))
		if !filepath.IsAbs(target) {
			target = filepath.Join(realRepo, target)
		}
		gitDir, err = filepath.EvalSymlinks(filepath.Clean(target))
		if err != nil {
			return "", "", "", fmt.Errorf("%w: invalid source gitdir: %v", ErrUnsafeSourceRepo, err)
		}
		commonDir = gitDir
		if rawCommon, cerr := os.ReadFile(filepath.Join(gitDir, "commondir")); cerr == nil {
			rel := strings.TrimSpace(string(rawCommon))
			if rel != "" {
				cpath := rel
				if !filepath.IsAbs(cpath) {
					cpath = filepath.Join(gitDir, rel)
				}
				if resolved, rerr := filepath.EvalSymlinks(filepath.Clean(cpath)); rerr == nil {
					commonDir = resolved
				}
			}
		}
	} else {
		return "", "", "", fmt.Errorf("%w: unsupported .git entry type", ErrUnsafeSourceRepo)
	}
	if err := gitguard.CheckUnsafeRepoConfig(ctx, gitDir, false); err != nil {
		return "", "", "", err
	}
	if commonDir != gitDir {
		if err := gitguard.CheckUnsafeRepoConfig(ctx, commonDir, false); err != nil {
			return "", "", "", err
		}
	}
	return realRepo, gitDir, commonDir, nil
}

func resolveSourceBase(ctx context.Context, realRepo, rawBaseRef string) (label, commit string, err error) {
	if strings.TrimSpace(rawBaseRef) == "" {
		out, _, err := gitguard.RunGit(ctx, realRepo, false, nil, "rev-parse", "--abbrev-ref", "HEAD")
		if err != nil {
			return "", "", fmt.Errorf("%w: source repository has no valid HEAD", ErrInvalidWorktreeParam)
		}
		label = strings.TrimSpace(out)
		sha, stderr, err := gitguard.RunGit(ctx, realRepo, false, nil, "rev-parse", "--verify", "HEAD^{commit}")
		if err != nil {
			return "", "", fmt.Errorf("%w: source repository has no commits: %s", ErrInvalidWorktreeParam, strings.TrimSpace(stderr))
		}
		return label, strings.TrimSpace(sha), nil
	}
	ref, err := gitguard.ValidateRefName(ctx, rawBaseRef, false)
	if err != nil {
		return "", "", err
	}
	sha, stderr, err := gitguard.RunGit(ctx, realRepo, false, nil, "rev-parse", "--verify", ref+"^{commit}")
	if err != nil {
		return "", "", fmt.Errorf("%w: base_ref %q not found: %s", ErrInvalidWorktreeParam, ref, strings.TrimSpace(stderr))
	}
	return ref, strings.TrimSpace(sha), nil
}

func resolveSourceUpstream(ctx context.Context, sourceCommonDir string, allowedHosts []string, enforceAllowlist bool) (string, bool, error) {
	cfgPath := filepath.Join(sourceCommonDir, "config")
	out, _, err := gitguard.RunGit(ctx, "", false, nil, "config", "--no-includes", "--file", cfgPath, "--get", "remote.origin.url")
	if err != nil {
		// No remote.origin.url configured -> valid no-upstream repo.
		return "", false, nil
	}
	canonical, _, hasUpstream, nerr := gitguard.NormalizeUpstreamURL(strings.TrimSpace(out), allowedHosts, enforceAllowlist)
	if nerr != nil {
		return "", false, nerr
	}
	return canonical, hasUpstream, nil
}

func (m *Manager) alignRootfulOwnership(ctx context.Context, realRepo, stageDir string) error {
	if os.Geteuid() != 0 {
		return nil
	}
	if m.sandbox != nil && m.sandbox.Probe(ctx).Rootless {
		return nil
	}
	uid, gid := sandbox.UnprivilegedStudioGID, sandbox.UnprivilegedStudioGID
	if fi, err := os.Stat(realRepo); err == nil {
		if st, ok := fi.Sys().(*syscall.Stat_t); ok && st != nil && st.Uid > 0 && st.Gid > 0 {
			uid = int(st.Uid)
			gid = int(st.Gid)
		}
	}
	return gitguard.ChownDirNoFollow(stageDir, uid, gid)
}
