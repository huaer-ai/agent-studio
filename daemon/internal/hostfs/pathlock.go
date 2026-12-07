package hostfs

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
)

// pathLockEntry reference-counts a per-canonical-path mutex so all managed daemon
// mutations (WriteText, WriteBytesBase64, EditText, DeleteFile, MoveFile, UploadCommit)
// serialize their version check and atomic rename without leaking map entries.
//
// External write boundary (Q4 / NF-08 / SC-12):
// Managed writes through this daemon are strictly serialized per canonical path.
// Out-of-band external processes writing directly to disk outside the daemon are
// detected at CAS stat time via the full (dev, ino, mtime_ns, size) version token
// while POSIX rename(2) guarantees atomic replacement at the filesystem boundary.
type pathLockEntry struct {
	mu   sync.Mutex
	refs int
}

var (
	pathLocksMu sync.Mutex
	pathLocks   = make(map[string]*pathLockEntry)
)

func canonicalLockKey(path string) string {
	clean := filepath.Clean(path)
	if resolved, err := filepath.EvalSymlinks(clean); err == nil && resolved != "" {
		return filepath.Clean(resolved)
	}
	dir := filepath.Dir(clean)
	if resolvedDir, err := filepath.EvalSymlinks(dir); err == nil && resolvedDir != "" {
		return filepath.Join(filepath.Clean(resolvedDir), filepath.Base(clean))
	}
	return clean
}

func acquirePathKey(key string) func() {
	pathLocksMu.Lock()
	entry := pathLocks[key]
	if entry == nil {
		entry = &pathLockEntry{}
		pathLocks[key] = entry
	}
	entry.refs++
	pathLocksMu.Unlock()

	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		pathLocksMu.Lock()
		entry.refs--
		if entry.refs == 0 && pathLocks[key] == entry {
			delete(pathLocks, key)
		}
		pathLocksMu.Unlock()
	}
}

func lockPath(path string) func() {
	return acquirePathKey(canonicalLockKey(path))
}

func lockTwoPaths(a, b string) func() {
	ka := canonicalLockKey(a)
	kb := canonicalLockKey(b)
	if ka == kb {
		return acquirePathKey(ka)
	}
	if ka < kb {
		ua := acquirePathKey(ka)
		ub := acquirePathKey(kb)
		return func() {
			ub()
			ua()
		}
	}
	ub := acquirePathKey(kb)
	ua := acquirePathKey(ka)
	return func() {
		ua()
		ub()
	}
}

// defaultNewFileMode returns a safe default permission mode for newly created files
// (0644 masked by the current process umask read race-freely from /proc/self/status).
func defaultNewFileMode() os.FileMode {
	const base = os.FileMode(0o644)
	raw, err := os.ReadFile("/proc/self/status")
	if err != nil {
		return base
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(line, "Umask:") {
			val := strings.TrimSpace(strings.TrimPrefix(line, "Umask:"))
			if mask, perr := strconv.ParseUint(val, 8, 32); perr == nil {
				return base &^ os.FileMode(mask)
			}
			break
		}
	}
	return base
}
