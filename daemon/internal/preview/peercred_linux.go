//go:build linux

package preview

import (
	"fmt"
	"net"
	"os"
	"syscall"
)

func verifyPreviewDirOwner(path string) error {
	fi, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
		return fmt.Errorf("unsafe-preview-dir: %s is a symlink or non-directory", path)
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return fmt.Errorf("unsafe-preview-dir: cannot verify owner of %s", path)
	}
	if st.Uid != uint32(os.Geteuid()) {
		return fmt.Errorf("unsafe-preview-dir: %s owned by uid %d (expected %d)", path, st.Uid, os.Geteuid())
	}
	return nil
}

// verifyPreviewPeer verifies Unix socket peer credentials on Linux (SO_PEERCRED) so foreign host users
// cannot hijack a sandbox preview.sock listener (DAEMON-SEC-06).
func verifyPreviewPeer(conn net.Conn) bool {
	uc, ok := conn.(*net.UnixConn)
	if !ok {
		return true
	}
	raw, err := uc.SyscallConn()
	if err != nil {
		return false
	}
	var cred *syscall.Ucred
	var credErr error
	if ctrlErr := raw.Control(func(fd uintptr) {
		cred, credErr = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	}); ctrlErr != nil || credErr != nil || cred == nil {
		return false
	}
	euid := uint32(os.Geteuid())
	if euid == 0 {
		// Rootful containers run as unprivileged uid/gid (often studioUnprivilegedGID) or rootless uid 0.
		return cred.Uid == 0 || cred.Gid == studioUnprivilegedGID || cred.Uid == studioUnprivilegedGID
	}
	return cred.Uid == euid
}
