// Package runner supervises persistent AgentRun processes across 5 backends (dsh, claude-code, codex, agy, opencode)
// with I11 survival across central disconnects, monotonic seq replay, idempotent approvals, and live model switching.
package runner

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/ringbuf"
)

// ManagedProcess owns one daemon-supervised process lifecycle, ring buffer, and approval deduplication table.
type ManagedProcess struct {
	mu                       sync.Mutex
	switchMu                 sync.Mutex // serializes SwitchModel wire exchanges per run so multi-step ACP writes never interleave
	id                       string
	envID                    string
	backend                  proto.BackendName
	protocol                 runProtocol
	status                   proto.WireRunStatus
	model                    string
	providerRoute            string
	inContainer              bool
	oneShot                  bool
	stdinClosed              bool
	reasoningEffort          string
	unappliedReasoningEffort string
	nativeSessionID          string
	pendingApprovalID        string
	pid                      int
	exitCode                 *int
	errMsg                   string
	buf                      *ringbuf.Buffer
	stdin                    io.WriteCloser
	cmd                      *exec.Cmd
	cancel                   context.CancelFunc
	approvals                map[string]string // approval_id -> "pending" | "allow" | "deny"
	pendingSwitches          map[string]*pendingSwitch
	switchSeq                uint64
	modelSwitchGen           uint64
	committedModelGen        uint64
	timedOutModelGen         uint64
	effortSwitchGen          uint64
	committedEffortGen       uint64
	timedOutEffortGen        uint64
	acpModelConfigID         string
	acpModelAdvertised       bool
	acpEffortConfigID        string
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
		PendingApprovalID:        r.pendingApprovalID,
		PID:                      r.pid,
		ExitCode:                 r.exitCode,
		LastSeq:                  r.buf.LastSeq(),
		Error:                    r.errMsg,
	}
}

// Supervisor tracks all live and recently exited managed processes in this Host Daemon (I11).
type Supervisor struct {
	mu                sync.RWMutex
	runs              map[string]*ManagedProcess
	starting          map[string]struct{}
	managedDir        string
	hostGateway       HostGatewayFunc
	dockerHost        DockerHostFunc
	sandboxCodexSetup SandboxCodexSetupFunc
	switchTimeout     time.Duration
	acpInitTimeout    time.Duration
}

// NewSupervisor creates a process supervisor.
func NewSupervisor() *Supervisor {
	return &Supervisor{runs: make(map[string]*ManagedProcess), starting: make(map[string]struct{})}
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

// BuildCommand constructs the exact exec.Cmd that Start will execute (shared for cross-package engine tests).
func (s *Supervisor) BuildCommand(ctx context.Context, p proto.AgentStartParams) (*exec.Cmd, error) {
	if !proto.ValidBackend(p.Backend) {
		return nil, fmt.Errorf("unsupported backend: %s", p.Backend)
	}
	backend := proto.NormalizeBackend(p.Backend)
	selectedRoute, upstreamModel, _, effectiveEffort, err := selectModelRoute(s.managedDir, backend, p.Model, p.ReasoningEffort)
	if err != nil {
		return nil, err
	}
	launchParams := p
	launchParams.Model = upstreamModel
	launchParams.ReasoningEffort = effectiveEffort
	argv, argvErr := resolveArgvForManaged(launchParams, backend, s.managedDir, selectedRoute, s.hostGateway)
	if argvErr != nil {
		return nil, argvErr
	}
	if len(argv) == 0 {
		return nil, errors.New("empty command argv")
	}
	cmd, _, err := buildCommandWithRoute(ctx, ctx, launchParams, backend, argv, s.managedDir, selectedRoute, upstreamModel, s.hostGateway, s.dockerHost, s.sandboxCodexSetup)
	return cmd, err
}

// Start launches a managed AgentRun decoupled from the caller's RPC connection context (I11).
func (s *Supervisor) Start(p proto.AgentStartParams) (proto.AgentRunSummary, error) {
	if strings.TrimSpace(p.RunID) == "" {
		return proto.AgentRunSummary{}, errors.New("run_id is required")
	}
	if !proto.ValidBackend(p.Backend) {
		return proto.AgentRunSummary{}, fmt.Errorf("unsupported backend: %s", p.Backend)
	}
	backend := proto.NormalizeBackend(p.Backend)
	selectedRoute, upstreamModel, effectiveModel, effectiveEffort, routeErr := selectModelRoute(s.managedDir, backend, p.Model, p.ReasoningEffort)
	if routeErr != nil {
		return proto.AgentRunSummary{}, routeErr
	}
	inContainer := p.ContainerID != ""
	launchParams := p
	launchParams.Model = upstreamModel
	launchParams.ReasoningEffort = effectiveEffort

	s.mu.Lock()
	if s.starting == nil {
		s.starting = make(map[string]struct{})
	}
	if _, exists := s.runs[p.RunID]; exists {
		s.mu.Unlock()
		return proto.AgentRunSummary{}, errors.New("run-already-exists")
	}
	if _, pending := s.starting[p.RunID]; pending {
		s.mu.Unlock()
		return proto.AgentRunSummary{}, errors.New("run-already-exists")
	}
	s.starting[p.RunID] = struct{}{}
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.starting, p.RunID)
		s.mu.Unlock()
	}()

	// Perform potentially slow setup (Docker probe, host config generation) OUTSIDE s.mu with a bounded timeout
	// so a slow Docker engine never blocks Cancel/List/Attach or unrelated bare-host runs.
	argv, argvErr := resolveArgvForManaged(launchParams, backend, s.managedDir, selectedRoute, s.hostGateway)
	if argvErr != nil {
		return proto.AgentRunSummary{}, argvErr
	}
	if len(argv) == 0 {
		return proto.AgentRunSummary{}, errors.New("empty command argv")
	}
	setupCtx, setupCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer setupCancel()
	// Process context belongs to the daemon, NEVER to the transient RPC connection or setup timeout (I11).
	runCtx, cancel := context.WithCancel(context.Background())
	cmd, boundRoute, cmdErr := buildCommandWithRoute(setupCtx, runCtx, launchParams, backend, argv, s.managedDir, selectedRoute, upstreamModel, s.hostGateway, s.dockerHost, s.sandboxCodexSetup)
	if cmdErr != nil {
		cancel()
		return proto.AgentRunSummary{}, cmdErr
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return proto.AgentRunSummary{}, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		return proto.AgentRunSummary{}, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		cancel()
		return proto.AgentRunSummary{}, err
	}

	promptInArgv := len(p.Argv) == 0 && p.Prompt != "" && backend != proto.BackendDsh
	protocol := resolveProtocol(p, backend, argv)
	appliedEffort := effectiveEffort
	initialNativeSession := p.NativeSessionID
	if protocol == protocolACP {
		appliedEffort = ""
		initialNativeSession = ""
	}
	run := &ManagedProcess{
		id: p.RunID, envID: p.EnvID, backend: backend, protocol: protocol, status: proto.RunStatusAt(0),
		model: effectiveModel, providerRoute: boundRoute, inContainer: inContainer,
		oneShot: promptInArgv, stdinClosed: promptInArgv, reasoningEffort: appliedEffort,
		nativeSessionID: initialNativeSession, acpModelConfigID: "model", acpEffortConfigID: "effort",
		buf: ringbuf.New(p.RunID, 2048), stdin: stdin, cmd: cmd, cancel: cancel,
		approvals: make(map[string]string), pendingSwitches: make(map[string]*pendingSwitch),
	}

	s.mu.Lock()
	if err := cmd.Start(); err != nil {
		cancel()
		s.mu.Unlock()
		return proto.AgentRunSummary{}, fmt.Errorf("start agent failed: %w", err)
	}
	run.pid = cmd.Process.Pid
	s.runs[p.RunID] = run
	s.mu.Unlock()

	if protocol == protocolACP {
		go s.monitor(run, stdout, stderr)
		if hsErr := run.handshakeACP(s.managedDir, p.Workdir, p.NativeSessionID, strings.TrimSpace(p.Model), selectedRoute, upstreamModel, strings.TrimSpace(p.ReasoningEffort), effectiveEffort, s.acpInitTimeout); hsErr != nil {
			s.abortFailedStart(run, p.RunID)
			return proto.AgentRunSummary{}, hsErr
		}
		run.mu.Lock()
		startedData := map[string]any{
			"backend":          string(backend),
			"model":            run.model,
			"reasoning_effort": run.reasoningEffort,
			"pid":              run.pid,
		}
		if run.unappliedReasoningEffort != "" {
			startedData["unapplied_reasoning_effort"] = run.unappliedReasoningEffort
		}
		ev, cbs := run.buf.AppendOnly("started", startedData)
		summary := run.summaryLocked()
		run.mu.Unlock()
		ringbuf.Notify(ev, cbs)
		summary.LastSeq = ev.Seq
		return summary, nil
	}

	startedData := map[string]any{
		"backend":          string(backend),
		"model":            effectiveModel,
		"reasoning_effort": appliedEffort,
		"pid":              run.pid,
	}
	run.buf.Append("started", startedData)
	if promptInArgv {
		// One-shot prompt was already embedded in argv; close stdin so CLIs never block waiting for EOF.
		_ = stdin.Close()
	} else if p.Prompt != "" {
		_, _ = io.WriteString(stdin, p.Prompt+"\n")
	}

	go s.monitor(run, stdout, stderr)

	run.mu.Lock()
	defer run.mu.Unlock()
	return run.summaryLocked(), nil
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

// Attach replays missed events (seq > lastSeq) and subscribes subFn to live events until unsubscribe is called (I11).
func (s *Supervisor) Attach(runID string, lastSeq uint64, subFn func(proto.AgentEvent)) (proto.AgentAttachResult, func(), error) {
	s.mu.RLock()
	run := s.runs[runID]
	s.mu.RUnlock()
	if run == nil {
		return proto.AgentAttachResult{}, nil, errors.New("run-not-found")
	}
	var unsub func()
	if subFn != nil {
		unsub = run.buf.Subscribe(subFn)
	}
	events, currentLast, truncated := run.buf.Replay(lastSeq)
	run.mu.Lock()
	status := run.status
	pendingApproval := run.pendingApprovalID
	run.mu.Unlock()
	return proto.AgentAttachResult{
		RunID:             runID,
		State:             status,
		PendingApprovalID: pendingApproval,
		LastSeq:           currentLast,
		Truncated:         truncated,
		Events:            events,
	}, unsub, nil
}

// SendInput writes text to the running process's stdin.
func (s *Supervisor) SendInput(p proto.AgentInputParams) (proto.AgentInputResult, error) {
	s.mu.RLock()
	run := s.runs[p.RunID]
	s.mu.RUnlock()
	if run == nil {
		return proto.AgentInputResult{}, errors.New("run-not-found")
	}
	run.mu.Lock()
	defer run.mu.Unlock()
	if run.status.IsTerminal() {
		return proto.AgentInputResult{}, errors.New("run-already-exited")
	}
	if run.stdinClosed || run.stdin == nil {
		return proto.AgentInputResult{}, errors.New("stdin-closed")
	}
	if p.Text != "" {
		if _, err := io.WriteString(run.stdin, p.Text); err != nil {
			run.stdinClosed = true
			return proto.AgentInputResult{}, err
		}
	}
	if p.EOF {
		_ = run.stdin.Close()
		run.stdinClosed = true
	}
	return proto.AgentInputResult{RunID: p.RunID, Accepted: true}, nil
}

// Approve resolves a pending approval idempotently without replaying already committed decisions (I11).
func (s *Supervisor) Approve(p proto.AgentApproveParams) (proto.AgentApproveResult, error) {
	if p.Decision != "allow" && p.Decision != "deny" {
		return proto.AgentApproveResult{}, errors.New("invalid approval decision")
	}
	s.mu.RLock()
	run := s.runs[p.RunID]
	s.mu.RUnlock()
	if run == nil {
		return proto.AgentApproveResult{}, errors.New("run-not-found")
	}
	run.mu.Lock()
	prev := run.approvals[p.ApprovalID]
	if prev == "allow" || prev == "deny" {
		run.mu.Unlock()
		return proto.AgentApproveResult{
			RunID:      p.RunID,
			ApprovalID: p.ApprovalID,
			Decision:   prev,
			Applied:    false,
		}, nil
	}
	run.approvals[p.ApprovalID] = p.Decision
	if run.pendingApprovalID == p.ApprovalID {
		run.pendingApprovalID = ""
	}
	payload := formatApprovalPayload(run.backend, p)
	if !run.status.IsTerminal() {
		_, _ = run.stdin.Write(append(payload, '\n'))
	}
	run.mu.Unlock()

	run.buf.Append("approval_resolved", map[string]any{
		"approval_id": p.ApprovalID,
		"decision":    p.Decision,
		"reason":      p.Reason,
	})
	return proto.AgentApproveResult{
		RunID:      p.RunID,
		ApprovalID: p.ApprovalID,
		Decision:   p.Decision,
		Applied:    true,
	}, nil
}

// Cancel stops a running process cleanly.
func (s *Supervisor) Cancel(p proto.AgentCancelParams) (proto.AgentCancelResult, error) {
	s.mu.RLock()
	run := s.runs[p.RunID]
	s.mu.RUnlock()
	if run == nil {
		return proto.AgentCancelResult{}, errors.New("run-not-found")
	}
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

// List returns summaries of managed AgentRuns, optionally filtered by envID.
func (s *Supervisor) List(envID string) proto.AgentListResult {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]proto.AgentRunSummary, 0, len(s.runs))
	for _, run := range s.runs {
		run.mu.Lock()
		if envID == "" || run.envID == envID {
			out = append(out, run.summaryLocked())
		}
		run.mu.Unlock()
	}
	return proto.AgentListResult{Runs: out}
}
