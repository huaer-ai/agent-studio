package runner

import (
	"context"
	"errors"
	"syscall"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

type startingRun struct {
	id          string
	envID       string
	backend     proto.BackendName
	model       string
	effort      string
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
	}
}

func (s *Supervisor) abortFailedStart(run *ManagedProcess, runID string) {
	s.mu.Lock()
	if s.runs[runID] == run {
		delete(s.runs, runID)
	}
	s.mu.Unlock()
	run.mu.Lock()
	run.status = proto.RunStatusAt(3)
	if run.stdin != nil {
		_ = run.stdin.Close()
		run.stdinClosed = true
	}
	if run.cmd != nil && run.cmd.Process != nil {
		_ = run.cmd.Process.Kill()
	}
	run.cancel()
	run.mu.Unlock()
}

// Cancel stops a running or still-starting process cleanly without spawning canceled startups.
func (s *Supervisor) Cancel(p proto.AgentCancelParams) (proto.AgentCancelResult, error) {
	s.mu.Lock()
	run := s.runs[p.RunID]
	if run == nil {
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
	run.mu.Lock()
	if !run.status.IsTerminal() {
		run.status = proto.RunStatusAt(2)
		run.pendingApprovalID = ""
		if run.cmd.Process != nil {
			if p.Force {
				_ = run.cmd.Process.Kill()
			} else {
				_ = run.cmd.Process.Signal(syscall.SIGTERM)
			}
		}
		go func(cancel context.CancelFunc) {
			time.Sleep(2 * time.Second)
			cancel()
		}(run.cancel)
	}
	status := run.status
	run.mu.Unlock()
	return proto.AgentCancelResult{RunID: p.RunID, State: status}, nil
}

// List returns summaries of managed AgentRuns (including accepted runs currently preparing), optionally filtered by envID.
func (s *Supervisor) List(envID string) proto.AgentListResult {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]proto.AgentRunSummary, 0, len(s.runs)+len(s.starting))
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
	return proto.AgentListResult{Runs: out}
}
