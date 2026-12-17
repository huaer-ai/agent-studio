//go:build !linux

package hostfs

import (
	"os"
	"syscall"
)

func openatNewFile(_ int, _ string, _ os.FileMode) (*os.File, error) {
	return nil, syscall.ENOSYS
}

func fstatatNoFollow(_ int, _ string) (syscall.Stat_t, error) {
	return syscall.Stat_t{}, syscall.ENOSYS
}

func unlinkatFile(_ int, _ string) error {
	return syscall.ENOSYS
}

func renameatNoReplace(_ int, _ string, _ int, _ string) error {
	return syscall.ENOSYS
}
