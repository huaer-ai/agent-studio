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

type pendingSwitch struct {
	ch             chan switchAck
	timedOut       bool
	kind           string // "rpc" | "model" | "effort"
	prevModel      string
	effectiveModel string
	newRoute       string
	prevEffort     string
	nextEffort     string
	unapplied      string
}

const defaultSwitchAckTimeout = 2 * time.Second

func (r *ManagedProcess) resolvePendingSwitch(reqID string, ok bool, errMsg string) bool {
	r.mu.Lock()
	p, exists := r.pendingSwitches[reqID]
	if !exists {
		r.mu.Unlock()
		return false
	}
	delete(r.pendingSwitches, reqID)
	if !p.timedOut {
		r.mu.Unlock()
		select {
		case p.ch <- switchAck{ok: ok, errMsg: errMsg}:
		default:
		}
		return true
	}
	// Late backend response arrived after caller timed out: reconcile run state & emit event so summary never drifts.
	backend := r.backend
	curModel := r.model
	if ok && !r.status.IsTerminal() {
		switch p.kind {
		case "model":
			r.model = p.effectiveModel
			if p.newRoute != "" {
				r.providerRoute = p.newRoute
			}
			r.reasoningEffort = p.nextEffort
			r.unappliedReasoningEffort = p.unapplied
			r.mu.Unlock()
			evData := map[string]any{
				"backend":          string(backend),
				"previous_model":   p.prevModel,
				"model":            p.effectiveModel,
				"reasoning_effort": p.nextEffort,
				"late":             true,
			}
			if p.unapplied != "" {
				evData["unapplied_reasoning_effort"] = p.unapplied
			}
			r.buf.Append("model_switched", evData)
			return true
		case "effort":
			r.reasoningEffort = p.nextEffort
			r.unappliedReasoningEffort = ""
			r.mu.Unlock()
			r.buf.Append("model_switched", map[string]any{
				"backend":          string(backend),
				"previous_model":   curModel,
				"model":            curModel,
				"reasoning_effort": p.nextEffort,
				"late":             true,
			})
			return true
		}
	}
	r.mu.Unlock()
	if !ok && (p.kind == "model" || p.kind == "effort") {
		r.buf.Append("model_switch_rejected", map[string]any{
			"request_id":      reqID,
			"backend":         string(backend),
			"requested_model": p.effectiveModel,
			"model":           curModel,
			"error":           errMsg,
			"late":            true,
		})
	}
	return true
}

func (r *ManagedProcess) failPendingSwitchesLocked(reason string) {
	for id, p := range r.pendingSwitches {
		delete(r.pendingSwitches, id)
		if !p.timedOut {
			select {
			case p.ch <- switchAck{ok: false, errMsg: reason}:
			default:
			}
		}
	}
}

func (r *ManagedProcess) sendSwitchAndWait(reqID string, payload []byte, meta *pendingSwitch, wait time.Duration) (switchAck, bool, error) {
	r.mu.Lock()
	if r.status.IsTerminal() {
		r.mu.Unlock()
		return switchAck{}, false, errors.New("run-already-exited")
	}
	if r.stdinClosed || r.stdin == nil {
		r.mu.Unlock()
		return switchAck{}, false, errors.New("model-switch-write-failed: stdin closed")
	}
	if r.pendingSwitches == nil {
		r.pendingSwitches = make(map[string]*pendingSwitch)
	}
	r.pendingSwitches[reqID] = meta
	if _, err := r.stdin.Write(append(payload, '\n')); err != nil {
		delete(r.pendingSwitches, reqID)
		r.stdinClosed = true
		r.mu.Unlock()
		return switchAck{}, false, fmt.Errorf("model-switch-write-failed: %w", err)
	}
	r.mu.Unlock()

	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case ack := <-meta.ch:
		return ack, false, nil
	case <-timer.C:
		r.mu.Lock()
		if cur, stillPending := r.pendingSwitches[reqID]; stillPending && cur == meta {
			// Keep pending correlation so late ACK or late rejection reconciles state cleanly.
			cur.timedOut = true
		}
		r.mu.Unlock()
		// Drain if ack raced right as timer fired.
		select {
		case ack := <-meta.ch:
			return ack, false, nil
		default:
			return switchAck{}, true, nil
		}
	}
}

// SwitchModel performs an intra-backend live model switch across ALL launch modes with explicit
// request_id positive ACK confirmation, distinguishing:
//   - model-switch-next-turn-only: deterministically unsupported live (checked BEFORE writing stdin)
//   - model-switch-rejected: explicit backend error response (zero state mutation, zero model_switched)
//   - model-switch-result-unknown: sent to backend, timed out (pending correlation preserved for late response)
//   - confirmed: mutates run state only for attributes actually confirmed by the backend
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
	prevEffort := run.reasoningEffort
	backend := run.backend
	protocol := run.protocol
	if run.oneShot || run.stdinClosed || run.stdin == nil {
		run.mu.Unlock()
		return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-next-turn-only: active %s run is non-interactive (stdin closed); switch applies on next turn or fork", backend)
	}
	if protocol == protocolCodexAppServer {
		run.mu.Unlock()
		return proto.AgentSwitchModelResult{}, errors.New("model-switch-next-turn-only: codex app-server applies model/effort on turn/start and does not support out-of-band session/set_model")
	}
	if protocol == protocolAgyStream {
		run.mu.Unlock()
		return proto.AgentSwitchModelResult{}, errors.New("model-switch-next-turn-only: agy stream-json does not support live mid-run model switching")
	}
	newRoute, upstreamModel, effectiveModel, _, routeErr := selectModelRoute(s.managedDir, backend, p.Model, p.ReasoningEffort)
	if routeErr != nil {
		run.mu.Unlock()
		return proto.AgentSwitchModelResult{}, routeErr
	}
	canHotSwitchProvider := backend == proto.BackendOpencode && run.inContainer
	if !canHotSwitchProvider && newRoute != "" && newRoute != run.providerRoute {
		run.mu.Unlock()
		return proto.AgentSwitchModelResult{}, fmt.Errorf("provider-switch-requires-restart: active %s run is bound to provider %q and cannot hot-switch to %q; restart or fork session", backend, run.providerRoute, newRoute)
	}
	if protocol == protocolACP && run.nativeSessionID == "" {
		run.mu.Unlock()
		return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-next-turn-only: active %s ACP run has no established sessionId; switch applies on next turn", backend)
	}
	if effectiveModel == "" {
		effectiveModel = p.Model
	}
	modelChanged := effectiveModel != prevModel
	effortChanged := p.ReasoningEffort != "" && p.ReasoningEffort != prevEffort
	if backend == proto.BackendClaudeCode && !modelChanged && effortChanged {
		run.mu.Unlock()
		return proto.AgentSwitchModelResult{}, errors.New("model-switch-next-turn-only: claude-code control_request set_model cannot change reasoning_effort without model restart")
	}
	sessionID := run.nativeSessionID
	run.switchSeq++
	reqID := fmt.Sprintf("sw-%d", run.switchSeq)
	var effortReqID string
	if protocol == protocolACP && effortChanged {
		run.switchSeq++
		effortReqID = fmt.Sprintf("sw-%d", run.switchSeq)
	}
	run.mu.Unlock()

	wait := s.switchTimeout
	if wait <= 0 {
		wait = defaultSwitchAckTimeout
	}

	// ACP path: confirm session/set_model and (separately) session/set_config_option(configId="effort").
	if protocol == protocolACP {
		return s.switchModelACP(run, p, reqID, effortReqID, sessionID, prevModel, prevEffort, newRoute, upstreamModel, effectiveModel, modelChanged, effortChanged, wait)
	}

	// Claude Code (`set_model` carries model ONLY) vs Dsh (`switch_model` carries both).
	appliedEffort := prevEffort
	var unappliedEffort string
	if effortChanged {
		if backend == proto.BackendClaudeCode {
			unappliedEffort = p.ReasoningEffort
		} else {
			appliedEffort = p.ReasoningEffort
		}
	}
	ctrl := formatSwitchModelPayload(backend, reqID, sessionID, upstreamModel, appliedEffort)
	meta := &pendingSwitch{
		ch:             make(chan switchAck, 1),
		kind:           "model",
		prevModel:      prevModel,
		effectiveModel: effectiveModel,
		newRoute:       newRoute,
		prevEffort:     prevEffort,
		nextEffort:     appliedEffort,
		unapplied:      unappliedEffort,
	}
	ack, timedOut, sendErr := run.sendSwitchAndWait(reqID, ctrl, meta, wait)
	if sendErr != nil {
		return proto.AgentSwitchModelResult{}, sendErr
	}
	if timedOut {
		return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-result-unknown: backend %s did not confirm request %s within timeout", backend, reqID)
	}
	if !ack.ok {
		return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-rejected: %s", ack.errMsg)
	}
	return commitModelSwitch(run, p.RunID, backend, prevModel, effectiveModel, newRoute, appliedEffort, unappliedEffort)
}

func (s *Supervisor) switchModelACP(
	run *ManagedProcess,
	p proto.AgentSwitchModelParams,
	reqID, effortReqID, sessionID, prevModel, prevEffort, newRoute, upstreamModel, effectiveModel string,
	modelChanged, effortChanged bool,
	wait time.Duration,
) (proto.AgentSwitchModelResult, error) {
	backend := run.backend
	if modelChanged || !effortChanged {
		ctrl := formatSwitchModelPayload(backend, reqID, sessionID, upstreamModel, "")
		meta := &pendingSwitch{
			ch:             make(chan switchAck, 1),
			kind:           "model",
			prevModel:      prevModel,
			effectiveModel: effectiveModel,
			newRoute:       newRoute,
			prevEffort:     prevEffort,
			nextEffort:     prevEffort,
			unapplied:      p.ReasoningEffort,
		}
		if !effortChanged {
			meta.unapplied = ""
		}
		ack, timedOut, sendErr := run.sendSwitchAndWait(reqID, ctrl, meta, wait)
		if sendErr != nil {
			return proto.AgentSwitchModelResult{}, sendErr
		}
		if timedOut {
			return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-result-unknown: ACP backend %s did not confirm session/set_model %s within timeout", backend, reqID)
		}
		if !ack.ok {
			return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-rejected: %s", ack.errMsg)
		}
	}

	appliedEffort := prevEffort
	var unappliedEffort string
	if effortChanged {
		effCtrl := formatSetEffortPayload(effortReqID, sessionID, p.ReasoningEffort)
		effMeta := &pendingSwitch{
			ch:             make(chan switchAck, 1),
			kind:           "effort",
			prevModel:      effectiveModel,
			effectiveModel: effectiveModel,
			prevEffort:     prevEffort,
			nextEffort:     p.ReasoningEffort,
		}
		effAck, effTimedOut, effErr := run.sendSwitchAndWait(effortReqID, effCtrl, effMeta, wait)
		if effErr != nil {
			if modelChanged {
				_, _ = commitModelSwitch(run, p.RunID, backend, prevModel, effectiveModel, newRoute, prevEffort, p.ReasoningEffort)
			}
			return proto.AgentSwitchModelResult{}, effErr
		}
		if effTimedOut {
			if modelChanged {
				_, _ = commitModelSwitch(run, p.RunID, backend, prevModel, effectiveModel, newRoute, prevEffort, p.ReasoningEffort)
			}
			return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-result-unknown: ACP backend %s did not confirm effort %s within timeout", backend, effortReqID)
		}
		if !effAck.ok {
			if !modelChanged {
				return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-rejected: %s", effAck.errMsg)
			}
			unappliedEffort = p.ReasoningEffort
		} else {
			appliedEffort = p.ReasoningEffort
		}
	}
	return commitModelSwitch(run, p.RunID, backend, prevModel, effectiveModel, newRoute, appliedEffort, unappliedEffort)
}

func commitModelSwitch(run *ManagedProcess, runID string, backend proto.BackendName, prevModel, effectiveModel, newRoute, appliedEffort, unappliedEffort string) (proto.AgentSwitchModelResult, error) {
	run.mu.Lock()
	if run.status.IsTerminal() {
		run.mu.Unlock()
		return proto.AgentSwitchModelResult{}, errors.New("run-already-exited")
	}
	run.model = effectiveModel
	run.reasoningEffort = appliedEffort
	run.unappliedReasoningEffort = unappliedEffort
	if newRoute != "" {
		run.providerRoute = newRoute
	}
	run.mu.Unlock()

	evData := map[string]any{
		"backend":          string(backend),
		"previous_model":   prevModel,
		"model":            effectiveModel,
		"reasoning_effort": appliedEffort,
	}
	if unappliedEffort != "" {
		evData["unapplied_reasoning_effort"] = unappliedEffort
	}
	ev := run.buf.Append("model_switched", evData)
	return proto.AgentSwitchModelResult{
		RunID:                    runID,
		Backend:                  backend,
		Model:                    effectiveModel,
		ReasoningEffort:          appliedEffort,
		UnappliedReasoningEffort: unappliedEffort,
		Seq:                      ev.Seq,
	}, nil
}
