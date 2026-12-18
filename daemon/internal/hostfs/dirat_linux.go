//go:build linux

package hostfs

import (
	"os"
	"runtime"
	"syscall"
	"unsafe"
)

const (
	atSymlinkNoFollow = 0x100
	renameNoReplace   = 1
)

func openatNewFile(dirfd int, name string, perm os.FileMode) (*os.File, error) {
	p, err := syscall.BytePtrFromString(name)
	if err != nil {
		return nil, err
	}
	flags := syscall.O_RDWR | syscall.O_CREAT | syscall.O_EXCL | syscall.O_NOFOLLOW | syscall.O_CLOEXEC
	fd, _, errno := syscall.Syscall6(syscall.SYS_OPENAT, uintptr(dirfd), uintptr(unsafe.Pointer(p)), uintptr(flags), uintptr(perm), 0, 0)
	runtime.KeepAlive(p)
	if errno != 0 {
		return nil, errno
	}
	return os.NewFile(fd, name), nil
}

func fstatatNoFollow(dirfd int, name string) (syscall.Stat_t, error) {
	p, err := syscall.BytePtrFromString(name)
	if err != nil {
		return syscall.Stat_t{}, err
	}
	var st syscall.Stat_t
	_, _, errno := syscall.Syscall6(sysFstatat, uintptr(dirfd), uintptr(unsafe.Pointer(p)), uintptr(unsafe.Pointer(&st)), atSymlinkNoFollow, 0, 0)
	runtime.KeepAlive(p)
	if errno != 0 {
		return syscall.Stat_t{}, errno
	}
	return st, nil
}

func unlinkatFile(dirfd int, name string) error {
	p, err := syscall.BytePtrFromString(name)
	if err != nil {
		return err
	}
	_, _, errno := syscall.Syscall(syscall.SYS_UNLINKAT, uintptr(dirfd), uintptr(unsafe.Pointer(p)), 0)
	runtime.KeepAlive(p)
	if errno != 0 {
		return errno
	}
	return nil
}

func renameatNoReplace(oldDirFD int, oldName string, newDirFD int, newName string) error {
	op, err := syscall.BytePtrFromString(oldName)
	if err != nil {
		return err
	}
	np, err := syscall.BytePtrFromString(newName)
	if err != nil {
		return err
	}
	_, _, errno := syscall.Syscall6(sysRenameat2, uintptr(oldDirFD), uintptr(unsafe.Pointer(op)), uintptr(newDirFD), uintptr(unsafe.Pointer(np)), renameNoReplace, 0)
	runtime.KeepAlive(op)
	runtime.KeepAlive(np)
	if errno != 0 {
		return errno
	}
	return nil
}
