package runner

import (
	"errors"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

const maxRunMetaFieldLen = 200

// runParentMeta stores optional D6-A orchestrator parent-child hints on the Host Daemon
// so central restart/reconnect can recover active & recent-terminal run trees (M3).
type runParentMeta struct {
	parentSessionID string
	parentRunID     string
	label           string
}

func sanitizeMetaString(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(min(len(trimmed), maxRunMetaFieldLen))
	count := 0
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			continue
		}
		b.WriteRune(r)
		count++
		if count >= maxRunMetaFieldLen {
			break
		}
	}
	return strings.TrimSpace(b.String())
}

func sanitizeRunMeta(p proto.AgentStartParams) runParentMeta {
	return runParentMeta{
		parentSessionID: sanitizeMetaString(p.ParentSessionID),
		parentRunID:     sanitizeMetaString(p.ParentRunID),
		label:           sanitizeMetaString(p.Label),
	}
}

func (r *ManagedProcess) summaryLocked() proto.AgentRunSummary {
	return proto.AgentRunSummary{
		RunID:                    r.id,
		EnvID:                    r.envID,
		Backend:                  r.backend,
		State:                    r.status,
		Model:                    r.model,
		ReasoningEffort:          r.reasoningEffort,
		UnappliedReasoningEffort: r.unappliedReasoningEffort,
		NativeSessionID:          r.nativeSessionID,
		ParentSessionID:          r.meta.parentSessionID,
		ParentRunID:              r.meta.parentRunID,
		Label:                    r.meta.label,
		PendingApprovalID:        r.pendingApprovalID,
		ApprovalSeq:              r.approvalSeq,
		ExitSeq:                  r.exitSeq,
		PID:                      r.pid,
		ExitCode:                 r.exitCode,
		LastSeq:                  r.buf.LastSeq(),
		Error:                    r.errMsg,
	}
}

// SendInput enqueues follow-up text (and optional EOF) in strict FIFO order without blocking the RPC read loop (B1, #65).
func (s *Supervisor) SendInput(p proto.AgentInputParams) (proto.AgentInputResult, error) {
	s.mu.Lock()
	run, replayOnly, evicted := s.lookupRunLocked(p.RunID)
	s.mu.Unlock()
	if evicted || (run != nil && replayOnly) {
		return proto.AgentInputResult{}, errors.New("run-already-exited")
	}
	if run == nil {
		return proto.AgentInputResult{}, errors.New("run-not-found")
	}
	run.mu.Lock()
	defer run.mu.Unlock()
	if run.status.IsTerminal() {
		return proto.AgentInputResult{}, errors.New("run-already-exited")
	}
	if run.handshakePending {
		return proto.AgentInputResult{}, errors.New("run-handshake-pending")
	}
	if run.stdinClosed || run.stdin == nil || run.inputQ == nil {
		return proto.AgentInputResult{}, errors.New("stdin-closed")
	}
	if err := run.inputQ.enqueue(p.Text, p.EOF); err != nil {
		return proto.AgentInputResult{}, err
	}
	if p.EOF {
		run.stdinClosed = true
	}
	return proto.AgentInputResult{RunID: p.RunID, Accepted: true}, nil
}

// WithManagedDir configures the host managed_config_dir used to wire non-secret backend projections.
func (s *Supervisor) WithManagedDir(dir string) *Supervisor {
	s.managedDir = dir
	return s
}

// WithHostGateway configures a reachable host-side egress loopback gateway for bare-host AgentRuns.
func (s *Supervisor) WithHostGateway(fn HostGatewayFunc) *Supervisor {
	s.hostGateway = fn
	return s
}

// WithDockerHost pins container `docker exec` runs to the same Docker engine endpoint as sandbox.Manager.
func (s *Supervisor) WithDockerHost(fn DockerHostFunc) *Supervisor {
	s.dockerHost = fn
	return s
}

// WithSandboxCodexSetup configures symlink-safe verification/migration of <agentStateDir>/.codex/config.toml on container Codex launches.
func (s *Supervisor) WithSandboxCodexSetup(fn SandboxCodexSetupFunc) *Supervisor {
	s.sandboxCodexSetup = fn
	return s
}

// WithSandboxAgySetup configures symlink-safe projection of the managed Antigravity short-lived token inside sandboxes.
func (s *Supervisor) WithSandboxAgySetup(fn SandboxAgySetupFunc) *Supervisor {
	s.sandboxAgySetup = fn
	return s
}

// WithSubTokenCheck reports whether an active centrally pushed subscription token exists in Gateway RAM.
func (s *Supervisor) WithSubTokenCheck(fn HasSubTokenFunc) *Supervisor {
	s.hasSubToken = fn
	return s
}
