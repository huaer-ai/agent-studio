//go:build linux && amd64

package hostfs

import "syscall"

const (
	sysRenameat2 = 316 // __NR_renameat2 on linux/amd64
	sysFstatat   = syscall.SYS_NEWFSTATAT
)
