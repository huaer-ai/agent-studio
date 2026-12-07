package hostexec

import (
	"encoding/base64"
	"errors"
	"io"
	"os/exec"
	"syscall"
)

func (m *Manager) startPTY(cmd *exec.Cmd, p StartParams, emit func(Event)) (int, error) {
	master, slave, err := openPTY(p.Cols, p.Rows)
	if err != nil {
		return 0, err
	}
	cmd.Stdin = slave
	cmd.Stdout = slave
	cmd.Stderr = slave
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true, Ctty: 0}
	if err := cmd.Start(); err != nil {
		_ = slave.Close()
		_ = master.Close()
		return 0, err
	}
	// Close slave fd in parent immediately so master reads receive EIO/EOF once the child exits.
	_ = slave.Close()

	entry := &procEntry{cmd: cmd, stdin: master, ptyMaster: master, inContainer: p.ContainerID != ""}
	m.mu.Lock()
	m.procs[p.ID] = entry
	m.mu.Unlock()

	if p.StdinData != "" {
		go func() {
			entry.mu.Lock()
			defer entry.mu.Unlock()
			if entry.ptyMaster != nil && !entry.exited {
				_, _ = io.WriteString(entry.ptyMaster, p.StdinData)
			}
		}()
	}

	go func() {
		buf := make([]byte, 32*1024)
		for {
			n, rerr := master.Read(buf)
			if n > 0 {
				emit(Event{ID: p.ID, Kind: "stdout", DataB64: base64.StdEncoding.EncodeToString(buf[:n])})
			}
			if rerr != nil {
				break
			}
		}
		werr := cmd.Wait()
		code, sigStr := waitResult(werr)
		entry.mu.Lock()
		entry.exited = true
		if entry.ptyMaster != nil {
			_ = entry.ptyMaster.Close()
			entry.ptyMaster = nil
			entry.stdin = nil
		}
		entry.mu.Unlock()
		m.mu.Lock()
		delete(m.procs, p.ID)
		m.mu.Unlock()
		var exitPtr *int
		if sigStr == nil {
			exitPtr = &code
		}
		emit(Event{ID: p.ID, Kind: "exit", ExitCode: exitPtr, Signal: sigStr})
	}()
	return cmd.Process.Pid, nil
}

func waitResult(werr error) (int, *string) {
	if werr == nil {
		return 0, nil
	}
	var ee *exec.ExitError
	if errors.As(werr, &ee) {
		if ws, ok := ee.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
			s := ws.Signal().String()
			return -1, &s
		}
		return ee.ExitCode(), nil
	}
	return -1, nil
}

// Resize updates the kernel PTY window dimensions (TIOCSWINSZ) and delivers SIGWINCH (#14).
func (m *Manager) Resize(id string, cols, rows int) error {
	m.mu.Lock()
	entry := m.procs[id]
	m.mu.Unlock()
	if entry == nil {
		return errors.New("process not found")
	}
	entry.mu.Lock()
	defer entry.mu.Unlock()
	if entry.exited {
		return errors.New("process already exited")
	}
	if entry.ptyMaster == nil {
		return errors.New("pty-not-supported: process was not started with a PTY")
	}
	return setPTYSize(entry.ptyMaster, cols, rows)
}

// SignalForeground sends signalName to the PTY's foreground process group (TIOCGPGRP) (#14).
func (m *Manager) SignalForeground(id, signalName string) (int, string, error) {
	sig, canon, err := parseSignalName(signalName)
	if err != nil {
		return 0, "", err
	}
	m.mu.Lock()
	entry := m.procs[id]
	m.mu.Unlock()
	if entry == nil {
		return 0, "", errors.New("process not found")
	}
	entry.mu.Lock()
	defer entry.mu.Unlock()
	if entry.exited {
		return 0, "", errors.New("process already exited")
	}
	if entry.ptyMaster == nil {
		return 0, "", errors.New("pty-not-supported: process was not started with a PTY")
	}
	if entry.inContainer {
		return 0, "", errors.New("pty-foreground-signal-unsupported: foreground process group signaling is not supported across container exec boundaries")
	}
	pgid, err := getPTYForegroundPgid(entry.ptyMaster)
	if err != nil {
		return 0, "", err
	}
	if err := syscall.Kill(-pgid, sig); err != nil {
		return 0, "", err
	}
	return pgid, canon, nil
}

// InspectForeground returns the PTY's current foreground process group PID and command name.
func (m *Manager) InspectForeground(id string) (*ForegroundInfo, error) {
	m.mu.Lock()
	entry := m.procs[id]
	m.mu.Unlock()
	if entry == nil {
		return nil, errors.New("process not found")
	}
	entry.mu.Lock()
	defer entry.mu.Unlock()
	if entry.exited {
		return nil, errors.New("process already exited")
	}
	if entry.ptyMaster == nil {
		return nil, errors.New("pty-not-supported: process was not started with a PTY")
	}
	if entry.inContainer {
		return nil, errors.New("pty-foreground-inspect-unsupported: foreground inspection is not supported across container exec boundaries")
	}
	pgid, err := getPTYForegroundPgid(entry.ptyMaster)
	if err != nil {
		return nil, err
	}
	return &ForegroundInfo{PID: pgid, ProcessGroupID: pgid, InputWaiting: false, Command: readProcessComm(pgid)}, nil
}
