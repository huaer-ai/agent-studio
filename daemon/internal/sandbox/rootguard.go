package sandbox

import (
	"errors"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// UnsafeSandboxRootCode is the typed error prefix returned when a sandbox workspace_root would expose
// the host or the daemon itself to the container (#83, I10).
const UnsafeSandboxRootCode = "unsafe-sandbox-root"

// sandboxRootsExact may never be the sandbox workspace root itself, but ordinary project folders
// below them (e.g. /srv/app, /opt/project) stay allowed.
var sandboxRootsExact = []string{
	"/home", "/root", "/var", "/var/lib", "/var/tmp", "/opt", "/srv", "/mnt", "/media", "/tmp", "/snap",
}

// sandboxRootsTree may be neither the workspace root nor contain it (system and runtime directories).
var sandboxRootsTree = []string{
	"/etc", "/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/boot",
	"/proc", "/sys", "/dev", "/run", "/var/run", "/var/log",
	"/var/lib/docker", "/var/lib/containerd",
}

// homeSensitiveDirs are per-user directories that hold credentials, login/startup units, or the
// agent-studio daemon's own install and state; a sandbox root may not overlap them.
var homeSensitiveDirs = []string{
	".ssh", ".gnupg", ".config", ".local", ".docker", ".kube", ".aws",
	".agent-studio", ".agent-studio-daemon",
}

// WithProtectedPaths registers extra daemon-owned paths (token file, daemon binary directory, ...)
// that a sandbox workspace root may neither equal, contain, nor sit inside.
func (m *Manager) WithProtectedPaths(paths ...string) *Manager {
	for _, p := range paths {
		if strings.TrimSpace(p) != "" && filepath.IsAbs(p) {
			m.protectedPaths = append(m.protectedPaths, filepath.Clean(p))
		}
	}
	return m
}

func unsafeRoot(format string, args ...any) error {
	return fmt.Errorf("%s: %s", UnsafeSandboxRootCode, fmt.Sprintf(format, args...))
}

// within reports whether p equals base or sits below it (both clean absolute paths).
func within(p, base string) bool {
	if p == base {
		return true
	}
	if base == "/" {
		return true
	}
	return strings.HasPrefix(p, base+string(filepath.Separator))
}

func overlaps(a, b string) bool { return within(a, b) || within(b, a) }

// resolveExisting resolves symlinks on the longest existing prefix of p and re-appends the rest,
// so a not-yet-created root below a symlinked directory is still compared by its real location.
func resolveExisting(p string) string {
	cur := filepath.Clean(p)
	var rest []string
	for {
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			for i := len(rest) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, rest[i])
			}
			return filepath.Clean(resolved)
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return filepath.Clean(p)
		}
		rest = append(rest, filepath.Base(cur))
		cur = parent
	}
}

func addPathVariants(set map[string]struct{}, p string) {
	if strings.TrimSpace(p) == "" || !filepath.IsAbs(p) {
		return
	}
	set[filepath.Clean(p)] = struct{}{}
	set[resolveExisting(p)] = struct{}{}
}

// homeDirsFor collects the home directories whose exposure a sandbox at root could abuse:
// the daemon user's home, the superuser's home, and the home of whoever owns root (rootful
// sandboxes run as that owner, see bindIdentityForWorkspace).
func homeDirsFor(root string) map[string]struct{} {
	homes := map[string]struct{}{}
	if h, err := os.UserHomeDir(); err == nil {
		addPathVariants(homes, h)
	}
	if u, err := user.Current(); err == nil {
		addPathVariants(homes, u.HomeDir)
	}
	if u, err := user.LookupId("0"); err == nil {
		addPathVariants(homes, u.HomeDir)
	}
	if fi, err := os.Stat(root); err == nil {
		if st, ok := fi.Sys().(*syscall.Stat_t); ok && st != nil {
			if u, err := user.LookupId(strconv.FormatUint(uint64(st.Uid), 10)); err == nil {
				addPathVariants(homes, u.HomeDir)
			}
		}
	}
	delete(homes, "/")
	return homes
}

// CheckWorkspaceRoot refuses sandbox workspace roots that would mount the host filesystem root,
// a user's home directory, system directories, or the daemon's own state/config/socket/token/install
// paths read-write into the container (#83). Symlinks are resolved before comparing.
func (m *Manager) CheckWorkspaceRoot(root string) error {
	if root == "" || !filepath.IsAbs(root) {
		return errors.New("workspace_root must be an absolute path")
	}
	candidates := map[string]struct{}{}
	addPathVariants(candidates, root)

	protected := map[string]struct{}{}
	for _, p := range []string{m.stateRoot, m.managedConfigDir, m.egressSocketDir} {
		addPathVariants(protected, p)
	}
	for _, p := range m.protectedPaths {
		addPathVariants(protected, p)
	}
	homes := homeDirsFor(root)

	for cand := range candidates {
		if cand == "/" {
			return unsafeRoot("the host filesystem root cannot be a sandbox workspace")
		}
		for _, sys := range sandboxRootsExact {
			if cand == sys {
				return unsafeRoot("%s is a system directory; pick a project folder inside it", sys)
			}
		}
		for _, sys := range sandboxRootsTree {
			if within(cand, sys) {
				return unsafeRoot("%s is inside the system directory %s", cand, sys)
			}
		}
		if filepath.Dir(cand) == "/home" {
			return unsafeRoot("a home directory cannot be a sandbox workspace; pick a project folder inside it")
		}
		for home := range homes {
			if cand == home {
				return unsafeRoot("a home directory cannot be a sandbox workspace; pick a project folder inside it")
			}
			for _, d := range homeSensitiveDirs {
				if overlaps(cand, filepath.Join(home, d)) {
					return unsafeRoot("the workspace overlaps %s, which holds credentials or agent-studio state", filepath.Join(home, d))
				}
			}
		}
		for p := range protected {
			if overlaps(cand, p) {
				return unsafeRoot("the workspace overlaps the agent-studio daemon's own files")
			}
		}
	}
	return nil
}
