package hostfs

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
)

// pathLockEntry reference-counts a per-target-key mutex so all managed daemon
// mutations (WriteText, WriteBytesBase64, EditText, DeleteFile, MoveFile, UploadCommit)
// serialize their version check and atomic rename both across goroutines AND across
// processes (including SSH/Node `fsops.host.mjs`) via the shared Linux abstract UDS mutex (#7).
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

func acquirePathKey(key string) (func(), error) {
	pathLocksMu.Lock()
	entry := pathLocks[key]
	if entry == nil {
		entry = &pathLockEntry{}
		pathLocks[key] = entry
	}
	entry.refs++
	pathLocksMu.Unlock()

	entry.mu.Lock()
	releaseLocal := func() {
		entry.mu.Unlock()
		pathLocksMu.Lock()
		entry.refs--
		if entry.refs == 0 && pathLocks[key] == entry {
			delete(pathLocks, key)
		}
		pathLocksMu.Unlock()
	}

	releaseCross, err := acquireCrossProcessLock(key)
	if err != nil {
		releaseLocal()
		return nil, err
	}
	return func() {
		releaseCross()
		releaseLocal()
	}, nil
}

func tryAcquirePathKey(key string) (func(), bool, error) {
	pathLocksMu.Lock()
	entry := pathLocks[key]
	if entry == nil {
		entry = &pathLockEntry{}
		pathLocks[key] = entry
	}
	entry.refs++
	pathLocksMu.Unlock()

	if !entry.mu.TryLock() {
		pathLocksMu.Lock()
		entry.refs--
		if entry.refs == 0 && pathLocks[key] == entry {
			delete(pathLocks, key)
		}
		pathLocksMu.Unlock()
		return nil, false, nil
	}
	releaseLocal := func() {
		entry.mu.Unlock()
		pathLocksMu.Lock()
		entry.refs--
		if entry.refs == 0 && pathLocks[key] == entry {
			delete(pathLocks, key)
		}
		pathLocksMu.Unlock()
	}
	releaseCross, ok, err := tryAcquireCrossProcessLock(key)
	if err != nil || !ok {
		releaseLocal()
		return nil, false, err
	}
	return func() {
		releaseCross()
		releaseLocal()
	}, true, nil
}

func lockPath(path string) (func(), error) {
	key, err := targetLockKey(canonicalLockKey(path))
	if err != nil {
		return nil, err
	}
	return acquirePathKey(key)
}

func lockCanonicalTarget(rawPath string, createMissingDir bool) (string, func(), error) {
	for attempt := 0; attempt < 3; attempt++ {
		initial := canonicalLockKey(rawPath)
		if createMissingDir {
			dir := filepath.Dir(initial)
			if _, err := os.Stat(dir); errors.Is(err, os.ErrNotExist) {
				if mkErr := os.MkdirAll(dir, 0o755); mkErr != nil {
					return "", nil, mapOS(mkErr)
				}
				initial = canonicalLockKey(rawPath)
			}
		}
		unlock, err := lockPath(initial)
		if err != nil {
			return "", nil, err
		}
		current := canonicalLockKey(rawPath)
		if current == initial {
			return current, unlock, nil
		}
		unlock()
	}
	return "", nil, fsErr("FS_CONFLICT", "the target path changed while waiting to write")
}

func lockTwoPaths(a, b string) (func(), error) {
	ka, err := targetLockKey(canonicalLockKey(a))
	if err != nil {
		return nil, err
	}
	kb, err := targetLockKey(canonicalLockKey(b))
	if err != nil {
		return nil, err
	}
	if ka == kb {
		return acquirePathKey(ka)
	}
	first, second := ka, kb
	if kb < ka {
		first, second = kb, ka
	}
	u1, err := acquirePathKey(first)
	if err != nil {
		return nil, err
	}
	u2, err := acquirePathKey(second)
	if err != nil {
		u1()
		return nil, err
	}
	return func() {
		u2()
		u1()
	}, nil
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
