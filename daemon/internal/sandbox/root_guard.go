package sandbox

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// ErrUnsafeSandboxRoot indicates a sandbox workspace_root overlaps OS/home/daemon internals (I10, #83).
var ErrUnsafeSandboxRoot = errors.New("unsafe-sandbox-root")

var exactForbiddenSandboxRoots = map[string]struct{}{
	"/":      {},
	"/home":  {},
	"/Users": {},
	"/tmp":   {},
}

var systemSandboxSubtrees = []string{
	"/etc", "/usr", "/var", "/root", "/bin", "/sbin",
	"/lib", "/lib32", "/lib64", "/libx32",
	"/boot", "/dev", "/proc", "/sys", "/run",
}

// homeSensitiveDirs hold credentials or login/start-up files (e.g. systemd user units); a sandbox root may not overlap them.
var homeSensitiveDirs = []string{
	".ssh", ".gnupg", ".config", ".local", ".docker", ".kube", ".aws", ".azure",
	".claude", ".codex", ".dsh", ".agents", ".gemini", ".antigravity", ".opencode",
	".password-store", ".pki", ".kaggle", ".oci", ".terraform.d", ".netrc", ".npmrc", ".git-credentials", ".cache", ".gcloud", ".cargo",
}

// WithProtectedPaths adds daemon-owned paths outside the state dir (e.g. a custom --token-file) that a sandbox
// workspace root may neither equal, contain, nor sit inside.
func (m *Manager) WithProtectedPaths(paths ...string) *Manager {
	for _, p := range paths {
		if p = strings.TrimSpace(p); p != "" && filepath.IsAbs(p) {
			m.protectedPaths = append(m.protectedPaths, filepath.Clean(p))
		}
	}
	return m
}

func defaultDaemonInstallDir() string {
	exe, err := os.Executable()
	if err != nil || exe == "" {
		return ""
	}
	base := filepath.Base(exe)
	if strings.HasSuffix(base, ".test") {
		return ""
	}
	return filepath.Clean(filepath.Dir(exe))
}

// WithInstallDir overrides the daemon binary install directory guarded against sandbox mounting (used in tests).
func (m *Manager) WithInstallDir(dir string) *Manager {
	m.installDir = strings.TrimSpace(dir)
	return m
}

// WithManagedWorktreeLookup registers the daemon's authoritative env_id -> managed worktree directory lookup (M2).
// Only the exact directory registered for the container's own env_id may bypass the .agent-studio block;
// all user-supplied paths under ~/.agent-studio/worktrees remain rejected.
func (m *Manager) WithManagedWorktreeLookup(fn func(envID string) (string, bool)) *Manager {
	m.managedWorktreeLookup = fn
	return m
}

// ValidateWorkspaceRootForEnv allows an env's own daemon-managed worktree copy while keeping ValidateWorkspaceRoot
// fail-closed for all regular workspaces and cross-env mounts (M2, I10).
func (m *Manager) ValidateWorkspaceRootForEnv(envID, rawRoot, agentStateDir string, protectedHomes ...string) (string, error) {
	if envID != "" && m.managedWorktreeLookup != nil && rawRoot != "" && filepath.IsAbs(rawRoot) {
		cleanRaw := filepath.Clean(rawRoot)
		if rawInfo, rawErr := os.Lstat(cleanRaw); rawErr == nil && rawInfo.IsDir() && rawInfo.Mode()&os.ModeSymlink == 0 {
			if managedPath, ok := m.managedWorktreeLookup(envID); ok && managedPath != "" {
				if realRoot, err := evalExistingPrefix(cleanRaw); err == nil && realRoot == managedPath {
					if fi, lerr := os.Lstat(realRoot); lerr == nil && fi.IsDir() && fi.Mode()&os.ModeSymlink == 0 {
						return realRoot, nil
					}
				}
			}
		}
	}
	return m.ValidateWorkspaceRoot(rawRoot, agentStateDir, protectedHomes...)
}

func evalExistingPrefix(absPath string) (string, error) {
	clean := filepath.Clean(absPath)
	var tail []string
	cur := clean
	for {
		resolved, err := filepath.EvalSymlinks(cur)
		if err == nil {
			out := filepath.Clean(resolved)
			for i := len(tail) - 1; i >= 0; i-- {
				out = filepath.Join(out, tail[i])
			}
			return out, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", fmt.Errorf("%w: cannot resolve workspace_root symlinks: %w", ErrUnsafeSandboxRoot, err)
		}
		if fi, lerr := os.Lstat(cur); lerr == nil && fi.Mode()&os.ModeSymlink != 0 {
			return "", fmt.Errorf("%w: dangling symlink at %s cannot be mounted as a sandbox workspace", ErrUnsafeSandboxRoot, cur)
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			out := cur
			for i := len(tail) - 1; i >= 0; i-- {
				out = filepath.Join(out, tail[i])
			}
			return out, nil
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

func isSameOrWithin(child, parent string) bool {
	c := filepath.Clean(child)
	p := filepath.Clean(parent)
	if p == "/" {
		return c == "/"
	}
	return c == p || strings.HasPrefix(c, p+string(filepath.Separator))
}

func pathsOverlap(a, b string) bool {
	return isSameOrWithin(a, b) || isSameOrWithin(b, a)
}

func isUserHomePattern(clean string) bool {
	parts := strings.Split(strings.TrimPrefix(clean, "/"), "/")
	return len(parts) == 2 && (parts[0] == "home" || parts[0] == "Users") && parts[1] != ""
}

func addResolvedPair(set map[string]struct{}, raw string) {
	p := strings.TrimSpace(raw)
	if p == "" || !filepath.IsAbs(p) {
		return
	}
	clean := filepath.Clean(p)
	if clean != "/" {
		set[clean] = struct{}{}
	}
	if real, err := evalExistingPrefix(clean); err == nil && real != "/" {
		set[real] = struct{}{}
	}
}

// ValidateWorkspaceRoot resolves symlinks and rejects unsafe host roots before bind-mounting /workspace (I10, #83).
func (m *Manager) ValidateWorkspaceRoot(rawRoot, agentStateDir string, protectedHomes ...string) (string, error) {
	if rawRoot == "" || !filepath.IsAbs(rawRoot) {
		return "", errors.New("workspace_root must be an absolute path")
	}
	lexRoot := filepath.Clean(rawRoot)
	realRoot, err := evalExistingPrefix(lexRoot)
	if err != nil {
		return "", err
	}

	homeSet := make(map[string]struct{})
	if uh, uerr := os.UserHomeDir(); uerr == nil {
		addResolvedPair(homeSet, uh)
	}
	addResolvedPair(homeSet, os.Getenv("HOME"))

	protectedSet := make(map[string]struct{})
	for _, d := range []string{m.stateRoot, m.managedConfigDir, m.egressSocketDir, m.egressROSocketDir, m.installDir, agentStateDir} {
		addResolvedPair(protectedSet, d)
	}
	if strings.TrimSpace(m.managedConfigDir) != "" {
		addResolvedPair(protectedSet, filepath.Join(filepath.Dir(filepath.Clean(m.managedConfigDir)), "runtime-auth-private"))
	}
	for _, d := range m.protectedPaths {
		addResolvedPair(protectedSet, d)
	}
	credentialDirs := make(map[string]struct{})
	for h := range homeSet {
		addResolvedPair(protectedSet, filepath.Join(h, ".agent-studio"))
		addResolvedPair(protectedSet, filepath.Join(h, ".agent-studio-daemon"))
		for _, d := range homeSensitiveDirs {
			addResolvedPair(credentialDirs, filepath.Join(h, d))
		}
	}
	for _, key := range []string{"DSH_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR"} {
		addResolvedPair(credentialDirs, os.Getenv(key))
	}
	for _, dir := range protectedHomes {
		if dir != "" && (!filepath.IsAbs(dir) || filepath.Clean(dir) == "/") {
			return "", fmt.Errorf("%w: invalid protected directory", ErrUnsafeSandboxRoot)
		}
		addResolvedPair(credentialDirs, dir)
	}

	reject := func(reason string) error {
		return fmt.Errorf("%w: %s (%s)", ErrUnsafeSandboxRoot, rawRoot, reason)
	}

	for _, candidate := range []string{lexRoot, realRoot} {
		if _, bad := exactForbiddenSandboxRoots[candidate]; bad || isUserHomePattern(candidate) {
			return "", reject("cannot mount root, /tmp, or top-level user home directory")
		}
		if _, isHome := homeSet[candidate]; isHome {
			return "", reject("cannot mount user home directory")
		}
		for _, sysDir := range systemSandboxSubtrees {
			if isSameOrWithin(candidate, sysDir) {
				return "", reject("cannot mount system directory " + sysDir)
			}
		}
		parts := strings.Split(strings.TrimPrefix(candidate, "/"), "/")
		if len(parts) >= 3 && (parts[0] == "home" || parts[0] == "Users") && slices.Contains(homeSensitiveDirs, parts[2]) {
			return "", reject("overlaps a home credential or configuration directory")
		}
		for dir := range credentialDirs {
			if pathsOverlap(candidate, dir) {
				return "", reject("overlaps a home credential or configuration directory")
			}
		}
		for _, seg := range parts {
			if seg == ".agent-studio" || seg == ".agent-studio-daemon" {
				return "", reject("cannot mount agent-studio daemon directory")
			}
		}
		for prot := range protectedSet {
			if pathsOverlap(candidate, prot) {
				return "", reject("overlaps daemon state, install, managed config, or egress socket directory " + prot)
			}
		}
	}
	return realRoot, nil
}

func isDockerNotFoundError(stderr string) bool {
	lower := strings.ToLower(strings.TrimSpace(stderr))
	return strings.Contains(lower, "no such object") ||
		strings.Contains(lower, "no such container") ||
		strings.Contains(lower, "error: no such")
}
