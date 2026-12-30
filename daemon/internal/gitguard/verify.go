package gitguard

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"unsafe"
)

const atRemovedir = 0x200 // Linux AT_REMOVEDIR for SYS_UNLINKAT across amd64/arm64.

func unlinkatFlags(dirfd int, name string, flags int) error {
	if flags == 0 {
		return syscall.Unlinkat(dirfd, name)
	}
	p, err := syscall.BytePtrFromString(name)
	if err != nil {
		return err
	}
	_, _, errno := syscall.Syscall(syscall.SYS_UNLINKAT, uintptr(dirfd), uintptr(unsafe.Pointer(p)), uintptr(flags))
	if errno != 0 {
		return errno
	}
	return nil
}

var (
	gitHostRe = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$`)
	scpSSHRe  = regexp.MustCompile(`^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):([^\s\x00]+)$`)
)

// VerifyCopyGitDir enforces M2 §3.3 Second Line of Defense on a stopped/orphaned sandbox clone copy:
// - copyDir must be a direct real directory inside worktreesRoot (no symlinks).
// - <copyDir>/.git must be a real directory (not a symlink or gitfile).
// - .git/commondir and .git/objects/info/alternates must not exist.
// - .git/objects, .git/objects/info, .git/refs, .git/config, .git/HEAD must not be symlinks.
// Returns locked GIT_DIR/GIT_WORK_TREE/GIT_CEILING_DIRECTORIES/GIT_ALTERNATE_OBJECT_DIRECTORIES env bindings.
func VerifyCopyGitDir(worktreesRoot, copyDir string) ([]string, error) {
	realRoot, err := filepath.EvalSymlinks(filepath.Clean(worktreesRoot))
	if err != nil {
		return nil, fmt.Errorf("%w: resolve worktrees root: %v", ErrTamperedGitDir, err)
	}
	cleanCopy := filepath.Clean(copyDir)
	if filepath.Dir(cleanCopy) != realRoot && filepath.Dir(cleanCopy) != filepath.Clean(worktreesRoot) {
		return nil, fmt.Errorf("%w: copy %s is not a direct child of %s", ErrTamperedGitDir, cleanCopy, worktreesRoot)
	}
	copyPath := filepath.Join(realRoot, filepath.Base(cleanCopy))
	fi, err := os.Lstat(copyPath)
	if err != nil || fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
		return nil, fmt.Errorf("%w: managed copy must be a real directory", ErrTamperedGitDir)
	}
	gitDir := filepath.Join(copyPath, ".git")
	gfi, err := os.Lstat(gitDir)
	if err != nil {
		return nil, fmt.Errorf("%w: missing .git directory: %v", ErrTamperedGitDir, err)
	}
	if gfi.Mode()&os.ModeSymlink != 0 || !gfi.IsDir() {
		return nil, fmt.Errorf("%w: .git must be a real directory (symlink or gitfile refused)", ErrTamperedGitDir)
	}
	for _, forbidden := range []string{
		filepath.Join(gitDir, "commondir"),
		filepath.Join(gitDir, "config.worktree"),
		filepath.Join(gitDir, "objects", "info", "alternates"),
		filepath.Join(gitDir, "objects", "info", "http-alternates"),
	} {
		if _, ferr := os.Lstat(forbidden); ferr == nil {
			return nil, fmt.Errorf("%w: forbidden git metadata file %s", ErrTamperedGitDir, filepath.Base(forbidden))
		} else if !errors.Is(ferr, os.ErrNotExist) {
			return nil, fmt.Errorf("%w: stat %s: %v", ErrTamperedGitDir, filepath.Base(forbidden), ferr)
		}
	}
	for _, mustNotBeSymlink := range []string{
		filepath.Join(gitDir, "objects"),
		filepath.Join(gitDir, "objects", "info"),
		filepath.Join(gitDir, "refs"),
		filepath.Join(gitDir, "refs", "heads"),
		filepath.Join(gitDir, "refs", "tags"),
		filepath.Join(gitDir, "info"),
		filepath.Join(gitDir, "info", "attributes"),
		filepath.Join(gitDir, "logs"),
		filepath.Join(gitDir, "packed-refs"),
		filepath.Join(gitDir, "index"),
		filepath.Join(gitDir, "config"),
		filepath.Join(gitDir, "HEAD"),
	} {
		if sfi, serr := os.Lstat(mustNotBeSymlink); serr == nil {
			if sfi.Mode()&os.ModeSymlink != 0 {
				return nil, fmt.Errorf("%w: %s cannot be a symlink", ErrTamperedGitDir, filepath.Base(mustNotBeSymlink))
			}
		} else if !errors.Is(serr, os.ErrNotExist) {
			return nil, fmt.Errorf("%w: stat %s: %v", ErrTamperedGitDir, filepath.Base(mustNotBeSymlink), serr)
		}
	}
	return []string{
		"GIT_DIR=" + gitDir,
		"GIT_WORK_TREE=" + copyPath,
		"GIT_CEILING_DIRECTORIES=" + realRoot,
		"GIT_ALTERNATE_OBJECT_DIRECTORIES=",
	}, nil
}

// VerifyHostWorktreeGitFile verifies a native git worktree's .git gitfile points strictly inside <parentRepoRoot>/.git/worktrees/.
func VerifyHostWorktreeGitFile(worktreesRoot, copyDir, parentRepoRoot string) (string, []string, error) {
	realRoot, err := filepath.EvalSymlinks(filepath.Clean(worktreesRoot))
	if err != nil {
		return "", nil, fmt.Errorf("%w: resolve worktrees root: %v", ErrTamperedGitDir, err)
	}
	realParent, err := filepath.EvalSymlinks(filepath.Clean(parentRepoRoot))
	if err != nil {
		return "", nil, fmt.Errorf("%w: resolve parent repo: %v", ErrTamperedGitDir, err)
	}
	copyPath := filepath.Join(realRoot, filepath.Base(filepath.Clean(copyDir)))
	fi, err := os.Lstat(copyPath)
	if err != nil || fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
		return "", nil, fmt.Errorf("%w: host worktree must be a real directory", ErrTamperedGitDir)
	}
	gitFile := filepath.Join(copyPath, ".git")
	gfi, err := os.Lstat(gitFile)
	if err != nil || gfi.Mode()&os.ModeSymlink != 0 || !gfi.Mode().IsRegular() {
		return "", nil, fmt.Errorf("%w: host worktree .git must be a regular gitfile", ErrTamperedGitDir)
	}
	raw, err := os.ReadFile(gitFile)
	if err != nil || len(raw) > 4096 {
		return "", nil, fmt.Errorf("%w: cannot read .git gitfile", ErrTamperedGitDir)
	}
	line := strings.TrimSpace(string(raw))
	if !strings.HasPrefix(line, "gitdir:") {
		return "", nil, fmt.Errorf("%w: malformed .git gitfile", ErrTamperedGitDir)
	}
	target := strings.TrimSpace(strings.TrimPrefix(line, "gitdir:"))
	if !filepath.IsAbs(target) {
		target = filepath.Join(copyPath, target)
	}
	realTarget, err := filepath.EvalSymlinks(filepath.Clean(target))
	if err != nil {
		return "", nil, fmt.Errorf("%w: invalid worktree gitdir target: %v", ErrTamperedGitDir, err)
	}
	allowedPrefix := filepath.Join(realParent, ".git", "worktrees") + string(filepath.Separator)
	if !strings.HasPrefix(realTarget, allowedPrefix) {
		return "", nil, fmt.Errorf("%w: worktree gitdir escapes parent repo %s", ErrTamperedGitDir, realParent)
	}
	// DAEMON-SEC-13: refuse alternates/http-alternates and symlinked metadata in both worktree gitdir and parent .git.
	parentGit := filepath.Join(realParent, ".git")
	for _, forbidden := range []string{
		filepath.Join(realTarget, "objects", "info", "alternates"),
		filepath.Join(realTarget, "objects", "info", "http-alternates"),
		filepath.Join(parentGit, "objects", "info", "alternates"),
		filepath.Join(parentGit, "objects", "info", "http-alternates"),
	} {
		if _, ferr := os.Lstat(forbidden); ferr == nil {
			return "", nil, fmt.Errorf("%w: forbidden git metadata file %s", ErrTamperedGitDir, filepath.Base(forbidden))
		} else if !errors.Is(ferr, os.ErrNotExist) {
			return "", nil, fmt.Errorf("%w: stat %s: %v", ErrTamperedGitDir, filepath.Base(forbidden), ferr)
		}
	}
	for _, noSym := range []string{
		filepath.Join(realTarget, "config"),
		filepath.Join(realTarget, "config.worktree"),
		filepath.Join(realTarget, "commondir"),
		filepath.Join(realTarget, "HEAD"),
		filepath.Join(realTarget, "index"),
	} {
		if sfi, serr := os.Lstat(noSym); serr == nil && sfi.Mode()&os.ModeSymlink != 0 {
			return "", nil, fmt.Errorf("%w: worktree %s cannot be a symlink", ErrTamperedGitDir, filepath.Base(noSym))
		}
	}
	if rawCommon, cerr := os.ReadFile(filepath.Join(realTarget, "commondir")); cerr == nil {
		rel := strings.TrimSpace(string(rawCommon))
		resolvedCommon := rel
		if !filepath.IsAbs(resolvedCommon) {
			resolvedCommon = filepath.Join(realTarget, resolvedCommon)
		}
		realCommon, rerr := filepath.EvalSymlinks(filepath.Clean(resolvedCommon))
		realParentGit, perr := filepath.EvalSymlinks(parentGit)
		if rerr != nil || perr != nil || realCommon != realParentGit {
			return "", nil, fmt.Errorf("%w: worktree commondir escapes parent .git", ErrTamperedGitDir)
		}
	}
	return realTarget, []string{
		"GIT_DIR=" + realTarget,
		"GIT_WORK_TREE=" + copyPath,
		"GIT_CEILING_DIRECTORIES=" + realRoot,
		"GIT_ALTERNATE_OBJECT_DIRECTORIES=",
	}, nil
}

// ValidateRefName validates a branch name or git ref against flag injection and git check-ref-format.
func ValidateRefName(ctx context.Context, raw string, isBranch bool) (string, error) {
	ref := strings.TrimSpace(raw)
	if ref == "" || len(ref) > 200 || strings.HasPrefix(ref, "-") || strings.ContainsAny(ref, " \t\r\n\x00\\") || strings.Contains(ref, "..") || strings.Contains(ref, "@{") {
		return "", fmt.Errorf("%w: invalid ref %q", ErrInvalidGitRef, raw)
	}
	if isBranch && (ref == "HEAD" || strings.HasPrefix(ref, "/") || strings.HasSuffix(ref, "/") || strings.HasSuffix(ref, ".lock")) {
		return "", fmt.Errorf("%w: invalid branch %q", ErrInvalidGitRef, raw)
	}
	args := []string{"check-ref-format"}
	if isBranch {
		args = append(args, "--branch", ref)
	} else {
		args = append(args, "--allow-onelevel", ref)
	}
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Env = ScrubbedEnv(false)
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("%w: %q rejected by git check-ref-format", ErrInvalidGitRef, ref)
	}
	return ref, nil
}

// NormalizeUpstreamURL converts SSH/HTTPS upstream URLs into canonical https://<host>/<path> for zero-host-secret gateway routing (M2 §3.1).
// Returns hasUpstream=false for empty or local filesystem origins so callers can remove origin and fail pushes with worktree-no-upstream.
func NormalizeUpstreamURL(rawURL string, allowedHosts []string, enforceAllowlist bool) (canonicalURL, host string, hasUpstream bool, err error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "", "", false, nil
	}
	if strings.HasPrefix(trimmed, "-") || strings.ContainsAny(trimmed, "\r\n\x00 \t") {
		return "", "", false, fmt.Errorf("%w: unsafe characters in upstream URL", ErrInvalidUpstreamURL)
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "ext::") || strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "git://") {
		return "", "", false, fmt.Errorf("%w: unsupported upstream protocol in %q", ErrInvalidUpstreamURL, trimmed)
	}
	if strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, "./") || strings.HasPrefix(trimmed, "../") || strings.HasPrefix(lower, "file://") {
		return "", "", false, nil
	}

	var normHost, normPath string
	switch {
	case strings.HasPrefix(lower, "https://"):
		u, perr := url.Parse(trimmed)
		if perr != nil || u.Host == "" || u.RawQuery != "" || u.Fragment != "" {
			return "", "", false, fmt.Errorf("%w: malformed https upstream URL", ErrInvalidUpstreamURL)
		}
		if u.User != nil {
			if _, hasPass := u.User.Password(); hasPass {
				return "", "", false, fmt.Errorf("%w: embedded password in upstream URL refused", ErrInvalidUpstreamURL)
			}
		}
		normHost = strings.ToLower(u.Host)
		normPath = strings.TrimPrefix(u.Path, "/")
	case strings.HasPrefix(lower, "ssh://"):
		u, perr := url.Parse(trimmed)
		if perr != nil || u.Host == "" || u.RawQuery != "" || u.Fragment != "" {
			return "", "", false, fmt.Errorf("%w: malformed ssh upstream URL", ErrInvalidUpstreamURL)
		}
		if u.User != nil {
			if _, hasPass := u.User.Password(); hasPass {
				return "", "", false, fmt.Errorf("%w: embedded password in upstream URL refused", ErrInvalidUpstreamURL)
			}
		}
		normHost = strings.ToLower(u.Hostname())
		normPath = strings.TrimPrefix(u.Path, "/")
	default:
		m := scpSSHRe.FindStringSubmatch(trimmed)
		if m == nil {
			if !strings.Contains(trimmed, "://") && !strings.Contains(trimmed, ":") {
				return "", "", false, nil
			}
			return "", "", false, fmt.Errorf("%w: unrecognized upstream URL %q", ErrInvalidUpstreamURL, trimmed)
		}
		normHost = strings.ToLower(m[1])
		normPath = strings.TrimPrefix(m[2], "/")
	}

	if !gitHostRe.MatchString(normHost) || normPath == "" || strings.Contains(normPath, "..") {
		return "", "", false, fmt.Errorf("%w: invalid upstream host or path", ErrInvalidUpstreamURL)
	}
	if enforceAllowlist {
		if !hostAllowed(normHost, allowedHosts) {
			return "", normHost, false, fmt.Errorf("%w: upstream host %q is not in profile git gateway allowlist", ErrUpstreamHostForbidden, normHost)
		}
	}
	return "https://" + normHost + "/" + normPath, normHost, true, nil
}

func hostAllowed(host string, allowed []string) bool {
	target := strings.ToLower(strings.TrimSpace(host))
	targetNoPort, _, _ := strings.Cut(target, ":")
	for _, entry := range allowed {
		e := strings.ToLower(strings.TrimSpace(entry))
		if e == "" {
			continue
		}
		if e == target || e == targetNoPort {
			return true
		}
	}
	return false
}

// RemoveDirNoFollow deletes targetDir strictly as a direct child of rootDir using kernel-atomic
// openat(O_DIRECTORY|O_NOFOLLOW) + unlinkat without EVER following symlinks or invoking git (M2 §3.5).
func RemoveDirNoFollow(rootDir, targetDir string) error {
	realRoot, err := filepath.EvalSymlinks(filepath.Clean(rootDir))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("resolve worktrees root: %w", err)
	}
	base := filepath.Base(filepath.Clean(targetDir))
	if base == "" || base == "." || base == ".." || base == string(filepath.Separator) {
		return errors.New("refusing to remove invalid target directory")
	}
	cleanTarget := filepath.Clean(targetDir)
	if filepath.Dir(cleanTarget) != realRoot && filepath.Dir(cleanTarget) != filepath.Clean(rootDir) {
		return fmt.Errorf("refusing to remove path %s outside %s", targetDir, rootDir)
	}
	rootFD, err := syscall.Open(realRoot, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		if errors.Is(err, syscall.ENOENT) {
			return nil
		}
		return err
	}
	defer syscall.Close(rootFD)
	return removeDirAt(rootFD, realRoot, base)
}

func removeDirAt(parentFD int, parentPath, name string) error {
	fd, err := syscall.Openat(parentFD, name, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		if errors.Is(err, syscall.ENOENT) {
			return nil
		}
		if errors.Is(err, syscall.ELOOP) || errors.Is(err, syscall.ENOTDIR) {
			if uerr := unlinkatFlags(parentFD, name, 0); uerr != nil && !errors.Is(uerr, syscall.ENOENT) {
				return uerr
			}
			return nil
		}
		if errors.Is(err, syscall.EACCES) {
			childPath := filepath.Join(parentPath, name)
			if fi, lerr := os.Lstat(childPath); lerr == nil && fi.IsDir() && fi.Mode()&os.ModeSymlink == 0 {
				_ = os.Chmod(childPath, 0o700)
				fd, err = syscall.Openat(parentFD, name, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
			}
		}
		if err != nil {
			if errors.Is(err, syscall.ENOENT) {
				return nil
			}
			if errors.Is(err, syscall.ELOOP) || errors.Is(err, syscall.ENOTDIR) {
				if uerr := unlinkatFlags(parentFD, name, 0); uerr != nil && !errors.Is(uerr, syscall.ENOENT) {
					return uerr
				}
				return nil
			}
			return err
		}
	}
	_ = syscall.Fchmod(fd, 0o700)
	childBase := filepath.Join(parentPath, name)
	dirFile := os.NewFile(uintptr(fd), childBase)
	entries, rerr := dirFile.ReadDir(-1)
	if rerr != nil {
		_ = dirFile.Close()
		if errors.Is(rerr, os.ErrNotExist) {
			return nil
		}
		return rerr
	}
	for _, entry := range entries {
		if err := removeDirAt(fd, childBase, entry.Name()); err != nil {
			_ = dirFile.Close()
			return err
		}
	}
	_ = dirFile.Close()
	if err := unlinkatFlags(parentFD, name, atRemovedir); err != nil && !errors.Is(err, syscall.ENOENT) {
		return err
	}
	return nil
}

// ChownDirNoFollow recursively aligns uid:gid inside a newly staged directory without following symlinks (M2 §3.2).
func ChownDirNoFollow(dir string, uid, gid int) error {
	fd, err := syscall.Open(dir, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	if err := syscall.Fchown(fd, uid, gid); err != nil {
		_ = syscall.Close(fd)
		return err
	}
	dirFile := os.NewFile(uintptr(fd), dir)
	entries, err := dirFile.ReadDir(-1)
	_ = dirFile.Close()
	if err != nil {
		return err
	}
	for _, entry := range entries {
		child := filepath.Join(dir, entry.Name())
		fi, lerr := os.Lstat(child)
		if lerr != nil {
			return lerr
		}
		if fi.Mode()&os.ModeSymlink != 0 {
			if err := os.Lchown(child, uid, gid); err != nil {
				return err
			}
			continue
		}
		if fi.IsDir() {
			if err := ChownDirNoFollow(child, uid, gid); err != nil {
				return err
			}
			continue
		}
		if err := os.Lchown(child, uid, gid); err != nil {
			return err
		}
	}
	return nil
}
