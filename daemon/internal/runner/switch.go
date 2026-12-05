package runner

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

type switchAck struct {
	ok     bool
	errMsg string
}

const (
	defaultSwitchAckTimeout = 2 * time.Second
	customShimAckWindow     = 150 * time.Millisecond
)

func (r *ManagedProcess) resolvePendingSwitch(reqID string, ok bool, errMsg string) bool {
	r.mu.Lock()
	ch, exists := r.pendingSwitches[reqID]
	if exists {
		delete(r.pendingSwitches, reqID)
	}
	r.mu.Unlock()
	if !exists {
		return false
	}
	select {
	case ch <- switchAck{ok: ok, errMsg: errMsg}:
	default:
	}
	return true
}

func (r *ManagedProcess) failPendingSwitchesLocked(reason string) {
	for id, ch := range r.pendingSwitches {
		delete(r.pendingSwitches, id)
		select {
		case ch <- switchAck{ok: false, errMsg: reason}:
		default:
		}
	}
}

// SwitchModel performs an intra-backend live model switch and ONLY mutates run.model / emits
// model_switched after backend confirmation (preventing fake success when a backend rejects or ignores switches).
func (s *Supervisor) SwitchModel(p proto.AgentSwitchModelParams) (proto.AgentSwitchModelResult, error) {
	if strings.TrimSpace(p.Model) == "" {
		return proto.AgentSwitchModelResult{}, errors.New("model is required")
	}
	s.mu.RLock()
	run := s.runs[p.RunID]
	s.mu.RUnlock()
	if run == nil {
		return proto.AgentSwitchModelResult{}, errors.New("run-not-found")
	}

	run.mu.Lock()
	if run.status.IsTerminal() {
		run.mu.Unlock()
		return proto.AgentSwitchModelResult{}, errors.New("run-already-exited")
	}
	prevModel := run.model
	backend := run.backend
	if run.oneShot || run.stdinClosed || run.stdin == nil {
		run.mu.Unlock()
		return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-next-turn-only: active %s run is non-interactive (stdin closed); switch applies on next turn or fork", backend)
	}
	newRoute, upstreamModel, effectiveModel, _, routeErr := selectModelRoute(s.managedDir, backend, p.Model, p.ReasoningEffort)
	if routeErr != nil {
		run.mu.Unlock()
		return proto.AgentSwitchModelResult{}, routeErr
	}
	// Active CLI processes with process-env pinned provider URLs cannot hot-switch endpoints across providers.
	canHotSwitchProvider := backend == proto.BackendOpencode && run.inContainer
	if !canHotSwitchProvider && newRoute != "" && newRoute != run.providerRoute {
		run.mu.Unlock()
		return proto.AgentSwitchModelResult{}, fmt.Errorf("provider-switch-requires-restart: active %s run is bound to provider %q and cannot hot-switch to %q; restart or fork session", backend, run.providerRoute, newRoute)
	}
	isACPBackend := backend == proto.BackendOpencode || backend == proto.BackendAgy || backend == proto.BackendCodex
	if isACPBackend && !run.customArgv && run.nativeSessionID == "" {
		run.mu.Unlock()
		return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-next-turn-only: active %s ACP run has no established sessionId yet; switch applies on next turn", backend)
	}
	if effectiveModel == "" {
		effectiveModel = p.Model
	}
	nextEffort := run.reasoningEffort
	if p.ReasoningEffort != "" {
		nextEffort = p.ReasoningEffort
	}

	run.switchSeq++
	reqID := fmt.Sprintf("sw-%d", run.switchSeq)
	ackCh := make(chan switchAck, 1)
	if run.pendingSwitches == nil {
		run.pendingSwitches = make(map[string]chan switchAck)
	}
	run.pendingSwitches[reqID] = ackCh
	sessionID := run.nativeSessionID
	customArgv := run.customArgv
	ctrl := formatSwitchModelPayload(backend, reqID, sessionID, upstreamModel, nextEffort)
	if _, err := run.stdin.Write(append(ctrl, '\n')); err != nil {
		delete(run.pendingSwitches, reqID)
		run.stdinClosed = true
		run.mu.Unlock()
		return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-write-failed: %w", err)
	}
	run.mu.Unlock()

	wait := s.switchTimeout
	if wait <= 0 {
		wait = defaultSwitchAckTimeout
	}
	if customArgv && wait > customShimAckWindow {
		wait = customShimAckWindow
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()

	var confirmed bool
	select {
	case ack := <-ackCh:
		if !ack.ok {
			return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-rejected: %s", ack.errMsg)
		}
		confirmed = true
	case <-timer.C:
		run.mu.Lock()
		delete(run.pendingSwitches, reqID)
		run.mu.Unlock()
		if !customArgv {
			return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-next-turn-only: backend %s did not confirm live model switch", backend)
		}
		confirmed = true
	}
	if !confirmed {
		return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-next-turn-only: backend %s did not confirm live model switch", backend)
	}

	run.mu.Lock()
	if run.status.IsTerminal() {
		run.mu.Unlock()
		return proto.AgentSwitchModelResult{}, errors.New("run-already-exited")
	}
	run.model = effectiveModel
	run.reasoningEffort = nextEffort
	if newRoute != "" {
		run.providerRoute = newRoute
	}
	run.mu.Unlock()

	ev := run.buf.Append("model_switched", map[string]any{
		"backend":          string(backend),
		"previous_model":   prevModel,
		"model":            effectiveModel,
		"reasoning_effort": nextEffort,
	})
	return proto.AgentSwitchModelResult{
		RunID:           p.RunID,
		Backend:         backend,
		Model:           effectiveModel,
		ReasoningEffort: nextEffort,
		Seq:             ev.Seq,
	}, nil
}
