package worktree

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

// resolveValidatedSourceGitfile recursively canonicalizes a source .git gitfile (and its commondir)
// and enforces workspace-root and worktrees-root boundaries on every target (DAEMON-SEC-04).
func (m *Manager) resolveValidatedSourceGitfile(realRepo, gitEntry, realWorktreesRoot string, p proto.WorktreeCreateParams) (gitDir, commonDir string, err error) {
	validateGitTarget := func(candidate, label string) (string, error) {
		clean := filepath.Clean(candidate)
		if !filepath.IsAbs(clean) {
			return "", fmt.Errorf("%w: %s must resolve to an absolute path", ErrUnsafeSourceRepo, label)
		}
		if fi, lerr := os.Lstat(clean); lerr == nil && fi.Mode()&os.ModeSymlink != 0 {
			return "", fmt.Errorf("%w: symlinked %s refused", ErrUnsafeSourceRepo, label)
		}
		resolved, rerr := filepath.EvalSymlinks(clean)
		if rerr != nil {
			return "", fmt.Errorf("%w: invalid source %s: %v", ErrUnsafeSourceRepo, label, rerr)
		}
		resolved = filepath.Clean(resolved)
		if pathOverlaps(resolved, realWorktreesRoot) {
			return "", fmt.Errorf("%w: source %s cannot overlap managed worktrees root %s", ErrUnsafeSourceRepo, label, realWorktreesRoot)
		}
		if m.sandbox != nil {
			protected := append([]string{p.GuardDshHome}, p.ProtectedRoots...)
			if _, verr := m.sandbox.ValidateWorkspaceRoot(resolved, "", protected...); verr != nil {
				return "", fmt.Errorf("%w: source %s failed root guard: %v", ErrUnsafeSourceRepo, label, verr)
			}
		}
		return resolved, nil
	}

	curBase := realRepo
	curFile := gitEntry
	for depth := 0; depth < 4; depth++ {
		raw, rerr := os.ReadFile(curFile)
		if rerr != nil || len(raw) > 4096 {
			return "", "", fmt.Errorf("%w: unreadable source .git gitfile", ErrUnsafeSourceRepo)
		}
		line := strings.TrimSpace(string(raw))
		if !strings.HasPrefix(line, "gitdir:") {
			return "", "", fmt.Errorf("%w: malformed source .git gitfile", ErrUnsafeSourceRepo)
		}
		target := strings.TrimSpace(strings.TrimPrefix(line, "gitdir:"))
		if target == "" || strings.ContainsAny(target, "\r\n\x00") {
			return "", "", fmt.Errorf("%w: invalid source gitdir target", ErrUnsafeSourceRepo)
		}
		if !filepath.IsAbs(target) {
			target = filepath.Join(curBase, target)
		}
		resolved, verr := validateGitTarget(target, "gitdir")
		if verr != nil {
			return "", "", verr
		}
		fi, serr := os.Lstat(resolved)
		if serr != nil {
			return "", "", fmt.Errorf("%w: stat source gitdir: %v", ErrUnsafeSourceRepo, serr)
		}
		if fi.IsDir() {
			gitDir = resolved
			break
		}
		if fi.Mode().IsRegular() {
			curBase = filepath.Dir(resolved)
			curFile = resolved
			continue
		}
		return "", "", fmt.Errorf("%w: unsupported source gitdir entry type", ErrUnsafeSourceRepo)
	}
	if gitDir == "" {
		return "", "", fmt.Errorf("%w: source .git gitfile indirection limit exceeded", ErrUnsafeSourceRepo)
	}
	commonDir = gitDir
	commonPath := filepath.Join(gitDir, "commondir")
	if cfi, cerr := os.Lstat(commonPath); cerr == nil {
		if cfi.Mode()&os.ModeSymlink != 0 || !cfi.Mode().IsRegular() {
			return "", "", fmt.Errorf("%w: unsafe source commondir entry", ErrUnsafeSourceRepo)
		}
		rawCommon, rerr := os.ReadFile(commonPath)
		if rerr != nil || len(rawCommon) > 4096 {
			return "", "", fmt.Errorf("%w: unreadable source commondir", ErrUnsafeSourceRepo)
		}
		rel := strings.TrimSpace(string(rawCommon))
		if rel != "" {
			cpath := rel
			if !filepath.IsAbs(cpath) {
				cpath = filepath.Join(gitDir, rel)
			}
			resolvedCommon, verr := validateGitTarget(cpath, "commondir")
			if verr != nil {
				return "", "", verr
			}
			commonDir = resolvedCommon
		}
	}
	return gitDir, commonDir, nil
}
