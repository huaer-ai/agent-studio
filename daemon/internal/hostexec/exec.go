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
	"sync"
	"sync/atomic"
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
	Seq      uint64  `json:"seq,omitempty"`
	Kind     string  `json:"kind"` // stdout | stderr | exit
	DataB64  string  `json:"data_b64,omitempty"`
	ExitCode *int    `json:"exit_code,omitempty"`
	Signal   *string `json:"signal,omitempty"`
}

// PTYAttachResult is returned by exec.attach when re-subscribing to a surviving or recently exited PTY (#57.3).
type PTYAttachResult struct {
	ID        string  `json:"id"`
	Alive     bool    `json:"alive"`
	PID       int     `json:"pid,omitempty"`
	LastSeq   uint64  `json:"last_seq"`
	Truncated bool    `json:"truncated"`
	Events    []Event `json:"events"`
}

// PTYSessionSummary describes one active or recently exited PTY session.
type PTYSessionSummary struct {
	ID      string `json:"id"`
	Alive   bool   `json:"alive"`
	PID     int    `json:"pid,omitempty"`
	LastSeq uint64 `json:"last_seq"`
}

type stdinMsg struct {
	data []byte
	eof  bool
}

type procEntry struct {
	mu                sync.Mutex // protects ptyMaster ioctls & close only (never held during stdin writes)
	id                string
	cmd               *exec.Cmd
	pid               int
	ptyMaster         *os.File
	inContainer       bool
	containerID       string
	dockerHost        string
	containerPGIDFile string

	stdinMu     sync.Mutex
	stdinCh     chan stdinMsg
	stdinClosed bool

	exited atomic.Bool
	reaped atomic.Bool

	ptySubMu      sync.Mutex
	ptySubs       map[uint64]func(Event)
	ptyNextSub    uint64
	ptyRing       []Event
	ptyRingBytes  int
	ptyNextSeq    uint64
	ptyTruncated  bool
	ptyFinishedAt time.Time
}

// Manager tracks active short-lived host data-plane processes (Git, rg, tools) and persistent PTYs.
type Manager struct {
	mu              sync.Mutex
	procs           map[string]*procEntry
	ptyArchive      map[string]*procEntry
	ptyArchiveOrder []string
	dockerHost      func(context.Context) (string, error)
}

func NewManager() *Manager {
	return &Manager{
		procs:      make(map[string]*procEntry),
		ptyArchive: make(map[string]*procEntry),
	}
}

// WithDockerHost pins `docker exec` to the same Docker engine endpoint resolved by sandbox.Manager.
func (m *Manager) WithDockerHost(fn func(context.Context) (string, error)) *Manager {
	m.dockerHost = fn
	return m
}

// BuildCommand builds the exec.Cmd for a host or sandbox container process (exported for cross-package engine tests).
func (m *Manager) BuildCommand(p StartParams) (*exec.Cmd, error) {
	cmd, _, err := m.buildCommandInternal(p, "")
	return cmd, err
}

func (m *Manager) buildCommandInternal(p StartParams, pgidFile string) (*exec.Cmd, string, error) {
	if p.ID == "" || len(p.Argv) == 0 {
		return nil, "", errors.New("id and argv are required")
	}
	if p.ContainerID != "" {
		args := make([]string, 0, 12+len(p.Argv))
		resolvedHost := ""
		if m.dockerHost != nil {
			host, err := m.dockerHost(context.Background())
			if err != nil {
				return nil, "", err
			}
			if host != "" {
				resolvedHost = host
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
		if pgidFile != "" && !p.PTY {
			args = append(args, wrapExecContainerPGID(pgidFile, p.Argv)...)
		} else {
			args = append(args, p.Argv...)
		}
		return exec.Command("docker", args...), resolvedHost, nil
	}
	cmd := exec.Command(p.Argv[0], p.Argv[1:]...)
	if p.Cwd != "" {
		cmd.Dir = p.Cwd
	}
	if p.Env != nil {
		cmd.Env = buildEnv(p.Env)
	}
	return cmd, "", nil
}

func (e *procEntry) startStdinWriter(w io.WriteCloser, closeOnEOF bool) {
	ch := make(chan stdinMsg, 32)
	e.stdinMu.Lock()
	e.stdinCh = ch
	e.stdinMu.Unlock()
	go func() {
		for msg := range ch {
			if len(msg.data) > 0 {
				if _, err := w.Write(msg.data); err != nil {
					e.closeStdinQueue()
					if closeOnEOF {
						_ = w.Close()
					}
					return
				}
			}
			if msg.eof {
				e.closeStdinQueue()
				if closeOnEOF {
					_ = w.Close()
				}
				return
			}
		}
		if closeOnEOF {
			_ = w.Close()
		}
	}()
}

func (e *procEntry) closeStdinQueue() {
	e.stdinMu.Lock()
	if !e.stdinClosed && e.stdinCh != nil {
		e.stdinClosed = true
		close(e.stdinCh)
	}
	e.stdinMu.Unlock()
}

func (e *procEntry) enqueueStdin(data []byte, eof bool) error {
	e.stdinMu.Lock()
	defer e.stdinMu.Unlock()
	if e.stdinCh == nil {
		return errors.New("stdin not piped")
	}
	if e.stdinClosed {
		return errors.New("stdin-closed")
	}
	select {
	case e.stdinCh <- stdinMsg{data: data, eof: eof}:
		if eof {
			e.stdinClosed = true
			close(e.stdinCh)
		}
		return nil
	default:
		return errors.New("stdin-full: process is not reading stdin")
	}
}

// Start spawns a process (pipe or real Linux PTY when p.PTY=true) and streams stdout/stderr/exit notifications via emit.
func (m *Manager) Start(p StartParams, emit func(Event)) (int, error) {
	pid, _, err := m.StartWithUnsub(p, emit)
	return pid, err
}

// StartWithUnsub spawns a process and returns an optional unsubscribe hook for persistent PTY streams (#57.3).
func (m *Manager) StartWithUnsub(p StartParams, emit func(Event)) (int, func(), error) {
	if p.ID == "" || len(p.Argv) == 0 {
		return 0, nil, errors.New("id and argv are required")
	}
	// Reserve p.ID up-front to reject duplicate active IDs atomically (#57.5).
	placeholder := &procEntry{id: p.ID}
	m.mu.Lock()
	if _, exists := m.procs[p.ID]; exists {
		m.mu.Unlock()
		return 0, nil, errors.New("exec-already-exists")
	}
	m.procs[p.ID] = placeholder
	m.mu.Unlock()
	releasePlaceholder := func() {
		m.mu.Lock()
		if m.procs[p.ID] == placeholder {
			delete(m.procs, p.ID)
		}
		m.mu.Unlock()
	}

	pgidFile := ""
	if p.ContainerID != "" && !p.PTY {
		pgidFile = execContainerPGIDFile(p.ID)
	}
	cmd, resolvedHost, err := m.buildCommandInternal(p, pgidFile)
	if err != nil {
		releasePlaceholder()
		return 0, nil, err
	}
	if p.PTY {
		return m.startPTY(cmd, p, placeholder, resolvedHost, emit)
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		releasePlaceholder()
		return 0, nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdout.Close()
		releasePlaceholder()
		return 0, nil, err
	}
	var stdin io.WriteCloser
	if p.StdinPipe || p.StdinData != "" {
		stdin, err = cmd.StdinPipe()
		if err != nil {
			_ = stdout.Close()
			_ = stderr.Close()
			releasePlaceholder()
			return 0, nil, err
		}
	}
	if err := cmd.Start(); err != nil {
		_ = stdout.Close()
		_ = stderr.Close()
		if stdin != nil {
			_ = stdin.Close()
		}
		releasePlaceholder()
		return 0, nil, err
	}
	entry := &procEntry{
		id:                p.ID,
		cmd:               cmd,
		pid:               cmd.Process.Pid,
		inContainer:       p.ContainerID != "",
		containerID:       p.ContainerID,
		dockerHost:        resolvedHost,
		containerPGIDFile: pgidFile,
	}
	if stdin != nil {
		entry.startStdinWriter(stdin, true)
		if p.StdinData != "" {
			_ = entry.enqueueStdin([]byte(p.StdinData), !p.StdinPipe)
		}
	}
	m.mu.Lock()
	m.procs[p.ID] = entry
	m.mu.Unlock()

	go func() {
		var wg sync.WaitGroup
		wg.Add(2)
		pump := func(kind string, r io.Reader) {
			defer wg.Done()
			buf := make([]byte, 32*1024)
			for {
				n, rerr := r.Read(buf)
				if n > 0 && emit != nil {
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
		entry.reaped.Store(true)
		entry.exited.Store(true)
		entry.closeStdinQueue()
		code, sigStr := waitResult(werr)
		m.mu.Lock()
		if m.procs[p.ID] == entry {
			delete(m.procs, p.ID)
		}
		m.mu.Unlock()
		var exitPtr *int
		if sigStr == nil {
			exitPtr = &code
		}
		if emit != nil {
			emit(Event{ID: p.ID, Kind: "exit", ExitCode: exitPtr, Signal: sigStr})
		}
	}()
	return entry.pid, nil, nil
}

// WriteStdin delivers base64 bytes (and optional EOF) non-blockingly via per-process writer queue (#65).
func (m *Manager) WriteStdin(id, dataB64 string, eof bool) error {
	m.mu.Lock()
	entry := m.procs[id]
	m.mu.Unlock()
	if entry == nil || entry.cmd == nil {
		return errors.New("process not found")
	}
	var raw []byte
	if dataB64 != "" {
		var err error
		raw, err = base64.StdEncoding.DecodeString(dataB64)
		if err != nil {
			return err
		}
	}
	if entry.ptyMaster != nil {
		eof = false
	}
	return entry.enqueueStdin(raw, eof)
}

// Kill terminates a running process group (SIGTERM -> SIGKILL) without acquiring stdin locks or signaling reaped PGIDs (#57, #65).
func (m *Manager) Kill(id string, graceMs int) error {
	m.mu.Lock()
	entry := m.procs[id]
	m.mu.Unlock()
	if entry == nil || entry.cmd == nil || entry.pid <= 0 || entry.reaped.Load() {
		return nil
	}
	pid := entry.pid
	var fgPgid int
	if !entry.inContainer {
		entry.mu.Lock()
		if entry.ptyMaster != nil && !entry.exited.Load() {
			if g, err := getPTYForegroundPgid(entry.ptyMaster); err == nil && g > 0 && g != pid {
				fgPgid = g
			}
		}
		entry.mu.Unlock()
	}
	if entry.inContainer && entry.containerPGIDFile != "" {
		go signalExecContainerTree(entry.dockerHost, entry.containerID, entry.containerPGIDFile, "TERM", false)
	}
	if fgPgid > 0 && !entry.reaped.Load() {
		_ = syscall.Kill(-fgPgid, syscall.SIGTERM)
	}
	if !entry.reaped.Load() {
		_ = syscall.Kill(-pid, syscall.SIGTERM)
	}
	if graceMs <= 0 {
		graceMs = 1500
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Duration(graceMs)*time.Millisecond)
		defer cancel()
		<-ctx.Done()
		if !entry.reaped.Load() {
			if entry.inContainer && entry.containerPGIDFile != "" {
				signalExecContainerTree(entry.dockerHost, entry.containerID, entry.containerPGIDFile, "KILL", true)
			}
			if fgPgid > 0 && !entry.reaped.Load() {
				_ = syscall.Kill(-fgPgid, syscall.SIGKILL)
			}
			if !entry.reaped.Load() {
				_ = syscall.Kill(-pid, syscall.SIGKILL)
			}
		}
	}()
	return nil
}
