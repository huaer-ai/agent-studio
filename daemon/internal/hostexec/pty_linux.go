//go:build linux

package hostexec

import (
	"errors"
	"fmt"
	"os"
	"strings"
	"syscall"
	"unsafe"
)

type ptyWinsize struct {
	Row    uint16
	Col    uint16
	Xpixel uint16
	Ypixel uint16
}

// ForegroundInfo describes the current foreground process group of a PTY terminal.
type ForegroundInfo struct {
	PID            int    `json:"pid"`
	ProcessGroupID int    `json:"process_group_id"`
	InputWaiting   bool   `json:"input_waiting"`
	Command        string `json:"command,omitempty"`
}

func openPTY(cols, rows int) (master *os.File, slave *os.File, err error) {
	if cols <= 0 {
		cols = 80
	}
	if rows <= 0 {
		rows = 24
	}
	if cols > 10000 || rows > 10000 {
		return nil, nil, errors.New("pty-invalid-size: cols and rows must be between 1 and 10000")
	}

	master, err = os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, nil, fmt.Errorf("pty-open-failed: %w", err)
	}
	cleanupMaster := true
	defer func() {
		if cleanupMaster && master != nil {
			_ = master.Close()
		}
	}()

	var unlock int32
	if err := ptyIoctl(master, syscall.TIOCSPTLCK, uintptr(unsafe.Pointer(&unlock))); err != nil {
		return nil, nil, fmt.Errorf("pty-unlock-failed: %w", err)
	}
	var ptyNo uint32
	if err := ptyIoctl(master, syscall.TIOCGPTN, uintptr(unsafe.Pointer(&ptyNo))); err != nil {
		return nil, nil, fmt.Errorf("pty-number-failed: %w", err)
	}
	slavePath := fmt.Sprintf("/dev/pts/%d", ptyNo)
	slave, err = os.OpenFile(slavePath, os.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, nil, fmt.Errorf("pty-slave-open-failed: %w", err)
	}
	if err := setPTYSize(master, cols, rows); err != nil {
		_ = slave.Close()
		return nil, nil, err
	}
	cleanupMaster = false
	return master, slave, nil
}

func ptyIoctl(master *os.File, req uintptr, arg uintptr) error {
	rc, err := master.SyscallConn()
	if err != nil {
		return err
	}
	var ioctlErr error
	if cerr := rc.Control(func(fd uintptr) {
		if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, req, arg); errno != 0 {
			ioctlErr = errno
		}
	}); cerr != nil {
		return cerr
	}
	return ioctlErr
}

func setPTYSize(master *os.File, cols, rows int) error {
	if cols < 1 || cols > 10000 || rows < 1 || rows > 10000 {
		return errors.New("pty-invalid-size: cols and rows must be between 1 and 10000")
	}
	ws := ptyWinsize{Row: uint16(rows), Col: uint16(cols)}
	if err := ptyIoctl(master, syscall.TIOCSWINSZ, uintptr(unsafe.Pointer(&ws))); err != nil {
		return fmt.Errorf("pty-resize-failed: %w", err)
	}
	return nil
}

func getPTYForegroundPgid(master *os.File) (int, error) {
	var pgid int32
	if err := ptyIoctl(master, syscall.TIOCGPGRP, uintptr(unsafe.Pointer(&pgid))); err != nil {
		return 0, fmt.Errorf("pty-foreground-failed: %w", err)
	}
	if pgid <= 0 {
		return 0, errors.New("pty-no-foreground-group")
	}
	return int(pgid), nil
}

func parseSignalName(name string) (syscall.Signal, string, error) {
	norm := strings.ToUpper(strings.TrimSpace(name))
	if norm == "" {
		return syscall.SIGINT, "SIGINT", nil
	}
	if !strings.HasPrefix(norm, "SIG") {
		norm = "SIG" + norm
	}
	switch norm {
	case "SIGINT":
		return syscall.SIGINT, norm, nil
	case "SIGTERM":
		return syscall.SIGTERM, norm, nil
	case "SIGQUIT":
		return syscall.SIGQUIT, norm, nil
	case "SIGHUP":
		return syscall.SIGHUP, norm, nil
	case "SIGKILL":
		return syscall.SIGKILL, norm, nil
	case "SIGTSTP":
		return syscall.SIGTSTP, norm, nil
	case "SIGCONT":
		return syscall.SIGCONT, norm, nil
	case "SIGUSR1":
		return syscall.SIGUSR1, norm, nil
	case "SIGUSR2":
		return syscall.SIGUSR2, norm, nil
	default:
		return 0, "", fmt.Errorf("unsupported-signal: %s", name)
	}
}

func readProcessComm(pid int) string {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/comm", pid))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}
