// Package hostexec implements a multiplexed streaming subprocess runner over daemon_rpc,
// allowing central dsh to execute Git, ripgrep, shells, and tools on the host with zero SSH and zero Node.js.
package hostexec

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"
)

// StartParams starts one host (or sandbox container) subprocess or interactive PTY terminal.
type StartParams struct {
	ID          string             `json:"id"`
	Argv        []string           `json:"argv"`
	Cwd         string             `json:"cwd"`
	Env         map[string]*string `json:"env,omitempty"`
	ContainerID string             `json:"container_id,omitempty"`
	StdinPipe   bool               `json:"stdin_pipe,omitempty"`
	StdinData   string             `json:"stdin_data,omitempty"`
	PTY         bool               `json:"pty,omitempty"`
	Cols        int                `json:"cols,omitempty"`
	Rows        int                `json:"rows,omitempty"`
}

// Event is pushed as an `exec.event` JSON-RPC notification.
type Event struct {
	ID       string  `json:"id"`
	Kind     string  `json:"kind"` // stdout | stderr | exit
	DataB64  string  `json:"data_b64,omitempty"`
	ExitCode *int    `json:"exit_code,omitempty"`
	Signal   *string `json:"signal,omitempty"`
}

type procEntry struct {
	mu          sync.Mutex
	cmd         *exec.Cmd
	stdin       io.WriteCloser
	ptyMaster   *os.File
	inContainer bool
	exited      bool
}

// Manager tracks active short-lived host data-plane processes (Git, rg, tools).
type Manager struct {
	mu         sync.Mutex
	procs      map[string]*procEntry
	dockerHost func(context.Context) (string, error)
}

func NewManager() *Manager {
	return &Manager{procs: make(map[string]*procEntry)}
}

// WithDockerHost pins `docker exec` to the same Docker engine endpoint resolved by sandbox.Manager.
func (m *Manager) WithDockerHost(fn func(context.Context) (string, error)) *Manager {
	m.dockerHost = fn
	return m
}

// Which resolves an executable on the host PATH (or explicit override PATH in env).
func Which(command string, env map[string]*string) (string, error) {
	if strings.Contains(command, "/") {
		if fi, err := os.Stat(command); err == nil && !fi.IsDir() && fi.Mode()&0o111 != 0 {
			return command, nil
		}
		return "", os.ErrNotExist
	}
	if env != nil {
		if p, ok := env["PATH"]; ok && p != nil {
			for _, dir := range strings.Split(*p, ":") {
				if dir == "" {
					continue
				}
				cand := dir + "/" + command
				if fi, err := os.Stat(cand); err == nil && !fi.IsDir() && fi.Mode()&0o111 != 0 {
					return cand, nil
				}
			}
			return "", os.ErrNotExist
		}
	}
	return exec.LookPath(command)
}

func buildEnv(overrides map[string]*string) []string {
	merged := make(map[string]string)
	for _, kv := range os.Environ() {
		if k, v, ok := strings.Cut(kv, "="); ok {
			merged[k] = v
		}
	}
	for k, v := range overrides {
		if v == nil {
			delete(merged, k)
		} else {
			merged[k] = *v
		}
	}
	out := make([]string, 0, len(merged))
	for k, v := range merged {
		out = append(out, k+"="+v)
	}
	return out
}

// BuildCommand builds the exec.Cmd for a host or sandbox container process (exported for cross-package engine tests).
func (m *Manager) BuildCommand(p StartParams) (*exec.Cmd, error) {
	if p.ID == "" || len(p.Argv) == 0 {
		return nil, errors.New("id and argv are required")
	}
	if p.ContainerID != "" {
		args := make([]string, 0, 8+len(p.Argv))
		if m.dockerHost != nil {
			host, err := m.dockerHost(context.Background())
			if err != nil {
				return nil, err
			}
			if host != "" {
				args = append(args, "-H", host)
			}
		}
		args = append(args, "exec", "-i")
		if p.PTY {
			args = append(args, "-t")
		}
		if p.Cwd != "" {
			args = append(args, "-w", p.Cwd)
		}
		for k, v := range p.Env {
			if v != nil {
				args = append(args, "-e", k+"="+*v)
			}
		}
		args = append(args, p.ContainerID)
		args = append(args, p.Argv...)
		return exec.Command("docker", args...), nil
	}
	cmd := exec.Command(p.Argv[0], p.Argv[1:]...)
	if p.Cwd != "" {
		cmd.Dir = p.Cwd
	}
	if p.Env != nil {
		cmd.Env = buildEnv(p.Env)
	}
	return cmd, nil
}

// Start spawns a process (pipe or real Linux PTY when p.PTY=true) and streams stdout/stderr/exit notifications via emit.
func (m *Manager) Start(p StartParams, emit func(Event)) (int, error) {
	cmd, err := m.BuildCommand(p)
	if err != nil {
		return 0, err
	}
	if p.PTY {
		return m.startPTY(cmd, p, emit)
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return 0, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return 0, err
	}
	var stdin io.WriteCloser
	if p.StdinPipe || p.StdinData != "" {
		stdin, err = cmd.StdinPipe()
		if err != nil {
			return 0, err
		}
	}
	if err := cmd.Start(); err != nil {
		return 0, err
	}
	entry := &procEntry{cmd: cmd, stdin: stdin}
	m.mu.Lock()
	m.procs[p.ID] = entry
	m.mu.Unlock()

	if p.StdinData != "" && stdin != nil {
		go func() {
			entry.mu.Lock()
			defer entry.mu.Unlock()
			if entry.stdin == nil {
				return
			}
			_, _ = io.WriteString(entry.stdin, p.StdinData)
			if !p.StdinPipe {
				_ = entry.stdin.Close()
				entry.stdin = nil
			}
		}()
	}

	go func() {
		var wg sync.WaitGroup
		wg.Add(2)
		pump := func(kind string, r io.Reader) {
			defer wg.Done()
			buf := make([]byte, 32*1024)
			for {
				n, rerr := r.Read(buf)
				if n > 0 {
					emit(Event{ID: p.ID, Kind: kind, DataB64: base64.StdEncoding.EncodeToString(buf[:n])})
				}
				if rerr != nil {
					return
				}
			}
		}
		go pump("stdout", stdout)
		go pump("stderr", stderr)
		wg.Wait()
		werr := cmd.Wait()
		code := 0
		var sigStr *string
		if werr != nil {
			var ee *exec.ExitError
			if errors.As(werr, &ee) {
				if ws, ok := ee.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
					s := ws.Signal().String()
					sigStr = &s
					code = -1
				} else {
					code = ee.ExitCode()
				}
			} else {
				code = -1
			}
		}
		entry.mu.Lock()
		entry.exited = true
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

// WriteStdin delivers base64 bytes (and optional EOF) to a running exec process.
func (m *Manager) WriteStdin(id, dataB64 string, eof bool) error {
	m.mu.Lock()
	entry := m.procs[id]
	m.mu.Unlock()
	if entry == nil {
		return errors.New("process not found")
	}
	entry.mu.Lock()
	defer entry.mu.Unlock()
	if entry.stdin == nil {
		return errors.New("stdin not piped")
	}
	if dataB64 != "" {
		raw, err := base64.StdEncoding.DecodeString(dataB64)
		if err != nil {
			return err
		}
		if _, err := entry.stdin.Write(raw); err != nil {
			return err
		}
	}
	if eof && entry.ptyMaster == nil {
		_ = entry.stdin.Close()
		entry.stdin = nil
	}
	return nil
}

// Kill terminates a running process group (SIGTERM, escalating to SIGKILL after graceMs).
func (m *Manager) Kill(id string, graceMs int) error {
	m.mu.Lock()
	entry := m.procs[id]
	m.mu.Unlock()
	if entry == nil || entry.cmd.Process == nil {
		return nil
	}
	pid := entry.cmd.Process.Pid
	entry.mu.Lock()
	var fgPgid int
	if entry.ptyMaster != nil && !entry.inContainer {
		if g, err := getPTYForegroundPgid(entry.ptyMaster); err == nil && g > 0 && g != pid {
			fgPgid = g
		}
	}
	entry.mu.Unlock()
	if fgPgid > 0 {
		_ = syscall.Kill(-fgPgid, syscall.SIGTERM)
	}
	_ = syscall.Kill(-pid, syscall.SIGTERM)
	if graceMs <= 0 {
		graceMs = 1500
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Duration(graceMs)*time.Millisecond)
		defer cancel()
		<-ctx.Done()
		entry.mu.Lock()
		done := entry.exited
		entry.mu.Unlock()
		if !done {
			if fgPgid > 0 {
				_ = syscall.Kill(-fgPgid, syscall.SIGKILL)
			}
			_ = syscall.Kill(-pid, syscall.SIGKILL)
		}
	}()
	return nil
}
