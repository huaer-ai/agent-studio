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
	"sync/atomic"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/ringbuf"
)

type pendingOutputEvent struct {
	kind string
	data map[string]any
}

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
	containerID              string
	dockerHost               string
	containerPGIDFile        string
	oneShot                  bool
	stdinClosed              bool
	reasoningEffort          string
	unappliedReasoningEffort string
	nativeSessionID          string
	pendingApprovalID        string
	pendingApprovalQueue     []string
	approvalResolvedOrder    []string
	pid                      int
	exitCode                 *int
	errMsg                   string
	exitedEmitted            bool
	forceKillSent            bool
	handshakePending         bool
	preStartEvents           []pendingOutputEvent
	processExited            bool
	processWaitDone          atomic.Bool
	processExitCode          int
	processExitErr           string
	buf                      *ringbuf.Buffer
	stdin                    io.WriteCloser
	stdinWriteMu             sync.Mutex
	inputQ                   *agentInputQueue
	cmd                      *exec.Cmd
	cancel                   context.CancelFunc
	approvals                map[string]string // approval_id -> "pending" | "allow" | "deny"
	approvalMeta             map[string]approvalMetaEntry
	approvalItems            map[approvalItemKey]map[string]any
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
	starting          map[string]*startingRun
	abortedRuns       map[string]*ManagedProcess
	abortedOrder      []string
	terminalReplayCache
	managedDir        string
	hostGateway       HostGatewayFunc
	dockerHost        DockerHostFunc
	sandboxCodexSetup  SandboxCodexSetupFunc
	whitelistedSecrets map[string]string
	switchTimeout      time.Duration
	acpInitTimeout     time.Duration
}

// NewSupervisor creates a process supervisor.
func NewSupervisor() *Supervisor {
	return &Supervisor{
		runs:        make(map[string]*ManagedProcess),
		starting:    make(map[string]*startingRun),
		abortedRuns: make(map[string]*ManagedProcess),
	}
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
	cmd, _, _, err := buildCommandWithRoute(ctx, ctx, launchParams, backend, argv, s.managedDir, selectedRoute, upstreamModel, s.hostGateway, s.dockerHost, s.sandboxCodexSetup, "")
	if err == nil {
		applyWhitelistedSecrets(cmd, launchParams.ContainerID, s.snapshotWhitelistedSecrets())
	}
	return cmd, err
}

// Start launches a managed AgentRun decoupled from the caller's RPC connection context (I11).
func (s *Supervisor) Start(p proto.AgentStartParams) (proto.AgentRunSummary, error) {
	res, err := s.ReserveStart(p)
	if err != nil {
		return proto.AgentRunSummary{}, err
	}
	return s.RunReserved(res)
}

// RunReserved completes slow setup and launches a run previously claimed via ReserveStart.
func (s *Supervisor) RunReserved(res *StartReservation) (summary proto.AgentRunSummary, retErr error) {
	p := res.params
	sr := res.sr
	defer func() {
		sr.setupCancel()
		s.mu.Lock()
		stillStarting := s.starting[p.RunID] == sr
		wasCanceled := sr.canceled
		if !stillStarting {
			s.mu.Unlock()
			return
		}
		termState := proto.RunStatusAt(3)
		if wasCanceled {
			termState = proto.RunStatusAt(2)
		}
		errMsg := ""
		if retErr != nil {
			errMsg = retErr.Error()
		}
		code := -1
		// Enqueue exited into sr.buf and atomically transfer starting -> replay-only abortedRuns
		// inside s.mu so there is ZERO visibility gap, List stays active-only, and Attach replays terminal state (I11).
		ev, subs := sr.buf.AppendOnly("exited", map[string]any{
			"exit_code": code,
			"state":     string(termState),
			"error":     errMsg,
		})
		s.storeAbortedLocked(p.RunID, &ManagedProcess{
			id: p.RunID, envID: p.EnvID, backend: res.backend, status: termState,
			model: res.effectiveModel, reasoningEffort: res.effectiveEffort,
			inContainer: res.inContainer, stdinClosed: true, exitCode: &code, errMsg: errMsg,
			exitedEmitted: true, buf: sr.buf, cancel: func() {},
			approvals: make(map[string]string), pendingSwitches: make(map[string]*pendingSwitch),
		})
		delete(s.starting, p.RunID)
		s.mu.Unlock()
		ringbuf.Notify(ev, subs)
	}()

	if s.isStartingCanceled(sr) {
		return proto.AgentRunSummary{}, errors.New("run-canceled-during-startup")
	}

	// Perform slow setup (Docker probe, host config) OUTSIDE s.mu with a cancellable bounded timeout.
	argv, argvErr := resolveArgvForManaged(res.launchParams, res.backend, s.managedDir, res.selectedRoute, s.hostGateway)
	if argvErr != nil {
		return proto.AgentRunSummary{}, argvErr
	}
	if len(argv) == 0 {
		return proto.AgentRunSummary{}, errors.New("empty command argv")
	}
	// Process context belongs to the daemon, NEVER to the transient RPC connection or setup timeout (I11).
	runCtx, cancel := context.WithCancel(context.Background())
	pgidFile := ""
	if p.ContainerID != "" && p.RunID != "" {
		pgidFile = containerPGIDFile(p.RunID)
	}
	cmd, boundRoute, resolvedDockerHost, cmdErr := buildCommandWithRoute(res.setupCtx, runCtx, res.launchParams, res.backend, argv, s.managedDir, res.selectedRoute, res.upstreamModel, s.hostGateway, s.dockerHost, s.sandboxCodexSetup, pgidFile)
	if cmdErr != nil {
		cancel()
		if s.isStartingCanceled(sr) {
			return proto.AgentRunSummary{}, errors.New("run-canceled-during-startup")
		}
		return proto.AgentRunSummary{}, cmdErr
	}
	applyWhitelistedSecrets(cmd, res.launchParams.ContainerID, s.snapshotWhitelistedSecrets())
	stdin, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return proto.AgentRunSummary{}, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		cancel()
		return proto.AgentRunSummary{}, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdout.Close()
		_ = stdin.Close()
		cancel()
		return proto.AgentRunSummary{}, err
	}
	closePipes := func() {
		_ = stdin.Close()
		_ = stdout.Close()
		_ = stderr.Close()
	}

	largePromptStdin := len(p.Argv) == 0 && p.Prompt != "" && res.backend != proto.BackendDsh && promptExceedsArgvLimit(p)
	promptInArgv := len(p.Argv) == 0 && p.Prompt != "" && res.backend != proto.BackendDsh && !largePromptStdin
	oneShot := promptInArgv || largePromptStdin
	protocol := resolveProtocol(p, res.backend, argv)
	appliedEffort, initialNativeSession := res.effectiveEffort, p.NativeSessionID
	if protocol == protocolACP {
		appliedEffort, initialNativeSession = "", ""
	}
	run := &ManagedProcess{
		id: p.RunID, envID: p.EnvID, backend: res.backend, protocol: protocol, status: proto.RunStatusAt(0),
		model: res.effectiveModel, providerRoute: boundRoute, inContainer: res.inContainer,
		containerID: p.ContainerID, dockerHost: resolvedDockerHost, containerPGIDFile: pgidFile,
		oneShot: oneShot, stdinClosed: oneShot, reasoningEffort: appliedEffort,
		nativeSessionID: initialNativeSession, handshakePending: protocol == protocolACP,
		acpModelConfigID: "model", acpEffortConfigID: "effort",
		buf: sr.buf, stdin: stdin, inputQ: newAgentInputQueue(), cmd: cmd, cancel: cancel,
		approvals: make(map[string]string), approvalMeta: make(map[string]approvalMetaEntry),
		pendingSwitches: make(map[string]*pendingSwitch),
	}

	s.mu.Lock()
	if sr.canceled {
		closePipes()
		cancel()
		s.mu.Unlock()
		return proto.AgentRunSummary{}, errors.New("run-canceled-during-startup")
	}
	if err := cmd.Start(); err != nil {
		closePipes()
		cancel()
		s.mu.Unlock()
		return proto.AgentRunSummary{}, fmt.Errorf("start agent failed: %w", err)
	}
	run.pid = cmd.Process.Pid
	delete(s.starting, p.RunID)
	s.runs[p.RunID] = run
	if protocol != protocolACP {
		run.mu.Lock()
	}
	s.mu.Unlock()

	if protocol == protocolACP {
		go s.monitor(run, stdout, stderr)
		if hsErr := run.handshakeACP(s.managedDir, p.Workdir, p.NativeSessionID, strings.TrimSpace(p.Model), res.selectedRoute, res.upstreamModel, strings.TrimSpace(p.ReasoningEffort), res.effectiveEffort, s.acpInitTimeout); hsErr != nil {
			s.abortFailedStart(run, p.RunID, hsErr)
			return proto.AgentRunSummary{}, hsErr
		}
		run.mu.Lock()
		if run.status.IsTerminal() {
			run.mu.Unlock()
			hsErr := errors.New("run-canceled-during-startup")
			s.abortFailedStart(run, p.RunID, hsErr)
			return proto.AgentRunSummary{}, hsErr
		}
		run.handshakePending = false
		if !run.stdinClosed && !run.oneShot {
			run.startInputWriter(run.stdin)
		}
		startedData := map[string]any{"backend": string(res.backend), "model": run.model, "reasoning_effort": run.reasoningEffort, "pid": run.pid}
		if run.unappliedReasoningEffort != "" {
			startedData["unapplied_reasoning_effort"] = run.unappliedReasoningEffort
		}
		ev, cbs := run.buf.AppendOnly("started", startedData)
		var notifyNative func()
		if run.nativeSessionID != "" {
			nsEv, nsCbs := run.buf.AppendOnly("native_session", map[string]any{"session_id": run.nativeSessionID})
			notifyNative = func() { ringbuf.Notify(nsEv, nsCbs) }
		}
		var notifyPre []func()
		for _, pe := range run.preStartEvents {
			pEv, pCbs := run.buf.AppendOnly(pe.kind, pe.data)
			notifyPre = append(notifyPre, func() { ringbuf.Notify(pEv, pCbs) })
		}
		run.preStartEvents = nil
		var notifyExit func()
		if run.processExited && !run.exitedEmitted {
			notifyExit = s.finishProcessLocked(run, run.processExitCode, run.processExitErr)
		}
		summary = run.summaryLocked()
		run.mu.Unlock()
		ringbuf.Notify(ev, cbs)
		if notifyNative != nil {
			notifyNative()
		}
		for _, fn := range notifyPre {
			fn()
		}
		if notifyExit != nil {
			notifyExit()
		}
		return summary, nil
	}

	startedData := map[string]any{"backend": string(res.backend), "model": res.effectiveModel, "reasoning_effort": appliedEffort, "pid": run.pid}
	evStarted, subsStarted := run.buf.AppendOnly("started", startedData)
	if promptInArgv {
		// One-shot prompt was already embedded in argv; close stdin so CLIs never block waiting for EOF.
		_ = stdin.Close()
		run.closeInputQueue()
	} else if largePromptStdin {
		// Oversized prompt (>64 KiB) is streamed asynchronously to avoid pipe-buffer deadlock while stdinClosed blocks concurrent callers (#39).
		run.closeInputQueue()
		go func(w io.WriteCloser, text string) {
			_, _ = io.WriteString(w, text)
			_ = w.Close()
		}(stdin, p.Prompt)
	} else {
		if p.Prompt != "" {
			_ = run.inputQ.enqueue(p.Prompt+"\n", false)
		}
		run.startInputWriter(stdin)
	}
	summary = run.summaryLocked()
	run.mu.Unlock()
	ringbuf.Notify(evStarted, subsStarted)

	go s.monitor(run, stdout, stderr)
	return summary, nil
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

// Approve resolves a pending approval idempotently without replaying already committed decisions (I11).
func (s *Supervisor) Approve(p proto.AgentApproveParams) (proto.AgentApproveResult, error) {
	if p.Decision != "allow" && p.Decision != "deny" {
		return proto.AgentApproveResult{}, errors.New("invalid approval decision")
	}
	s.mu.Lock()
	run, replayOnly, evicted := s.lookupRunLocked(p.RunID)
	s.mu.Unlock()
	if evicted || (run != nil && replayOnly) {
		return proto.AgentApproveResult{}, errors.New("run-already-exited")
	}
	if run == nil {
		return proto.AgentApproveResult{}, errors.New("run-not-found")
	}
	run.mu.Lock()
	if prev := run.approvals[p.ApprovalID]; prev == "allow" || prev == "deny" {
		run.mu.Unlock()
		return proto.AgentApproveResult{RunID: p.RunID, ApprovalID: p.ApprovalID, Decision: prev, Applied: false}, nil
	} else if prev == "resolving" {
		run.mu.Unlock()
		return proto.AgentApproveResult{}, errors.New("approval-in-progress")
	} else if prev != "pending" {
		run.mu.Unlock()
		return proto.AgentApproveResult{}, errors.New("approval-not-pending")
	}
	if run.status.IsTerminal() || run.handshakePending || run.stdinClosed || run.stdin == nil {
		errMsg := "stdin-closed"
		if run.status.IsTerminal() {
			errMsg = "run-already-exited"
		} else if run.handshakePending {
			errMsg = "run-handshake-pending"
		}
		run.mu.Unlock()
		return proto.AgentApproveResult{}, errors.New(errMsg)
	}
	w := run.stdin
	payload := formatApprovalPayloadWithMeta(run.backend, run.protocol, p, run.approvalMeta[p.ApprovalID])
	run.approvals[p.ApprovalID] = "resolving"
	run.mu.Unlock()

	run.stdinWriteMu.Lock()
	_, werr := w.Write(append(payload, '\n'))
	run.stdinWriteMu.Unlock()

	run.mu.Lock()
	if werr != nil {
		if run.approvals[p.ApprovalID] == "resolving" {
			run.approvals[p.ApprovalID] = "pending"
		}
		run.stdinClosed = true
		run.closeInputQueue()
		run.mu.Unlock()
		return proto.AgentApproveResult{}, fmt.Errorf("approval-write-failed: %w", werr)
	}
	run.markApprovalResolvedLocked(p.ApprovalID, p.Decision)
	if run.exitedEmitted {
		run.mu.Unlock()
		return proto.AgentApproveResult{RunID: p.RunID, ApprovalID: p.ApprovalID, Decision: p.Decision, Applied: true}, nil
	}
	ev, subs := run.buf.AppendOnly("approval_resolved", map[string]any{"approval_id": p.ApprovalID, "decision": p.Decision, "reason": p.Reason})
	run.mu.Unlock()
	ringbuf.Notify(ev, subs)
	return proto.AgentApproveResult{RunID: p.RunID, ApprovalID: p.ApprovalID, Decision: p.Decision, Applied: true}, nil
}
