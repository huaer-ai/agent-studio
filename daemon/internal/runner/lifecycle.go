package runner

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"syscall"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/ringbuf"
)

type startingRun struct {
	id          string
	envID       string
	backend     proto.BackendName
	model       string
	effort      string
	meta        runParentMeta
	buf         *ringbuf.Buffer
	setupCancel context.CancelFunc
	canceled    bool
}

func (sr *startingRun) summary() proto.AgentRunSummary {
	return proto.AgentRunSummary{
		RunID:           sr.id,
		EnvID:           sr.envID,
		Backend:         sr.backend,
		State:           proto.RunStatusAt(0),
		Model:           sr.model,
		ReasoningEffort: sr.effort,
		ParentSessionID: sr.meta.parentSessionID,
		ParentRunID:     sr.meta.parentRunID,
		Label:           sr.meta.label,
	}
}

// StartReservation holds a synchronously claimed run_id in Supervisor.starting so
// subsequent agent.cancel / agent.list / agent.attach frames observe it immediately.
type StartReservation struct {
	params          proto.AgentStartParams
	launchParams    proto.AgentStartParams
	backend         proto.BackendName
	selectedRoute   string
	upstreamModel   string
	effectiveModel  string
	effectiveEffort string
	inContainer     bool
	setupCtx        context.Context
	sr              *startingRun
}

// ReserveStart validates params and synchronously registers the run in Supervisor.starting
// before any slow setup (Docker probe, process launch) executes on a worker goroutine.
func (s *Supervisor) ReserveStart(p proto.AgentStartParams) (*StartReservation, error) {
	if strings.TrimSpace(p.RunID) == "" {
		return nil, errors.New("run_id is required")
	}
	if !proto.ValidBackend(p.Backend) {
		return nil, fmt.Errorf("unsupported backend: %s", p.Backend)
	}
	backend := proto.NormalizeBackend(p.Backend)
	if hErr := ValidateHarnessSpec(p.Harness, backend); hErr != nil {
		return nil, hErr
	}
	if pErr := ValidatePermissionMode(p.PermissionMode); pErr != nil {
		return nil, pErr
	}
	selectedRoute, upstreamModel, effectiveModel, effectiveEffort, routeErr := selectModelRoute(s.managedDir, backend, p.Model, p.ReasoningEffort)
	if routeErr != nil {
		return nil, routeErr
	}
	launchParams := p
	launchParams.Model = upstreamModel
	launchParams.ReasoningEffort = effectiveEffort

	setupCtx, setupCancel := context.WithTimeout(context.Background(), 5*time.Second)
	sr := &startingRun{
		id: p.RunID, envID: p.EnvID, backend: backend,
		model: effectiveModel, effort: effectiveEffort, meta: sanitizeRunMeta(p),
		buf: ringbuf.New(p.RunID, 2048), setupCancel: setupCancel,
	}
	s.mu.Lock()
	s.pruneTerminalLocked(time.Now())
	if s.starting == nil {
		s.starting = make(map[string]*startingRun)
	}
	if _, exists := s.runs[p.RunID]; exists {
		s.mu.Unlock()
		setupCancel()
		return nil, errors.New("run-already-exists")
	}
	if _, pending := s.starting[p.RunID]; pending {
		s.mu.Unlock()
		setupCancel()
		return nil, errors.New("run-already-exists")
	}
	if _, archived := s.terminalRuns[p.RunID]; archived {
		s.mu.Unlock()
		setupCancel()
		return nil, errors.New("run-already-exists")
	}
	if _, aborted := s.abortedRuns[p.RunID]; aborted {
		s.mu.Unlock()
		setupCancel()
		return nil, errors.New("run-already-exists")
	}
	delete(s.evictedRuns, p.RunID)
	s.starting[p.RunID] = sr
	s.mu.Unlock()
	return &StartReservation{
		params:          p,
		launchParams:    launchParams,
		backend:         backend,
		selectedRoute:   selectedRoute,
		upstreamModel:   upstreamModel,
		effectiveModel:  effectiveModel,
		effectiveEffort: effectiveEffort,
		inContainer:     p.ContainerID != "",
		setupCtx:        setupCtx,
		sr:              sr,
	}, nil
}

func (s *Supervisor) isStartingCanceled(sr *startingRun) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return sr.canceled
}

const maxAbortedReplayHistory = 256

func (s *Supervisor) storeAbortedLocked(runID string, run *ManagedProcess) {
	if s.abortedRuns == nil {
		s.abortedRuns = make(map[string]*ManagedProcess)
	}
	if _, exists := s.abortedRuns[runID]; !exists {
		if len(s.abortedOrder) >= maxAbortedReplayHistory {
			evict := s.abortedOrder[0]
			s.abortedOrder = s.abortedOrder[1:]
			delete(s.abortedRuns, evict)
			s.recordEvictedLocked(evict)
		}
		s.abortedOrder = append(s.abortedOrder, runID)
	}
	s.abortedRuns[runID] = run
}

func (s *Supervisor) finishProcessLocked(run *ManagedProcess, code int, errMsg string) func() {
	if run.exitedEmitted {
		return nil
	}
	run.exitedEmitted = true
	run.closeInputQueue()
	if errMsg != "" {
		run.errMsg = errMsg
	}
	run.exitCode = &code
	run.pendingApprovalID = ""
	run.pendingApprovalQueue = nil
	run.failPendingSwitchesLocked("process exited before confirming model switch")
	if run.status != proto.RunStatusAt(2) {
		if code == 0 {
			run.status = proto.RunStatusAt(1)
		} else {
			run.status = proto.RunStatusAt(3)
		}
	}
	finalStatus := run.status
	ev, subs := run.buf.AppendOnly("exited", map[string]any{"exit_code": code, "state": string(finalStatus)})
	run.exitSeq = ev.Seq
	return func() {
		s.archiveTerminalRun(run)
		ringbuf.Notify(ev, subs)
	}
}

var (
	cancelGracePeriod            = 2 * time.Second
	signalContainerProcessTreeFn = signalContainerProcessTree
)

func (s *Supervisor) abortFailedStart(run *ManagedProcess, runID string, reason error) {
	errMsg := ""
	if reason != nil {
		errMsg = reason.Error()
	}
	code := -1
	var containerKill func()
	run.mu.Lock()
	run.handshakePending = false
	run.preStartEvents = nil
	run.closeInputQueue()
	if run.stdin != nil {
		_ = run.stdin.Close()
		run.stdinClosed = true
	}
	if run.cmd != nil && run.cmd.Process != nil {
		run.forceKillSent = true
		if run.inContainer {
			sigFn := signalContainerProcessTreeFn
			dh, cid, pf, proc, cancelFn := run.dockerHost, run.containerID, run.containerPGIDFile, run.cmd.Process, run.cancel
			containerKill = func() {
				sigFn(dh, cid, pf, "KILL", true)
				_ = proc.Kill()
				cancelFn()
			}
		} else if !run.processWaitDone.Load() {
			signalHostProcessGroup(run.pid, syscall.SIGKILL)
		}
	}
	if containerKill == nil {
		run.cancel()
	}
	var notify func()
	if !run.exitedEmitted {
		run.exitedEmitted = true
		finalStatus := proto.RunStatusAt(3)
		if run.status == proto.RunStatusAt(2) {
			finalStatus = proto.RunStatusAt(2)
		}
		run.status = finalStatus
		run.exitCode = &code
		run.errMsg = errMsg
		ev, subs := run.buf.AppendOnly("exited", map[string]any{
			"exit_code": code,
			"state":     string(finalStatus),
			"error":     errMsg,
		})
		run.exitSeq = ev.Seq
		notify = func() { ringbuf.Notify(ev, subs) }
	} else if run.errMsg == "" {
		run.errMsg = errMsg
	}
	run.mu.Unlock()
	if containerKill != nil {
		go containerKill()
	}

	// Atomically move from active runs to replay-only abortedRuns under s.mu so List stays clean
	// while disconnected clients can still Attach and replay the terminal failure (I11).
	s.mu.Lock()
	s.storeAbortedLocked(runID, run)
	if s.runs[runID] == run {
		delete(s.runs, runID)
	}
	s.mu.Unlock()
	if notify != nil {
		notify()
	}
}

func (r *ManagedProcess) dispatchForceKillLocked(sigFn func(string, string, string, string, bool)) {
	r.forceKillSent = true
	if r.cmd == nil || r.cmd.Process == nil || r.processWaitDone.Load() {
		return
	}
	if r.inContainer {
		dh, cid, pf, proc := r.dockerHost, r.containerID, r.containerPGIDFile, r.cmd.Process
		go func() {
			sigFn(dh, cid, pf, "KILL", true)
			if !r.processWaitDone.Load() {
				_ = proc.Kill()
			}
			r.cancel()
		}()
		return
	}
	signalHostProcessGroup(r.pid, syscall.SIGKILL)
	r.cancel()
}

// Cancel stops a running or still-starting process cleanly without spawning canceled startups.
func (s *Supervisor) Cancel(p proto.AgentCancelParams) (proto.AgentCancelResult, error) {
	s.mu.Lock()
	run, _, evicted := s.lookupRunLocked(p.RunID)
	if run == nil {
		if evicted {
			s.mu.Unlock()
			return proto.AgentCancelResult{}, ErrRunReplayExpired
		}
		if sr := s.starting[p.RunID]; sr != nil {
			sr.canceled = true
			setupCancel := sr.setupCancel
			s.mu.Unlock()
			if setupCancel != nil {
				setupCancel()
			}
			return proto.AgentCancelResult{RunID: p.RunID, State: proto.RunStatusAt(2)}, nil
		}
		s.mu.Unlock()
		return proto.AgentCancelResult{}, errors.New("run-not-found")
	}
	s.mu.Unlock()
	sigFn := signalContainerProcessTreeFn
	grace := cancelGracePeriod
	var stdinToClose io.WriteCloser
	run.mu.Lock()
	if !run.status.IsTerminal() {
		run.status = proto.RunStatusAt(2)
		run.pendingApprovalID = ""
		run.pendingApprovalQueue = nil
		run.failPendingSwitchesLocked("run canceled")
		if run.stdin != nil && !run.stdinClosed {
			run.stdinClosed, stdinToClose = true, run.stdin
			run.closeInputQueue()
		}
		if run.cmd != nil && run.cmd.Process != nil && !run.processWaitDone.Load() {
			if p.Force {
				run.dispatchForceKillLocked(sigFn)
			} else if run.inContainer {
				// Send SIGTERM only to the container process tree so host `docker exec` stays alive
				// until the container process exits (or until the grace timer escalates to SIGKILL).
				go sigFn(run.dockerHost, run.containerID, run.containerPGIDFile, "TERM", false)
				go func(r *ManagedProcess) {
					time.Sleep(grace)
					r.mu.Lock()
					if !r.forceKillSent && !r.processWaitDone.Load() {
						r.dispatchForceKillLocked(sigFn)
					}
					r.mu.Unlock()
				}(run)
			} else {
				signalHostProcessGroup(run.pid, syscall.SIGTERM)
				go func(r *ManagedProcess) {
					time.Sleep(grace)
					r.mu.Lock()
					if !r.forceKillSent && !r.processWaitDone.Load() {
						r.dispatchForceKillLocked(sigFn)
					}
					r.mu.Unlock()
				}(run)
			}
		}
	} else if p.Force && run.status == proto.RunStatusAt(2) && !run.forceKillSent && !run.processWaitDone.Load() {
		run.dispatchForceKillLocked(sigFn)
	}
	status := run.status
	run.mu.Unlock()
	if stdinToClose != nil { _ = stdinToClose.Close() }
	return proto.AgentCancelResult{RunID: p.RunID, State: status}, nil
}

// Attach replays missed events (seq > lastSeq) and subscribes subFn to live events until unsubscribe is called (I11).
func (s *Supervisor) Attach(runID string, lastSeq uint64, subFn func(proto.AgentEvent)) (proto.AgentAttachResult, func(), error) {
	return s.AttachPaged(runID, lastSeq, 0, subFn)
}

// AttachPaged replays missed events (seq > lastSeq) bounded to maxBytes JSON payload (0 = unbounded)
// and subscribes subFn to live events until unsubscribe is called (I11, #67).
// Snapshots startingRun atomically under s.mu so aborted startup transitions never return inconsistent state (#57.5).
func (s *Supervisor) AttachPaged(runID string, lastSeq uint64, maxBytes int, subFn func(proto.AgentEvent)) (proto.AgentAttachResult, func(), error) {
	s.mu.Lock()
	run, replayOnly, evicted := s.lookupRunLocked(runID)
	if run == nil {
		if evicted {
			s.mu.Unlock()
			return proto.AgentAttachResult{}, nil, ErrRunReplayExpired
		}
		sr := s.starting[runID]
		if sr == nil {
			s.mu.Unlock()
			return proto.AgentAttachResult{}, nil, errors.New("run-not-found")
		}
		var unsub func()
		if subFn != nil && !sr.canceled {
			unsub = sr.buf.Subscribe(subFn)
		}
		events, currentLast, truncated, hasMore, nextSeq := sr.buf.ReplayBounded(lastSeq, maxBytes)
		status := proto.RunStatusAt(0)
		if sr.canceled {
			status = proto.RunStatusAt(2)
		}
		s.mu.Unlock()
		return proto.AgentAttachResult{
			RunID:           runID,
			State:           status,
			ParentSessionID: sr.meta.parentSessionID,
			ParentRunID:     sr.meta.parentRunID,
			Label:           sr.meta.label,
			LastSeq:         currentLast,
			Truncated:       truncated,
			HasMore:         hasMore,
			NextSeq:         nextSeq,
			Events:          events,
		}, unsub, nil
	}
	s.mu.Unlock()
	var unsub func()
	if subFn != nil && !replayOnly {
		unsub = run.buf.Subscribe(subFn)
	}
	run.mu.Lock()
	events, currentLast, truncated, hasMore, nextSeq := run.buf.ReplayBounded(lastSeq, maxBytes)
	summary := run.summaryLocked()
	run.mu.Unlock()
	return proto.AgentAttachResult{
		RunID: runID, State: summary.State,
		Model: summary.Model, ReasoningEffort: summary.ReasoningEffort,
		UnappliedReasoningEffort: summary.UnappliedReasoningEffort,
		NativeSessionID:          summary.NativeSessionID,
		ParentSessionID:          summary.ParentSessionID,
		ParentRunID:              summary.ParentRunID,
		Label:                    summary.Label,
		PendingApprovalID:        summary.PendingApprovalID,
		ApprovalSeq:              summary.ApprovalSeq,
		ExitSeq:                  summary.ExitSeq,
		ExitCode: summary.ExitCode, Error: summary.Error,
		LastSeq: currentLast, Truncated: truncated, HasMore: hasMore, NextSeq: nextSeq, Events: events,
	}, unsub, nil
}

// List returns summaries of active runs, preparing runs, and bounded recent terminal runs
// (aborted startups remain replay-only and excluded from List).
func (s *Supervisor) List(envID string) proto.AgentListResult {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneTerminalLocked(time.Now())
	out := make([]proto.AgentRunSummary, 0, len(s.runs)+len(s.starting)+len(s.terminalRuns))
	for _, run := range s.runs {
		run.mu.Lock()
		if envID == "" || run.envID == envID {
			out = append(out, run.summaryLocked())
		}
		run.mu.Unlock()
	}
	for _, sr := range s.starting {
		if !sr.canceled && (envID == "" || sr.envID == envID) {
			out = append(out, sr.summary())
		}
	}
	for _, id := range s.terminalOrder {
		entry := s.terminalRuns[id]
		if entry == nil || entry.run == nil {
			continue
		}
		entry.run.mu.Lock()
		if envID == "" || entry.run.envID == envID {
			out = append(out, entry.run.summaryLocked())
		}
		entry.run.mu.Unlock()
	}
	return proto.AgentListResult{Runs: out}
}
