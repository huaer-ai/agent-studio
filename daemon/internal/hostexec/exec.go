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

	exited atomic.Bool
	reaped atomic.Bool

	ptySubMu      sync.Mutex
	ptySubs       map[uint64]func(Event)
	ptyNextSub    uint64
	ptyRing       []Event
	ptyRingBytes  int
	ptyNextSeq    uint64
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
		// The container id is placed before argv in `docker exec`; a value starting with "-" would be read as a flag.
		if !proto.ValidContainerID(p.ContainerID) {
			return nil, "", errors.New("invalid-container-id")
		}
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
	if p.Env != nil {
		cmd.Env = buildEnv(p.Env)
	}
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
	res, err := m.ReserveStart(p)
	if err != nil {
		return 0, nil, err
	}
	return m.RunReserved(res, emit)
}

// RunReserved completes slow exec setup and launches a process previously claimed via ReserveStart (B1, B2).
func (m *Manager) RunReserved(res *StartReservation, emit func(Event)) (int, func(), error) {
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
		entry.reaped.Store(true)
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
	cmd, resolvedHost, err := m.buildCommandInternal(p, pgidFile)
	if err != nil {
		releaseEntry()
		return 0, nil, err
	}
	if p.PTY {
		return m.startPTY(cmd, p, entry, resolvedHost, pgidFile, emit)
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		releaseEntry()
		return 0, nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdout.Close()
		releaseEntry()
		return 0, nil, err
	}
	var stdin io.WriteCloser
	if p.StdinPipe || p.StdinData != "" {
		stdin, err = cmd.StdinPipe()
		if err != nil {
			_ = stdout.Close()
			_ = stderr.Close()
			releaseEntry()
			return 0, nil, err
		}
	}

	// Re-check killPending right before fork/exec so a kill that arrived during buildCommandInternal prevents spawning.
	m.mu.Lock()
	killedEarly = entry.killPending
	m.mu.Unlock()
	if killedEarly {
		_ = stdout.Close()
		_ = stderr.Close()
		if stdin != nil {
			_ = stdin.Close()
		}
		releaseEntry()
		entry.exited.Store(true)
		entry.reaped.Store(true)
		sig := "SIGTERM"
		if emit != nil {
			emit(Event{ID: p.ID, Kind: "exit", Signal: &sig})
		}
		return 0, nil, errors.New("exec-killed-before-start")
	}

	if err := cmd.Start(); err != nil {
		_ = stdout.Close()
		_ = stderr.Close()
		if stdin != nil {
			_ = stdin.Close()
		}
		releaseEntry()
		return 0, nil, err
	}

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

func (m *Manager) killEntry(entry *procEntry, graceMs int) {
	if entry == nil || entry.cmd == nil || entry.pid <= 0 || entry.reaped.Load() {
		return
	}
	pid := entry.pid
	fgPgidFn := getPTYForegroundPgidFn
	readFGPgid := func() int {
		if entry.inContainer || fgPgidFn == nil {
			return 0
		}
		entry.mu.Lock()
		defer entry.mu.Unlock()
		if entry.ptyMaster != nil && !entry.exited.Load() {
			if g, err := fgPgidFn(entry.ptyMaster); err == nil && g > 0 && g != pid {
				return g
			}
		}
		return 0
	}
	fgPgid := readFGPgid()
	useContainerTree := entry.inContainer && entry.containerPGIDFile != ""
	signalFn := signalExecContainerTreeFn
	if useContainerTree {
		// Send SIGTERM only inside the container so host `docker exec` stays alive until the
		// container process exits (or until graceMs elapses and escalates to SIGKILL).
		go signalFn(entry.dockerHost, entry.containerID, entry.containerPGIDFile, "TERM", false)
	} else {
		if fgPgid > 0 && !entry.reaped.Load() {
			_ = syscall.Kill(-fgPgid, syscall.SIGTERM)
		}
		if !entry.reaped.Load() {
			_ = syscall.Kill(-pid, syscall.SIGTERM)
		}
	}
	if graceMs <= 0 {
		graceMs = 1500
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Duration(graceMs)*time.Millisecond)
		defer cancel()
		<-ctx.Done()
		if !entry.reaped.Load() {
			if useContainerTree {
				signalFn(entry.dockerHost, entry.containerID, entry.containerPGIDFile, "KILL", true)
			}
			// Re-query the current PTY foreground pgid at SIGKILL time instead of signaling a stale t=0 pgid (#226).
			curFGPgid := readFGPgid()
			if curFGPgid > 0 && !entry.reaped.Load() {
				_ = syscall.Kill(-curFGPgid, syscall.SIGKILL)
			}
			if !entry.reaped.Load() {
				_ = syscall.Kill(-pid, syscall.SIGKILL)
			}
		}
	}()
}
