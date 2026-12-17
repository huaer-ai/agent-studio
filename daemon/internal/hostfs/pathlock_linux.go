//go:build linux

package hostfs

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"math/rand"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"syscall"
	"time"
)

const defaultLockWaitTimeout = 45 * time.Second

func lockWaitTimeout() time.Duration {
	if raw := os.Getenv("AGENT_STUDIO_FSOPS_LOCK_WAIT_MS"); raw != "" {
		if ms, err := strconv.ParseInt(raw, 10, 64); err == nil && ms > 0 {
			return time.Duration(ms) * time.Millisecond
		}
	}
	return defaultLockWaitTimeout
}

// lockKeyFromParentInfo computes the exact SHA-256 lock key shared with Node `fsops.host.mjs`:
// sha256("<parent_dev>:<parent_ino>:<basename>"), without ever touching paths outside os.Root (#197).
func lockKeyFromParentInfo(fi os.FileInfo, base string) (string, error) {
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return "", fsErr("FS_IO_ERROR", "cannot inspect lock directory metadata")
	}
	sum := sha256.Sum256([]byte(fmt.Sprintf("%d:%d:%s", uint64(st.Dev), uint64(st.Ino), base)))
	return hex.EncodeToString(sum[:]), nil
}

// targetLockKey computes the exact SHA-256 lock key shared with Node `fsops.host.mjs`:
// sha256("<parent_dev>:<parent_ino>:<basename(canonicalPath)>").
func targetLockKey(canonicalPath string) (string, error) {
	fi, err := os.Stat(filepath.Dir(canonicalPath))
	if err != nil {
		return "", mapOS(err)
	}
	return lockKeyFromParentInfo(fi, filepath.Base(canonicalPath))
}

// tryAcquireCrossProcessLock makes a single non-blocking attempt to bind the shared Linux
// abstract Unix domain socket `\0agent-studio-fsops-lock:<lockKey>`.
// Returns (unlock, true, nil) on success, (nil, false, nil) on EADDRINUSE, or (nil, false, err) on bind failure.
func tryAcquireCrossProcessLock(lockKey string) (func(), bool, error) {
	ln, err := net.Listen("unix", "@agent-studio-fsops-lock:"+lockKey)
	if err == nil {
		if ul, ok := ln.(*net.UnixListener); ok {
			ul.SetUnlinkOnClose(false)
		}
		return func() { _ = ln.Close() }, true, nil
	}
	if errors.Is(err, syscall.EADDRINUSE) {
		return nil, false, nil
	}
	return nil, false, mapOS(err)
}

// acquireCrossProcessLock binds the shared Linux abstract Unix domain socket
// `\0agent-studio-fsops-lock:<lockKey>` also used by Node `fsops.host.mjs`,
// coordinating Go Host Daemon and SSH/Node transports with kernel auto-release on process exit (#7).
// Fails closed on any non-EADDRINUSE bind error (never proceeds without the shared lock).
func acquireCrossProcessLock(lockKey string) (func(), error) {
	deadline := time.Now().Add(lockWaitTimeout())
	for {
		unlock, ok, err := tryAcquireCrossProcessLock(lockKey)
		if err != nil {
			return nil, err
		}
		if ok {
			return unlock, nil
		}
		if !time.Now().Before(deadline) {
			return nil, fsErr("FS_CONFLICT", "timed out waiting for concurrent write lock")
		}
		time.Sleep(time.Duration(5+rand.Intn(5)) * time.Millisecond)
	}
}
