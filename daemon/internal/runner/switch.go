package runner

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

type switchAck struct {
	ok            bool
	errMsg        string
	hasConfigOpts bool
	configOptions []acpConfigOption
	sessionID     string
}

type pendingSwitch struct {
	ch             chan switchAck
	timedOut       bool
	kind           string // "rpc" | "model" | "effort"
	isACP          bool
	modelChanged   bool
	opGen          uint64
	modelGen       uint64
	effortGen      uint64
	prevModel      string
	effectiveModel string
	newRoute       string
	prevEffort     string
	nextEffort     string
	unapplied      string
}

const defaultSwitchAckTimeout = 2 * time.Second

func (r *ManagedProcess) resolvePendingSwitch(reqID string, ack switchAck) bool {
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
		case p.ch <- ack:
		default:
		}
		return true
	}
	// Late response arrived after timeout: enforce monotonic generation ordering so superseded ACKs never overwrite newer confirmed state.
	backend := r.backend
	curModel := r.model
	curEffort := r.reasoningEffort
	if ack.ok && !r.status.IsTerminal() {
		switch p.kind {
		case "model":
			if p.opGen <= r.committedModelGen {
				r.mu.Unlock()
				r.buf.Append("model_switch_superseded", map[string]any{
					"request_id":      reqID,
					"backend":         string(backend),
					"requested_model": p.effectiveModel,
					"active_model":    curModel,
					"late":            true,
				})
				return true
			}
			appliedEffort := p.nextEffort
			if p.isACP {
				if ack.hasConfigOpts {
					r.updateACPConfigOptionsLocked(ack.configOptions)
				}
				appliedEffort = resolvePostModelACPEffort(ack, r.acpEffortConfigID, p.prevEffort, p.modelChanged)
			}
			r.model = p.effectiveModel
			if p.newRoute != "" {
				r.providerRoute = p.newRoute
			}
			r.reasoningEffort = appliedEffort
			r.unappliedReasoningEffort = p.unapplied
			r.committedModelGen = p.opGen
			if p.effortGen > r.committedEffortGen {
				r.committedEffortGen = p.effortGen
			}
			r.mu.Unlock()
			evData := map[string]any{
				"backend":          string(backend),
				"previous_model":   p.prevModel,
				"model":            p.effectiveModel,
				"reasoning_effort": appliedEffort,
				"late":             true,
			}
			if p.unapplied != "" {
				evData["unapplied_reasoning_effort"] = p.unapplied
			}
			r.buf.Append("model_switched", evData)
			return true
		case "effort":
			if p.opGen <= r.committedEffortGen || p.modelGen < r.committedModelGen {
				r.mu.Unlock()
				r.buf.Append("model_switch_superseded", map[string]any{
					"request_id":       reqID,
					"backend":          string(backend),
					"requested_effort": p.nextEffort,
					"active_effort":    curEffort,
					"active_model":     curModel,
					"late":             true,
				})
				return true
			}
			if ack.hasConfigOpts {
				r.updateACPConfigOptionsLocked(ack.configOptions)
			}
			r.reasoningEffort = p.nextEffort
			r.unappliedReasoningEffort = ""
			r.committedEffortGen = p.opGen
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
	if !ack.ok && (p.kind == "model" || p.kind == "effort") {
		r.buf.Append("model_switch_rejected", map[string]any{
			"request_id":      reqID,
			"backend":         string(backend),
			"requested_model": p.effectiveModel,
			"model":           curModel,
			"error":           ack.errMsg,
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
		select {
		case ack := <-meta.ch:
			return ack, false, nil
		default:
			return switchAck{}, true, nil
		}
	}
}

// SwitchModel performs an intra-backend live model switch across ALL launch modes with explicit
// request_id positive ACK confirmation, monotonic generation fencing, and protocol-accurate effort handling.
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
	modelConfigID := run.acpModelConfigID
	if modelConfigID == "" {
		modelConfigID = "model"
	}
	modelAdvertised := run.acpModelAdvertised
	effortConfigID := run.acpEffortConfigID
	if effortConfigID == "" {
		effortConfigID = "effort"
	}
	run.switchSeq++
	reqID := fmt.Sprintf("sw-%d", run.switchSeq)
	var modelGen, effortGen uint64
	if modelChanged || !effortChanged || protocol != protocolACP {
		run.modelSwitchGen++
		modelGen = run.modelSwitchGen
	} else {
		modelGen = run.committedModelGen
	}
	if p.ReasoningEffort != "" || (protocol == protocolACP && modelChanged) {
		run.effortSwitchGen++
		effortGen = run.effortSwitchGen
	} else {
		effortGen = run.committedEffortGen
	}
	run.mu.Unlock()

	wait := s.switchTimeout
	if wait <= 0 {
		wait = defaultSwitchAckTimeout
	}

	if protocol == protocolACP {
		return s.switchModelACP(run, p, reqID, sessionID, modelConfigID, modelAdvertised, effortConfigID, prevModel, prevEffort, newRoute, upstreamModel, effectiveModel, modelChanged, modelGen, effortGen, wait)
	}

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
		modelChanged:   modelChanged,
		opGen:          modelGen,
		modelGen:       modelGen,
		effortGen:      effortGen,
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
	return commitModelSwitch(run, p.RunID, backend, prevModel, effectiveModel, newRoute, appliedEffort, unappliedEffort, modelGen, effortGen)
}

func commitModelSwitch(run *ManagedProcess, runID string, backend proto.BackendName, prevModel, effectiveModel, newRoute, appliedEffort, unappliedEffort string, modelGen, effortGen uint64) (proto.AgentSwitchModelResult, error) {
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
	if modelGen > run.committedModelGen {
		run.committedModelGen = modelGen
	}
	if effortGen > run.committedEffortGen {
		run.committedEffortGen = effortGen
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
