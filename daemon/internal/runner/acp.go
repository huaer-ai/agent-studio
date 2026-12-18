package runner

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/ringbuf"
)

const defaultACPInitTimeout = 8 * time.Second

type acpConfigOption struct {
	ID           string
	Category     string
	CurrentValue string
}

func normalizeACPEffortValue(v string) string {
	s := strings.TrimSpace(v)
	if strings.EqualFold(s, "default") {
		return ""
	}
	return s
}

func findACPConfigOption(opts []acpConfigOption, id, category string) (acpConfigOption, bool) {
	for _, opt := range opts {
		if (id != "" && opt.ID == id) || (category != "" && opt.Category == category) {
			return opt, true
		}
	}
	return acpConfigOption{}, false
}

func (r *ManagedProcess) updateACPConfigOptionsLocked(opts []acpConfigOption) {
	if opt, ok := findACPConfigOption(opts, "model", "model"); ok && opt.ID != "" {
		r.acpModelConfigID = opt.ID
		r.acpModelAdvertised = true
	}
	if opt, ok := findACPConfigOption(opts, "effort", "thought_level"); ok && opt.ID != "" {
		r.acpEffortConfigID = opt.ID
	}
}

func (r *ManagedProcess) applyACPModelValueLocked(managedDir, curModel string) string {
	if curModel == "" {
		return r.model
	}
	r.model = curModel
	if managedDir != "" {
		models := loadManagedModels(managedDir)
		if r.backend != proto.BackendOpencode && r.providerRoute != "" {
			if entry, ok := models[r.providerRoute]; ok && modelEntryHasID(entry.Models, curModel) {
				return r.model
			}
		}
		if prefix, bare, hasSlash := strings.Cut(curModel, "/"); hasSlash && prefix != "" && bare != "" {
			if entry, ok := models[prefix]; ok && backendCompatibleAPI(r.backend, entry.API) {
				r.providerRoute = prefix
				return r.model
			}
			// OpenCode qualifies every model with "<provider>/": an unknown provider prefix (e.g. "local-native/third")
			// means the session is on an unmanaged external provider, NOT the profile's default managed route.
			if r.backend == proto.BackendOpencode {
				r.providerRoute = ""
				return r.model
			}
		}
		if r.providerRoute != "" {
			return r.model
		}
		if resolvedRoute, _, _, _, err := selectModelRoute(managedDir, r.backend, curModel, ""); err == nil && resolvedRoute != "" {
			r.providerRoute = resolvedRoute
			return r.model
		}
		if len(models) > 0 {
			return r.model
		}
	}
	if idx := strings.IndexByte(curModel, '/'); idx > 0 {
		r.providerRoute = curModel[:idx]
	}
	return r.model
}

func (r *ManagedProcess) extractACPModelFromAckLocked(ack switchAck) string {
	if ack.currentModel != "" {
		return ack.currentModel
	}
	if ack.hasConfigOpts {
		if opt, ok := findACPConfigOption(ack.configOptions, r.acpModelConfigID, "model"); ok && opt.CurrentValue != "" {
			return opt.CurrentValue
		}
	}
	return ""
}

func (r *ManagedProcess) applyACPModelFromAckLocked(managedDir string, ack switchAck) string {
	return r.applyACPModelValueLocked(managedDir, r.extractACPModelFromAckLocked(ack))
}

// sendJSONRPCRequest sends one correlated JSON-RPC 2.0 request during ACP startup handshake.
func (r *ManagedProcess) sendJSONRPCRequest(reqID, method string, params map[string]any, timeout time.Duration) (switchAck, bool) {
	payload, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": reqID, "method": method, "params": params})
	if err != nil {
		return switchAck{ok: false, errMsg: err.Error()}, false
	}
	ch := make(chan switchAck, 1)
	r.mu.Lock()
	if r.status.IsTerminal() || r.stdinClosed || r.stdin == nil {
		r.mu.Unlock()
		return switchAck{ok: false, errMsg: "process exited"}, false
	}
	w := r.stdin
	entry := &pendingSwitch{ch: ch, kind: "rpc"}
	if r.pendingSwitches == nil {
		r.pendingSwitches = make(map[string]*pendingSwitch)
	}
	r.pendingSwitches[reqID] = entry
	r.mu.Unlock()
	r.stdinWriteMu.Lock()
	_, werr := w.Write(append(payload, '\n'))
	r.stdinWriteMu.Unlock()
	if werr != nil {
		r.mu.Lock()
		if r.pendingSwitches[reqID] == entry {
			delete(r.pendingSwitches, reqID)
		}
		r.stdinClosed = true
		r.closeInputQueue()
		r.mu.Unlock()
		return switchAck{ok: false, errMsg: werr.Error()}, false
	}

	if timeout <= 0 {
		timeout = defaultACPInitTimeout
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case ack := <-ch:
		return ack, false
	case <-timer.C:
		r.mu.Lock()
		delete(r.pendingSwitches, reqID)
		r.mu.Unlock()
		return switchAck{ok: false, errMsg: "acp handshake timeout"}, true
	}
}

// handshakeACP drives the mandatory ACP JSON-RPC 2.0 session establishment sequence:
// initialize -> session/load|session/new -> optional model override -> optional effort override.
func (r *ManagedProcess) handshakeACP(managedDir, workdir, requestedSessionID, requestedModel, targetRoute, upstreamModel, requestedEffort, profileEffort string, timeout time.Duration) error {
	if workdir == "" {
		workdir = "."
	}
	initAck, _ := r.sendJSONRPCRequest("acp-init", "initialize", map[string]any{"protocolVersion": 1, "clientCapabilities": map[string]any{}}, timeout)
	if !initAck.ok {
		return fmt.Errorf("acp-initialize-failed: %s", initAck.errMsg)
	}

	var sessAck switchAck
	var establishedID string
	if requestedSessionID != "" {
		sessAck, _ = r.sendJSONRPCRequest("acp-sess-load", "session/load", map[string]any{"sessionId": requestedSessionID, "cwd": workdir, "mcpServers": []any{}}, timeout)
		if !sessAck.ok {
			return fmt.Errorf("acp-session-resume-failed: %s", sessAck.errMsg)
		}
		establishedID = sessAck.sessionID
		if establishedID == "" {
			establishedID = requestedSessionID
		}
	} else {
		sessAck, _ = r.sendJSONRPCRequest("acp-sess-new", "session/new", map[string]any{"cwd": workdir, "mcpServers": []any{}}, timeout)
		if !sessAck.ok {
			return fmt.Errorf("acp-session-new-failed: %s", sessAck.errMsg)
		}
		establishedID = sessAck.sessionID
		if establishedID == "" {
			r.mu.Lock()
			establishedID = r.nativeSessionID
			r.mu.Unlock()
		}
		if establishedID == "" {
			return errors.New("acp-session-new-failed: backend did not return sessionId")
		}
	}

	r.mu.Lock()
	r.nativeSessionID = establishedID
	r.acpModelConfigID = "model"
	r.acpEffortConfigID = "effort"
	if sessAck.hasConfigOpts {
		r.updateACPConfigOptionsLocked(sessAck.configOptions)
	}
	reportedModel := r.extractACPModelFromAckLocked(sessAck)
	_ = r.applyACPModelFromAckLocked(managedDir, sessAck)
	curEffort := resolvePostModelACPEffort(sessAck, r.acpEffortConfigID, "", false)
	r.reasoningEffort = curEffort
	modelConfigID := r.acpModelConfigID
	modelAdvertised := r.acpModelAdvertised
	effortConfigID := r.acpEffortConfigID
	r.mu.Unlock()

	targetModel := upstreamModel
	if targetModel == "" {
		targetModel = requestedModel
	}
	if requestedModel != "" && targetModel != "" && reportedModel != targetModel {
		modAck, _ := r.sendJSONRPCRequest("acp-model", "session/set_config_option", map[string]any{"sessionId": establishedID, "configId": modelConfigID, "value": targetModel}, timeout)
		if !modAck.ok && !modelAdvertised && strings.Contains(modAck.errMsg, "-32601") {
			modAck, _ = r.sendJSONRPCRequest("acp-model-legacy", "session/set_model", map[string]any{"sessionId": establishedID, "modelId": targetModel}, timeout)
		}
		if !modAck.ok {
			return fmt.Errorf("acp-model-override-failed: %s", modAck.errMsg)
		}
		r.mu.Lock()
		if modAck.hasConfigOpts {
			r.updateACPConfigOptionsLocked(modAck.configOptions)
		}
		confirmed := r.extractACPModelFromAckLocked(modAck)
		bareTarget := strings.TrimPrefix(targetModel, targetRoute+"/")
		confirmedNamesOtherProvider := false
		if r.backend == proto.BackendOpencode && managedDir != "" {
			if prefix, bare, hasSlash := strings.Cut(confirmed, "/"); hasSlash && prefix != "" && bare != "" && prefix != targetRoute {
				if entry, ok := loadManagedModels(managedDir)[prefix]; ok && backendCompatibleAPI(r.backend, entry.API) {
					confirmedNamesOtherProvider = true
				}
			}
		}
		matchesTarget := confirmed == "" || confirmed == targetModel || confirmed == requestedModel ||
			(!confirmedNamesOtherProvider && targetRoute != "" && bareTarget != "" && confirmed == bareTarget)
		if matchesTarget && targetRoute != "" {
			r.providerRoute = targetRoute
			if confirmed != "" {
				r.model = confirmed
			} else {
				r.model = targetModel
			}
		} else if confirmed == "" {
			r.applyACPModelValueLocked(managedDir, targetModel)
		} else {
			r.applyACPModelValueLocked(managedDir, confirmed)
		}
		effortConfigID = r.acpEffortConfigID
		curEffort = resolvePostModelACPEffort(modAck, effortConfigID, curEffort, true)
		r.reasoningEffort = curEffort
		r.mu.Unlock()
	}

	desiredEffort := requestedEffort
	if requestedSessionID == "" && desiredEffort == "" {
		desiredEffort = profileEffort
	}
	if desiredEffort == "" || normalizeACPEffortValue(desiredEffort) == curEffort {
		return nil
	}
	effAck, _ := r.sendJSONRPCRequest("acp-effort", "session/set_config_option", map[string]any{"sessionId": establishedID, "configId": effortConfigID, "value": desiredEffort}, timeout)
	r.mu.Lock()
	if effAck.ok {
		if effAck.hasConfigOpts {
			r.updateACPConfigOptionsLocked(effAck.configOptions)
			r.reasoningEffort = resolvePostModelACPEffort(effAck, r.acpEffortConfigID, normalizeACPEffortValue(desiredEffort), false)
		} else {
			r.reasoningEffort = normalizeACPEffortValue(desiredEffort)
		}
		r.unappliedReasoningEffort = ""
	} else {
		r.reasoningEffort = curEffort
		r.unappliedReasoningEffort = desiredEffort
	}
	r.mu.Unlock()
	return nil
}

func resolvePostModelACPEffort(ack switchAck, effortConfigID, prevEffort string, modelChanged bool) string {
	if ack.hasConfigOpts {
		if opt, ok := findACPConfigOption(ack.configOptions, effortConfigID, "thought_level"); ok {
			return normalizeACPEffortValue(opt.CurrentValue)
		}
		return ""
	}
	if modelChanged {
		return ""
	}
	return normalizeACPEffortValue(prevEffort)
}

func (s *Supervisor) switchModelACP(
	run *ManagedProcess, p proto.AgentSwitchModelParams,
	reqID, sessionID, modelConfigID string, modelAdvertised bool,
	effortConfigID, prevModel, prevEffort, newRoute, upstreamModel, effectiveModel string,
	modelChanged, effortUnknown bool, modelGen, effortGen uint64, wait time.Duration,
) (proto.AgentSwitchModelResult, error) {
	backend := run.backend
	actualModel := effectiveModel
	actualRoute := newRoute
	postModelEffort := normalizeACPEffortValue(prevEffort)
	wantModelSend := modelChanged || p.ReasoningEffort == ""
	desiredEffort := normalizeACPEffortValue(p.ReasoningEffort)
	if wantModelSend {
		makeModelMeta := func() *pendingSwitch {
			return &pendingSwitch{
				ch: make(chan switchAck, 1), kind: "model", isACP: true, modelChanged: modelChanged,
				opGen: modelGen, modelGen: modelGen, effortGen: effortGen, prevModel: prevModel,
				upstreamModel: upstreamModel, effectiveModel: effectiveModel, newRoute: newRoute,
				prevEffort: prevEffort, requestedEffort: p.ReasoningEffort, unapplied: p.ReasoningEffort,
			}
		}
		ctrl := formatACPSetConfigOptionPayload(reqID, sessionID, modelConfigID, upstreamModel)
		ack, timedOut, sendErr := run.sendSwitchAndWait(reqID, ctrl, makeModelMeta(), wait)
		if sendErr != nil {
			return proto.AgentSwitchModelResult{}, sendErr
		}
		if timedOut {
			return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-result-unknown: ACP backend %s did not confirm model switch %s within timeout", backend, reqID)
		}
		// Fallback to legacy session/set_model ONLY when session/set_config_option returns -32601 on a server that did not advertise configId="model".
		if !ack.ok && !modelAdvertised && strings.Contains(ack.errMsg, "-32601") {
			run.mu.Lock()
			run.switchSeq++
			fbID := fmt.Sprintf("sw-%d", run.switchSeq)
			run.mu.Unlock()
			ack, timedOut, sendErr = run.sendSwitchAndWait(fbID, formatLegacyACPSetModelPayload(fbID, sessionID, upstreamModel), makeModelMeta(), wait)
			if sendErr != nil {
				return proto.AgentSwitchModelResult{}, sendErr
			}
			if timedOut {
				return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-result-unknown: ACP backend %s did not confirm session/set_model %s within timeout", backend, fbID)
			}
		}
		if !ack.ok {
			if ack.processExited {
				return proto.AgentSwitchModelResult{}, fmt.Errorf("run-already-exited: %s", ack.errMsg)
			}
			return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-rejected: %s", ack.errMsg)
		}
		modelMismatch := false
		if resolved, confirmedRoute, mismatch := resolveConfirmedACPModel(ack.currentModel, newRoute, upstreamModel, effectiveModel); resolved != "" {
			actualModel = resolved
			if confirmedRoute != "" {
				actualRoute = confirmedRoute
			}
			modelMismatch = mismatch
		}
		if ack.hasConfigOpts {
			run.mu.Lock()
			run.updateACPConfigOptionsLocked(ack.configOptions)
			effortConfigID = run.acpEffortConfigID
			run.mu.Unlock()
		}
		postModelEffort = resolvePostModelACPEffort(ack, effortConfigID, prevEffort, modelChanged)
		needPhase2 := !modelMismatch && p.ReasoningEffort != "" && (desiredEffort != postModelEffort || effortUnknown)
		phase1EffGen := effortGen
		if needPhase2 {
			phase1EffGen = 0
		}
		// Finding 3/5: commit Phase 1 atomically (state + ring seq) BEFORE sending Phase 2 so effort timeout & late ACKs never invert or partial-commit stale state.
		phase1Res, phase1Err := commitModelSwitch(run, p.RunID, reqID, backend, prevModel, actualModel, actualRoute, postModelEffort, "", true, false, modelGen, phase1EffGen)
		if phase1Err != nil {
			return proto.AgentSwitchModelResult{}, phase1Err
		}
		if modelMismatch {
			return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-rejected: backend confirmed active model %q instead of requested %q", actualModel, upstreamModel)
		}
		if !needPhase2 {
			return phase1Res, nil
		}
	}

	wantEffortSend := p.ReasoningEffort != "" && (desiredEffort != postModelEffort || effortUnknown)
	if !wantEffortSend {
		return commitModelSwitch(run, p.RunID, reqID, backend, prevModel, actualModel, "", postModelEffort, "", false, false, modelGen, effortGen)
	}
	run.mu.Lock()
	run.switchSeq++
	effReqID := fmt.Sprintf("sw-%d", run.switchSeq)
	run.effortSwitchGen++
	effGen := run.effortSwitchGen
	curModelGen := run.committedModelGen
	run.mu.Unlock()

	effCtrl := formatACPSetConfigOptionPayload(effReqID, sessionID, effortConfigID, p.ReasoningEffort)
	effMeta := &pendingSwitch{
		ch: make(chan switchAck, 1), kind: "effort", isACP: true, opGen: effGen, modelGen: curModelGen,
		prevModel: actualModel, upstreamModel: upstreamModel, effectiveModel: actualModel, newRoute: actualRoute,
		prevEffort: postModelEffort, requestedEffort: p.ReasoningEffort, nextEffort: desiredEffort,
	}
	effAck, effTimedOut, effErr := run.sendSwitchAndWait(effReqID, effCtrl, effMeta, wait)
	if effErr != nil {
		if wantModelSend {
			run.mu.Lock()
			run.unappliedReasoningEffort = p.ReasoningEffort
			run.mu.Unlock()
		}
		return proto.AgentSwitchModelResult{}, effErr
	}
	if effTimedOut {
		// Phase 1 is already committed & recorded in ring; late effort ACK will reconcile cleanly onto actualModel at a higher seq.
		return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-result-unknown: ACP backend %s did not confirm effort %s within timeout", backend, effReqID)
	}
	if !effAck.ok {
		if effAck.processExited {
			return proto.AgentSwitchModelResult{}, fmt.Errorf("run-already-exited: %s", effAck.errMsg)
		}
		if !wantModelSend {
			return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-rejected: %s", effAck.errMsg)
		}
		run.mu.Lock()
		if run.status.IsTerminal() {
			run.mu.Unlock()
			return proto.AgentSwitchModelResult{}, errors.New("run-already-exited")
		}
		run.unappliedReasoningEffort = p.ReasoningEffort
		ev, cbs := run.buf.AppendOnly("model_switched", map[string]any{
			"backend": string(backend), "previous_model": actualModel, "model": actualModel,
			"reasoning_effort": postModelEffort, "unapplied_reasoning_effort": p.ReasoningEffort,
		})
		run.mu.Unlock()
		ringbuf.Notify(ev, cbs)
		return proto.AgentSwitchModelResult{
			RunID: p.RunID, Backend: backend, Model: actualModel,
			ReasoningEffort: postModelEffort, UnappliedReasoningEffort: p.ReasoningEffort, Seq: ev.Seq,
		}, nil
	}
	appliedEffort, unappliedEffort := desiredEffort, ""
	if effAck.hasConfigOpts {
		run.mu.Lock()
		run.updateACPConfigOptionsLocked(effAck.configOptions)
		effortConfigID = run.acpEffortConfigID
		run.mu.Unlock()
		appliedEffort = resolvePostModelACPEffort(effAck, effortConfigID, desiredEffort, false)
		if p.ReasoningEffort != "" && appliedEffort != desiredEffort {
			unappliedEffort = p.ReasoningEffort
		}
	}
	confirmedModel, confirmedRoute, p2Mismatch := resolveConfirmedACPModel(effAck.currentModel, actualRoute, upstreamModel, actualModel)
	if p2Mismatch {
		run.mu.Lock()
		run.modelSwitchGen++
		nextMGen := run.modelSwitchGen
		run.mu.Unlock()
		_, _ = commitModelSwitch(run, p.RunID, effReqID, backend, actualModel, confirmedModel, confirmedRoute, appliedEffort, unappliedEffort, true, false, nextMGen, effGen)
		return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-rejected: backend confirmed active model %q instead of requested %q", confirmedModel, actualModel)
	}
	res, err := commitModelSwitch(run, p.RunID, effReqID, backend, actualModel, confirmedModel, confirmedRoute, appliedEffort, unappliedEffort, false, true, curModelGen, effGen)
	if err != nil {
		return proto.AgentSwitchModelResult{}, err
	}
	if _, _, activeMismatch := resolveConfirmedACPModel(res.Model, newRoute, upstreamModel, effectiveModel); activeMismatch {
		return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-rejected: backend active model is %q instead of requested %q", res.Model, effectiveModel)
	}
	return res, nil
}
