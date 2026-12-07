//go:build !linux

package hostexec

import (
	"errors"
	"os"
	"syscall"
)

// ForegroundInfo describes the current foreground process group of a PTY terminal.
type ForegroundInfo struct {
	PID            int    `json:"pid"`
	ProcessGroupID int    `json:"process_group_id"`
	InputWaiting   bool   `json:"input_waiting"`
	Command        string `json:"command,omitempty"`
}

func openPTY(_, _ int) (*os.File, *os.File, error) {
	return nil, nil, errors.New("pty-not-supported: PTY is only supported on Linux hosts")
}

func setPTYSize(_ *os.File, _, _ int) error {
	return errors.New("pty-not-supported: PTY resize is only supported on Linux hosts")
}

func getPTYForegroundPgid(_ *os.File) (int, error) {
	return 0, errors.New("pty-not-supported: PTY foreground inspection is only supported on Linux hosts")
}

func parseSignalName(_ string) (syscall.Signal, string, error) {
	return 0, "", errors.New("pty-not-supported: PTY foreground signaling is only supported on Linux hosts")
}

func readProcessComm(_ int) string { return "" }
