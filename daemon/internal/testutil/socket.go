// Package testutil provides fixtures for daemon tests only.
package testutil

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// SocketDir keeps the caller's TMPDIR when the longest gateway socket fits.
// Go includes the test name in TempDir; sun_path also needs a terminating NUL.
func SocketDir(t testing.TB) string {
	t.Helper()
	dir := t.TempDir()
	if len(filepath.Join(dir, "egress", "egress.sock")) < len(syscall.RawSockaddrUnix{}.Path) {
		return dir
	}
	short, err := os.MkdirTemp("/tmp", "as-uds-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.RemoveAll(short); err != nil {
			t.Errorf("remove socket fixture: %v", err)
		}
	})
	return short
}
