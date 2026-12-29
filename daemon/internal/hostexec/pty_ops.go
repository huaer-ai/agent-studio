package hostexec

import (
	"encoding/base64"
	"errors"
	"os/exec"
	"syscall"
	"time"
)

const (
	ptyRingMaxBytes  = 2 * 1024 * 1024
	ptyArchiveMaxLen = 64
)

func (e *procEntry) appendPTYEvent(ev Event) {
	e.ptySubMu.Lock()
	e.ptyNextSeq++
	ev.Seq = e.ptyNextSeq
	evSize := len(ev.DataB64) + 64
	e.ptyRing = append(e.ptyRing, ev)
	e.ptyRingBytes += evSize
	for len(e.ptyRing) > 1 && e.ptyRingBytes > ptyRingMaxBytes {
		dropped := e.ptyRing[0]
		e.ptyRing = e.ptyRing[1:]
		e.ptyRingBytes -= len(dropped.DataB64) + 64
	}
	if ev.Kind == "exit" {
		e.exited.Store(true)
	}
	subs := make([]*ptySubscriber, 0, len(e.ptySubs))
	for _, sub := range e.ptySubs {
		subs = append(subs, sub)
	}
	if ev.Kind == "exit" {
		for k := range e.ptySubs {
			delete(e.ptySubs, k)
		}
	}
	e.ptySubMu.Unlock()
	for _, sub := range subs {
		sub.enqueue(ev)
	}
}

func (e *procEntry) addPTYSubscriber(fn func(Event)) func() {
	if fn == nil {
		return nil
	}
	sub := newPTYSubscriber(fn)
	e.ptySubMu.Lock()
	if e.ptySubs == nil {
		e.ptySubs = make(map[uint64]*ptySubscriber)
	}
	e.ptyNextSub++
	subID := e.ptyNextSub
	e.ptySubs[subID] = sub
	e.ptySubMu.Unlock()
	return func() {
		e.ptySubMu.Lock()
		delete(e.ptySubs, subID)
		e.ptySubMu.Unlock()
		sub.close()
	}
}

func (e *procEntry) snapshotPTY(lastSeq uint64, subFn func(Event)) (PTYAttachResult, func()) {
	e.ptySubMu.Lock()
	var unsub func()
	if subFn != nil && !e.exited.Load() {
		if e.ptySubs == nil {
			e.ptySubs = make(map[uint64]*ptySubscriber)
		}
		sub := newPTYSubscriber(subFn)
		e.ptyNextSub++
		subID := e.ptyNextSub
		e.ptySubs[subID] = sub
		unsub = func() {
			e.ptySubMu.Lock()
			delete(e.ptySubs, subID)
			e.ptySubMu.Unlock()
			sub.close()
		}
	}
	truncated := false
	if len(e.ptyRing) > 0 {
		oldest := e.ptyRing[0].Seq
		if oldest > 1 && lastSeq < oldest-1 {
			truncated = true
		}
	}
	events := make([]Event, 0, len(e.ptyRing))
	for _, ev := range e.ptyRing {
		if ev.Seq > lastSeq {
			events = append(events, ev)
		}
	}
	res := PTYAttachResult{
		ID:        e.id,
		Alive:     !e.exited.Load(),
		PID:       e.pid,
		LastSeq:   e.ptyNextSeq,
		Truncated: truncated,
		Events:    events,
	}
	e.ptySubMu.Unlock()
	return res, unsub
}

func (m *Manager) archivePTYLocked(id string, entry *procEntry) {
	if m.ptyArchive == nil {
		m.ptyArchive = make(map[string]*procEntry)
	}
	entry.ptyFinishedAt = time.Now()
	if _, exists := m.ptyArchive[id]; !exists {
		if len(m.ptyArchiveOrder) >= ptyArchiveMaxLen {
			evict := m.ptyArchiveOrder[0]
			m.ptyArchiveOrder = m.ptyArchiveOrder[1:]
			delete(m.ptyArchive, evict)
		}
		m.ptyArchiveOrder = append(m.ptyArchiveOrder, id)
	}
	m.ptyArchive[id] = entry
}

func (m *Manager) removePTYArchiveOrderLocked(id string) {
	n := 0
	for _, cur := range m.ptyArchiveOrder {
		if cur != id {
			m.ptyArchiveOrder[n] = cur
			n++
		}
	}
	m.ptyArchiveOrder = m.ptyArchiveOrder[:n]
}

func (m *Manager) startPTY(cmd *exec.Cmd, p StartParams, entry *procEntry, resolvedHost, pgidFile string, emit func(Event)) (int, func(), error) {
	releaseEntry := func() {
		entry.closeStdinQueue()
		m.mu.Lock()
		if m.procs[p.ID] == entry {
			delete(m.procs, p.ID)
		}
		m.mu.Unlock()
	}
	master, slave, err := openPTY(p.Cols, p.Rows)
	if err != nil {
		releaseEntry()
		return 0, nil, err
	}
	m.mu.Lock()
	killedEarly := entry.killPending
	m.mu.Unlock()
	if killedEarly {
		_ = slave.Close()
		_ = master.Close()
		releaseEntry()
		entry.exited.Store(true)
		entry.markReaped()
		sig := "SIGTERM"
		if emit != nil {
			emit(Event{ID: p.ID, Kind: "exit", Signal: &sig})
		}
		return 0, nil, errors.New("exec-killed-before-start")
	}
	cmd.Stdin = slave
	cmd.Stdout = slave
	cmd.Stderr = slave
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true, Ctty: 0}
	if err := cmd.Start(); err != nil {
		_ = slave.Close()
		_ = master.Close()
		releaseEntry()
		return 0, nil, err
	}
	// Close slave fd in parent immediately so master reads receive EIO/EOF once the child exits.
	_ = slave.Close()

	m.mu.Lock()
	entry.cmd = cmd
	entry.pid = cmd.Process.Pid
	entry.ptyMaster = master
	entry.inContainer = p.ContainerID != ""
	entry.containerID = p.ContainerID
	entry.dockerHost = resolvedHost
	entry.containerPGIDFile = pgidFile
	entry.ptySubs = make(map[uint64]*ptySubscriber)
	entry.starting = false
	killNow := entry.killPending
	graceMs := entry.killGraceMs
	delete(m.ptyArchive, p.ID)
	m.removePTYArchiveOrderLocked(p.ID)
	m.mu.Unlock()

	unsub := entry.addPTYSubscriber(emit)
	entry.startStdinWriter(master, false)
	if killNow {
		m.killEntry(entry, graceMs)
	}
	cleanupPGIDFn := cleanupExecContainerPGIDFn

	go func() {
		buf := make([]byte, 32*1024)
		for {
			n, rerr := master.Read(buf)
			if n > 0 {
				entry.appendPTYEvent(Event{ID: p.ID, Kind: "stdout", DataB64: base64.StdEncoding.EncodeToString(buf[:n])})
			}
			if rerr != nil {
				break
			}
		}
		werr := cmd.Wait()
		entry.markReaped()
		entry.closeStdinQueue()
		code, sigStr := waitResult(werr)
		entry.mu.Lock()
		if entry.ptyMaster != nil {
			_ = entry.ptyMaster.Close()
			entry.ptyMaster = nil
		}
		entry.mu.Unlock()
		var exitPtr *int
		if sigStr == nil {
			exitPtr = &code
		}
		// #198: appendPTYEvent atomically sets exited=true under ptySubMu alongside appending "exit" so snapshotPTY never misses it.
		entry.appendPTYEvent(Event{ID: p.ID, Kind: "exit", ExitCode: exitPtr, Signal: sigStr})
		m.mu.Lock()
		if m.procs[p.ID] == entry {
			delete(m.procs, p.ID)
		}
		m.archivePTYLocked(p.ID, entry)
		m.mu.Unlock()
		if entry.inContainer && entry.containerPGIDFile != "" && cleanupPGIDFn != nil {
			go cleanupPGIDFn(entry.dockerHost, entry.containerID, entry.containerPGIDFile)
		}
	}()
	return entry.pid, unsub, nil
}

// AttachPTY replays buffered PTY output/exit events after lastSeq and subscribes emit to live output (#57.3, #198).
func (m *Manager) AttachPTY(id string, lastSeq uint64, emit func(Event)) (PTYAttachResult, func(), error) {
	m.mu.Lock()
	entry := m.procs[id]
	if entry == nil {
		entry = m.ptyArchive[id]
	}
	if entry == nil || entry.starting || entry.cmd == nil {
		m.mu.Unlock()
		return PTYAttachResult{}, nil, errors.New("process not found")
	}
	hasPTY := entry.isPTY && entry.ptySubs != nil
	m.mu.Unlock()
	if !hasPTY {
		return PTYAttachResult{}, nil, errors.New("pty-not-supported: process was not started with a PTY")
	}
	res, unsub := entry.snapshotPTY(lastSeq, emit)
	return res, unsub, nil
}

// ListPTY returns all live and recently exited PTY sessions for reconnect discovery (#57.3).
func (m *Manager) ListPTY() []PTYSessionSummary {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]PTYSessionSummary, 0, len(m.procs)+len(m.ptyArchive))
	for _, entry := range m.procs {
		if entry == nil || entry.starting || entry.cmd == nil || entry.ptySubs == nil {
			continue
		}
		entry.ptySubMu.Lock()
		seq := entry.ptyNextSeq
		entry.ptySubMu.Unlock()
		out = append(out, PTYSessionSummary{ID: entry.id, Alive: !entry.exited.Load(), PID: entry.pid, LastSeq: seq})
	}
	for _, id := range m.ptyArchiveOrder {
		entry := m.ptyArchive[id]
		if entry == nil || entry.ptySubs == nil {
			continue
		}
		entry.ptySubMu.Lock()
		seq := entry.ptyNextSeq
		entry.ptySubMu.Unlock()
		out = append(out, PTYSessionSummary{ID: entry.id, Alive: false, PID: entry.pid, LastSeq: seq})
	}
	return out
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

func (m *Manager) lookupStartedProc(id string) *procEntry {
	m.mu.Lock()
	entry := m.procs[id]
	if entry == nil || entry.starting || entry.cmd == nil {
		entry = nil
	}
	m.mu.Unlock()
	return entry
}

// Resize updates the kernel PTY window dimensions (TIOCSWINSZ) and delivers SIGWINCH (#14, #198).
func (m *Manager) Resize(id string, cols, rows int) error {
	entry := m.lookupStartedProc(id)
	if entry == nil {
		return errors.New("process not found")
	}
	entry.mu.Lock()
	defer entry.mu.Unlock()
	if entry.reaped.Load() || entry.exited.Load() {
		return errors.New("process already exited")
	}
	if entry.ptyMaster == nil {
		return errors.New("pty-not-supported: process was not started with a PTY")
	}
	return setPTYSize(entry.ptyMaster, cols, rows)
}

// SignalForeground sends signalName to the PTY's foreground process group (TIOCGPGRP) (#14, #198).
func (m *Manager) SignalForeground(id, signalName string) (int, string, error) {
	sig, canon, err := parseSignalName(signalName)
	if err != nil {
		return 0, "", err
	}
	entry := m.lookupStartedProc(id)
	if entry == nil {
		return 0, "", errors.New("process not found")
	}
	entry.mu.Lock()
	defer entry.mu.Unlock()
	if entry.reaped.Load() || entry.exited.Load() {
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
	entry := m.lookupStartedProc(id)
	if entry == nil {
		return nil, errors.New("process not found")
	}
	entry.mu.Lock()
	defer entry.mu.Unlock()
	if entry.reaped.Load() || entry.exited.Load() {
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
