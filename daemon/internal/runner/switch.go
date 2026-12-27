package runner

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/ringbuf"
)

type switchAck struct {
	ok               bool
	processExited    bool
	errMsg           string
	hasConfigOpts    bool
	configOptions    []acpConfigOption
	currentModel     string
	sessionID        string
	invalidSessionID bool
}

type pendingSwitch struct {
	ch              chan switchAck
	timedOut        bool
	kind            string // "rpc" | "model" | "effort"
	isACP           bool
	modelChanged    bool
	opGen           uint64
	modelGen        uint64
	issuedModelGen  uint64
	effortGen       uint64
	prevModel       string
	upstreamModel   string
	effectiveModel  string
	newRoute        string
	prevEffort      string
	requestedEffort string
	nextEffort      string
	unapplied       string
}

const defaultSwitchAckTimeout = 2 * time.Second

// tryCommitModelLocked is the single authoritative commit check shared by BOTH normal ACKs and late ACKs
// so out-of-order responses can NEVER roll back a newer confirmed model or emit a regressive model_switched event.
func (r *ManagedProcess) tryCommitModelLocked(reqID, prevModel, effectiveModel, newRoute, appliedEffort, unappliedEffort string, modelGen, effortGen uint64, late bool) (string, map[string]any, bool, string) {
	if modelGen <= r.committedModelGen || modelGen <= r.effortConfirmedModelGen {
		return "model_switch_superseded", map[string]any{
			"request_id":      reqID,
			"backend":         string(r.backend),
			"requested_model": effectiveModel,
			"active_model":    r.model,
			"late":            late,
		}, false, r.model
	}
	r.model = effectiveModel
	if newRoute != "" {
		r.providerRoute = newRoute
	}
	r.reasoningEffort = appliedEffort
	r.unappliedReasoningEffort = unappliedEffort
	r.committedModelGen = modelGen
	if effortGen > r.committedEffortGen {
		r.committedEffortGen = effortGen
	}
	evData := map[string]any{
		"backend":          string(r.backend),
		"previous_model":   prevModel,
		"model":            effectiveModel,
		"reasoning_effort": appliedEffort,
	}
	if late {
		evData["late"] = true
	}
	if unappliedEffort != "" {
		evData["unapplied_reasoning_effort"] = unappliedEffort
	}
	return "model_switched", evData, true, r.model
}

// tryCommitEffortLocked is the single authoritative effort-only commit check shared by normal ACKs and late ACKs.
// When the ACK explicitly confirmed a model/route in configOptions, it commits both model and providerRoute together.
func (r *ManagedProcess) tryCommitEffortLocked(reqID, confirmedModel, confirmedRoute, nextEffort, unapplied string, modelGen, issuedModelGen, effortGen uint64, late bool) (string, map[string]any, bool, string) {
	if effortGen <= r.committedEffortGen || modelGen < r.committedModelGen {
		return "model_switch_superseded", map[string]any{
			"request_id":       reqID,
			"backend":          string(r.backend),
			"requested_effort": nextEffort,
			"active_effort":    r.reasoningEffort,
			"active_model":     r.model,
			"late":             late,
		}, false, r.reasoningEffort
	}
	prevModel := r.model
	if confirmedModel != "" && confirmedModel != r.model {
		r.model = confirmedModel
		if issuedModelGen > r.effortConfirmedModelGen {
			r.effortConfirmedModelGen = issuedModelGen
		}
	}
	if confirmedRoute != "" {
		r.providerRoute = confirmedRoute
	}
	r.reasoningEffort = nextEffort
	r.unappliedReasoningEffort = unapplied
	r.committedEffortGen = effortGen
	evData := map[string]any{
		"backend":          string(r.backend),
		"previous_model":   prevModel,
		"model":            r.model,
		"reasoning_effort": nextEffort,
	}
	if late {
		evData["late"] = true
	}
	if unapplied != "" {
		evData["unapplied_reasoning_effort"] = unapplied
	}
	return "model_switched", evData, true, r.reasoningEffort
}

func (r *ManagedProcess) resolvePendingSwitch(reqID string, ack switchAck) bool {
	r.mu.Lock()
	p, exists := r.pendingSwitches[reqID]
	if !exists {
		r.mu.Unlock()
		return false
	}
	delete(r.pendingSwitches, reqID)
	if !p.timedOut {
		// Deliver into buffered channel BEFORE releasing r.mu so timer.C can NEVER observe a missing pending entry AND empty channel.
		select {
		case p.ch <- ack:
		default:
		}
		r.mu.Unlock()
		return true
	}
	// Late response arrived after timeout: verify generation BEFORE mutating any configOptions metadata or state!
	backend := r.backend
	curModel := r.model
	if ack.ok && !r.status.IsTerminal() {
		switch p.kind {
		case "model":
			appliedEffort, actualModel, actualRoute, unapplied := p.nextEffort, p.effectiveModel, p.newRoute, p.unapplied
			if p.opGen > r.committedModelGen && p.opGen > r.effortConfirmedModelGen && p.isACP {
				if ack.hasConfigOpts {
					r.updateACPConfigOptionsLocked(ack.configOptions)
				}
				if resolved, confirmedRoute, _ := resolveConfirmedACPModel(r.extractACPModelFromAckLocked(ack), p.newRoute, p.upstreamModel, p.effectiveModel); resolved != "" {
					actualModel = resolved
					if confirmedRoute != "" {
						actualRoute = confirmedRoute
					}
				}
				appliedEffort = resolvePostModelACPEffort(ack, r.acpEffortConfigID, p.prevEffort, p.modelChanged)
				if unapplied != "" && normalizeACPEffortValue(unapplied) == normalizeACPEffortValue(appliedEffort) {
					unapplied = ""
				}
			}
			evKind, evData, _, _ := r.tryCommitModelLocked(reqID, p.prevModel, actualModel, actualRoute, appliedEffort, unapplied, p.opGen, p.effortGen, true)
			ev, cbs := r.buf.AppendOnly(evKind, evData)
			r.mu.Unlock()
			ringbuf.Notify(ev, cbs)
			return true
		case "effort":
			nextEffort, confirmedModel, confirmedRoute, unapplied := p.nextEffort, "", "", ""
			if p.opGen > r.committedEffortGen && p.modelGen >= r.committedModelGen && p.isACP {
				if ack.hasConfigOpts {
					r.updateACPConfigOptionsLocked(ack.configOptions)
					nextEffort = resolvePostModelACPEffort(ack, r.acpEffortConfigID, p.nextEffort, false)
					if p.requestedEffort != "" && nextEffort != p.nextEffort {
						unapplied = p.requestedEffort
					}
				}
				confirmedModel, confirmedRoute, _ = resolveConfirmedACPModel(r.extractACPModelFromAckLocked(ack), p.newRoute, p.upstreamModel, p.effectiveModel)
			}
			evKind, evData, _, _ := r.tryCommitEffortLocked(reqID, confirmedModel, confirmedRoute, nextEffort, unapplied, p.modelGen, p.issuedModelGen, p.opGen, true)
			ev, cbs := r.buf.AppendOnly(evKind, evData)
			r.mu.Unlock()
			ringbuf.Notify(ev, cbs)
			return true
		}
	}
	if !ack.ok && (p.kind == "model" || p.kind == "effort") {
		ev, cbs := r.buf.AppendOnly("model_switch_rejected", map[string]any{
			"request_id":      reqID,
			"backend":         string(backend),
			"requested_model": p.effectiveModel,
			"model":           curModel,
			"error":           ack.errMsg,
			"late":            true,
		})
		r.mu.Unlock()
		ringbuf.Notify(ev, cbs)
		return true
	}
	r.mu.Unlock()
	return true
}

func (r *ManagedProcess) failPendingSwitchesLocked(reason string) {
	for id, p := range r.pendingSwitches {
		delete(r.pendingSwitches, id)
		if !p.timedOut {
			select {
			case p.ch <- switchAck{ok: false, processExited: true, errMsg: reason}:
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
	w := r.stdin
	if r.pendingSwitches == nil {
		r.pendingSwitches = make(map[string]*pendingSwitch)
	}
	r.pendingSwitches[reqID] = meta
	r.mu.Unlock()
	werr := writeStdinBounded(&r.stdinWriteMu, w, append(payload, '\n'), wait)
	if werr != nil {
		r.mu.Lock()
		if r.pendingSwitches[reqID] == meta {
			delete(r.pendingSwitches, reqID)
		}
		stdinToClose := r.stdin
		r.stdin = nil
		r.stdinClosed = true
		r.abortInputQueue()
		r.mu.Unlock()
		if stdinToClose != nil {
			_ = stdinToClose.Close()
		}
		return switchAck{}, false, fmt.Errorf("model-switch-write-failed: %w", werr)
	}

	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case ack := <-meta.ch:
		return ack, false, nil
	case <-timer.C:
		r.mu.Lock()
		if cur, stillPending := r.pendingSwitches[reqID]; stillPending && cur == meta {
			// Single synchronization boundary with resolvePendingSwitch: timer owns timeout & marks generation unknown.
			cur.timedOut = true
			if cur.kind == "model" && cur.opGen > r.timedOutModelGen {
				r.timedOutModelGen = cur.opGen
			}
			if cur.kind == "effort" && cur.opGen > r.timedOutEffortGen {
				r.timedOutEffortGen = cur.opGen
			}
			r.mu.Unlock()
			return switchAck{}, true, nil
		}
		r.mu.Unlock()
		// pendingSwitches[reqID] was already removed by resolvePendingSwitch/failPendingSwitchesLocked after buffering ack in meta.ch.
		return <-meta.ch, false, nil
	}
}

// SwitchModel performs an intra-backend live model switch across ALL launch modes with per-run serialization,
// explicit request_id positive ACK confirmation, atomic timeout/ACK handoff, and protocol-accurate effort handling.
func (s *Supervisor) SwitchModel(p proto.AgentSwitchModelParams) (proto.AgentSwitchModelResult, error) {
	if strings.TrimSpace(p.Model) == "" {
		return proto.AgentSwitchModelResult{}, errors.New("model is required")
	}
	s.mu.Lock()
	run, replayOnly, evicted := s.lookupRunLocked(p.RunID)
	s.mu.Unlock()
	if evicted || (run != nil && replayOnly) {
		return proto.AgentSwitchModelResult{}, errors.New("run-already-exited")
	}
	if run == nil {
		return proto.AgentSwitchModelResult{}, errors.New("run-not-found")
	}

	run.switchMu.Lock()
	defer run.switchMu.Unlock()

	run.mu.Lock()
	if run.status.IsTerminal() {
		run.mu.Unlock()
		return proto.AgentSwitchModelResult{}, errors.New("run-already-exited")
	}
	if run.handshakePending {
		run.mu.Unlock()
		return proto.AgentSwitchModelResult{}, errors.New("run-handshake-pending")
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
	modelUnknown := run.timedOutModelGen > run.committedModelGen
	effortUnknown := run.timedOutEffortGen > run.committedEffortGen
	modelChanged := effectiveModel != prevModel || modelUnknown
	effortChanged := p.ReasoningEffort != "" && (normalizeACPEffortValue(p.ReasoningEffort) != normalizeACPEffortValue(prevEffort) || effortUnknown)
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
	if modelChanged || (protocol == protocolACP && p.ReasoningEffort == "") || protocol != protocolACP {
		run.modelSwitchGen++
		modelGen = run.modelSwitchGen
	} else {
		modelGen = run.committedModelGen
	}
	if effortChanged || (protocol == protocolACP && modelChanged) {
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
		return s.switchModelACP(run, p, reqID, sessionID, modelConfigID, modelAdvertised, effortConfigID, prevModel, prevEffort, newRoute, upstreamModel, effectiveModel, modelChanged, effortUnknown, modelGen, effortGen, wait)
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
		ch: make(chan switchAck, 1), kind: "model", modelChanged: modelChanged,
		opGen: modelGen, modelGen: modelGen, effortGen: effortGen,
		prevModel: prevModel, effectiveModel: effectiveModel, newRoute: newRoute,
		prevEffort: prevEffort, nextEffort: appliedEffort, unapplied: unappliedEffort,
	}
	ack, timedOut, sendErr := run.sendSwitchAndWait(reqID, ctrl, meta, wait)
	if sendErr != nil {
		return proto.AgentSwitchModelResult{}, sendErr
	}
	if timedOut {
		return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-result-unknown: backend %s did not confirm request %s within timeout", backend, reqID)
	}
	if !ack.ok {
		if ack.processExited {
			return proto.AgentSwitchModelResult{}, fmt.Errorf("run-already-exited: %s", ack.errMsg)
		}
		return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-rejected: %s", ack.errMsg)
	}
	return commitModelSwitch(run, p.RunID, reqID, backend, prevModel, effectiveModel, newRoute, appliedEffort, unappliedEffort, true, false, modelGen, effortGen)
}

func commitModelSwitch(run *ManagedProcess, runID, reqID string, backend proto.BackendName, prevModel, effectiveModel, newRoute, appliedEffort, unappliedEffort string, commitModel, commitEffort bool, modelGen, effortGen uint64) (proto.AgentSwitchModelResult, error) {
	return commitModelSwitchWithIssued(run, runID, reqID, backend, prevModel, effectiveModel, newRoute, appliedEffort, unappliedEffort, commitModel, commitEffort, modelGen, 0, effortGen)
}

func commitModelSwitchWithIssued(run *ManagedProcess, runID, reqID string, backend proto.BackendName, prevModel, effectiveModel, newRoute, appliedEffort, unappliedEffort string, commitModel, commitEffort bool, modelGen, issuedModelGen, effortGen uint64) (proto.AgentSwitchModelResult, error) {
	run.mu.Lock()
	if run.status.IsTerminal() {
		run.mu.Unlock()
		return proto.AgentSwitchModelResult{}, errors.New("run-already-exited")
	}
	if run.handshakePending {
		run.mu.Unlock()
		return proto.AgentSwitchModelResult{}, errors.New("run-handshake-pending")
	}
	if !commitModel && !commitEffort {
		res := proto.AgentSwitchModelResult{
			RunID: runID, Backend: backend, Model: run.model,
			ReasoningEffort: run.reasoningEffort, UnappliedReasoningEffort: run.unappliedReasoningEffort, Seq: run.buf.LastSeq(),
		}
		run.mu.Unlock()
		return res, nil
	}
	var evKind string
	var evData map[string]any
	var committed bool
	var activeVal string
	if commitModel {
		evKind, evData, committed, activeVal = run.tryCommitModelLocked(reqID, prevModel, effectiveModel, newRoute, appliedEffort, unappliedEffort, modelGen, effortGen, false)
	} else {
		evKind, evData, committed, activeVal = run.tryCommitEffortLocked(reqID, effectiveModel, newRoute, appliedEffort, unappliedEffort, modelGen, issuedModelGen, effortGen, false)
	}
	curModel := run.model
	curEffort := run.reasoningEffort
	curUnapplied := run.unappliedReasoningEffort
	ev, cbs := run.buf.AppendOnly(evKind, evData)
	run.mu.Unlock()

	ringbuf.Notify(ev, cbs)
	if !committed {
		return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-superseded: switch %s superseded by active %s", reqID, activeVal)
	}
	return proto.AgentSwitchModelResult{
		RunID: runID, Backend: backend, Model: curModel,
		ReasoningEffort: curEffort, UnappliedReasoningEffort: curUnapplied, Seq: ev.Seq,
	}, nil
}
