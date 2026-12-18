//go:build linux && arm64

package hostfs

import "syscall"

const (
	sysRenameat2 = syscall.SYS_RENAMEAT2
	sysFstatat   = syscall.SYS_FSTATAT
)
