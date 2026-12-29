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

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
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

	stdinAllowed bool
	isPTY        bool
	stdinQ       *stdinQueue

	starting    bool // protected by Manager.mu
	killPending bool // protected by Manager.mu (B2: kill arrived while exec.start was spawning)
	killGraceMs int  // protected by Manager.mu

	exited     atomic.Bool
	reaped     atomic.Bool
	reapedOnce sync.Once
	reapedCh   chan struct{}

	ptySubMu      sync.Mutex
	ptySubs       map[uint64]*ptySubscriber
	ptyNextSub    uint64
	ptyRing       []Event
	ptyRingBytes  int
	ptyNextSeq    uint64
	ptyFinishedAt time.Time
}

// ContainerGuardFunc validates that containerID is a running, managed sandbox container before `docker exec` (DAEMON-SEC-03).
type ContainerGuardFunc func(ctx context.Context, containerID string) error

// Manager tracks active short-lived host data-plane processes (Git, rg, tools) and persistent PTYs.
type Manager struct {
	mu              sync.Mutex
	procs           map[string]*procEntry
	ptyArchive      map[string]*procEntry
	ptyArchiveOrder []string
	dockerHost      func(context.Context) (string, error)
	containerGuard  ContainerGuardFunc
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

// WithContainerGuard verifies managed container invariants before every `docker exec` (DAEMON-SEC-03).
func (m *Manager) WithContainerGuard(fn ContainerGuardFunc) *Manager {
	m.containerGuard = fn
	return m
}

// BuildCommand builds the exec.Cmd for a host or sandbox container process (exported for cross-package engine tests).
func (m *Manager) BuildCommand(p StartParams) (*exec.Cmd, error) {
	cmd, _, err := m.buildCommandInternal(context.Background(), p, "")
	return cmd, err
}

func (m *Manager) buildCommandInternal(ctx context.Context, p StartParams, pgidFile string) (*exec.Cmd, string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if p.ID == "" || len(p.Argv) == 0 {
		return nil, "", errors.New("id and argv are required")
	}
	if p.ContainerID != "" {
		// The container id is placed before argv in `docker exec`; a value starting with "-" would be read as a flag.
		if !proto.ValidContainerID(p.ContainerID) {
			return nil, "", errors.New("invalid-container-id")
		}
		if m.containerGuard != nil {
			if err := m.containerGuard(ctx, p.ContainerID); err != nil {
				return nil, "", err
			}
		}
		args := make([]string, 0, 12+len(p.Argv))
		resolvedHost := ""
		if m.dockerHost != nil {
			host, err := m.dockerHost(ctx)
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
			if v != nil && validEnvKey(k) {
				args = append(args, "-e", k+"="+*v)
			}
		}
		args = append(args, p.ContainerID)
		if pgidFile != "" {
			if p.PTY {
				args = append(args, wrapExecContainerPTYPGID(pgidFile, p.Argv)...)
			} else {
				args = append(args, wrapExecContainerPGID(pgidFile, p.Argv)...)
			}
		} else {
			args = append(args, p.Argv...)
		}
		return exec.Command("docker", args...), resolvedHost, nil
	}
	cmd := exec.Command(p.Argv[0], p.Argv[1:]...)
	if p.Cwd != "" {
		cmd.Dir = p.Cwd
	}
	// DAEMON-SEC-10: Always construct scrubbed child env so daemon-only secrets like AGENT_STUDIO_HOST_TOKEN are never inherited.
	cmd.Env = buildEnv(p.Env)
	return cmd, "", nil
}

func (e *procEntry) startStdinWriter(w io.WriteCloser, closeOnEOF bool) {
	if e.stdinQ != nil {
		e.stdinQ.startWriter(w, closeOnEOF)
	}
}

func (e *procEntry) closeStdinQueue() {
	if e.stdinQ != nil {
		e.stdinQ.close()
	}
}

func (e *procEntry) enqueueStdin(data []byte, eof bool) error {
	if !e.stdinAllowed || e.stdinQ == nil {
		return errors.New("stdin not piped")
	}
	return e.stdinQ.enqueue(data, eof)
}

// Start spawns a process (pipe or real Linux PTY when p.PTY=true) and streams stdout/stderr/exit notifications via emit.
func (m *Manager) Start(p StartParams, emit func(Event)) (int, error) {
	pid, _, err := m.StartWithUnsub(p, emit)
	return pid, err
}

// StartWithUnsub spawns a process and returns an optional unsubscribe hook for persistent PTY streams (#57.3).
func (m *Manager) StartWithUnsub(p StartParams, emit func(Event)) (int, func(), error) {
	return m.StartWithUnsubContext(context.Background(), p, emit)
}

func (m *Manager) StartWithUnsubContext(ctx context.Context, p StartParams, emit func(Event)) (int, func(), error) {
	res, err := m.ReserveStart(p)
	if err != nil {
		return 0, nil, err
	}
	return m.RunReservedContext(ctx, res, emit)
}

// RunReserved completes slow exec setup and launches a process previously claimed via ReserveStart (B1, B2).
func (m *Manager) RunReserved(res *StartReservation, emit func(Event)) (int, func(), error) {
	return m.RunReservedContext(context.Background(), res, emit)
}

func (m *Manager) RunReservedContext(ctx context.Context, res *StartReservation, emit func(Event)) (int, func(), error) {
	p := res.params
	entry := res.entry
	releaseEntry := func() {
		entry.closeStdinQueue()
		m.mu.Lock()
		if m.procs[p.ID] == entry {
			delete(m.procs, p.ID)
		}
		m.mu.Unlock()
	}

	m.mu.Lock()
	killedEarly := entry.killPending
	m.mu.Unlock()
	if killedEarly {
		releaseEntry()
		entry.exited.Store(true)
		entry.markReaped()
		sig := "SIGTERM"
		if emit != nil {
			emit(Event{ID: p.ID, Kind: "exit", Signal: &sig})
		}
		return 0, nil, errors.New("exec-killed-before-start")
	}

	pgidFile := ""
	if p.ContainerID != "" {
		pgidFile = execContainerPGIDFile(p.ID)
	}
	cmd, resolvedHost, err := m.buildCommandInternal(ctx, p, pgidFile)
	if err != nil {
		releaseEntry()
		return 0, nil, err
	}
	if p.PTY {
		return m.startPTY(cmd, p, entry, resolvedHost, pgidFile, emit)
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		releaseEntry()
		return 0, nil, err
	}
	stderrR, stderrW, err := os.Pipe()
	if err != nil {
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		releaseEntry()
		return 0, nil, err
	}
	cmd.Stdout = stdoutW
	cmd.Stderr = stderrW
	var stdin io.WriteCloser
	closeAll := func() {
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		_ = stderrR.Close()
		_ = stderrW.Close()
		if stdin != nil {
			_ = stdin.Close()
		}
	}
	if p.StdinPipe || p.StdinData != "" {
		stdin, err = cmd.StdinPipe()
		if err != nil {
			closeAll()
			releaseEntry()
			return 0, nil, err
		}
	}

	// Re-check killPending right before fork/exec so a kill that arrived during buildCommandInternal prevents spawning.
	m.mu.Lock()
	killedEarly = entry.killPending
	m.mu.Unlock()
	if killedEarly {
		closeAll()
		releaseEntry()
		entry.exited.Store(true)
		entry.markReaped()
		sig := "SIGTERM"
		if emit != nil {
			emit(Event{ID: p.ID, Kind: "exit", Signal: &sig})
		}
		return 0, nil, errors.New("exec-killed-before-start")
	}

	if ctx != nil && ctx.Err() != nil {
		closeAll()
		releaseEntry()
		return 0, nil, ctx.Err()
	}
	if err := cmd.Start(); err != nil {
		closeAll()
		releaseEntry()
		return 0, nil, err
	}
	_ = stdoutW.Close()
	_ = stderrW.Close()

	m.mu.Lock()
	entry.cmd = cmd
	entry.pid = cmd.Process.Pid
	entry.inContainer = p.ContainerID != ""
	entry.containerID = p.ContainerID
	entry.dockerHost = resolvedHost
	entry.containerPGIDFile = pgidFile
	entry.starting = false
	killNow := entry.killPending
	graceMs := entry.killGraceMs
	m.mu.Unlock()

	if stdin != nil {
		entry.startStdinWriter(stdin, true)
	}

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
		go pump("stdout", stdoutR)
		go pump("stderr", stderrR)
		readersDone := make(chan struct{})
		go func() { wg.Wait(); close(readersDone) }()
		// D-REL-09: Reap child via cmd.Wait() concurrently with os.Pipe drains so inherited grandchild FDs never hang exit.
		werr := cmd.Wait()
		entry.markReaped()
		select {
		case <-readersDone:
		case <-time.After(1500 * time.Millisecond):
			_ = stdoutR.Close()
			_ = stderrR.Close()
			<-readersDone
		}
		_ = stdoutR.Close()
		_ = stderrR.Close()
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
	if killNow {
		m.killEntry(entry, graceMs)
	}
	return entry.pid, nil, nil
}

// WriteStdin delivers base64 bytes (and optional EOF) non-blockingly in FIFO order via per-process writer queue (#65, B1).
func (m *Manager) WriteStdin(id, dataB64 string, eof bool) error {
	m.mu.Lock()
	entry := m.procs[id]
	m.mu.Unlock()
	if entry == nil {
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
	if entry.isPTY {
		eof = false
	}
	return entry.enqueueStdin(raw, eof)
}

// Kill terminates a running or still-starting process group (SIGTERM -> SIGKILL) without blocking or racing (#57, #65, B2).
func (m *Manager) Kill(id string, graceMs int) error {
	m.mu.Lock()
	entry := m.procs[id]
	if entry == nil {
		m.mu.Unlock()
		return nil
	}
	if entry.starting {
		entry.killPending = true
		entry.killGraceMs = graceMs
		m.mu.Unlock()
		return nil
	}
	m.mu.Unlock()
	m.killEntry(entry, graceMs)
	return nil
}
