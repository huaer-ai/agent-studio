package runner

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

const defaultACPInitTimeout = 8 * time.Second

type acpConfigOption struct {
	ID           string
	Category     string
	CurrentValue string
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

// sendJSONRPCRequest sends one correlated JSON-RPC 2.0 request to an ACP process and waits for
// its response, process exit, or timeout. Used by the ACP startup handshake (initialize / session / effort).
func (r *ManagedProcess) sendJSONRPCRequest(reqID, method string, params map[string]any, timeout time.Duration) (switchAck, bool) {
	payload, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      reqID,
		"method":  method,
		"params":  params,
	})
	if err != nil {
		return switchAck{ok: false, errMsg: err.Error()}, false
	}
	ch := make(chan switchAck, 1)
	r.mu.Lock()
	if r.status.IsTerminal() || r.stdinClosed || r.stdin == nil {
		r.mu.Unlock()
		return switchAck{ok: false, errMsg: "process exited"}, false
	}
	if r.pendingSwitches == nil {
		r.pendingSwitches = make(map[string]*pendingSwitch)
	}
	r.pendingSwitches[reqID] = &pendingSwitch{ch: ch, kind: "rpc"}
	if _, err := r.stdin.Write(append(payload, '\n')); err != nil {
		delete(r.pendingSwitches, reqID)
		r.stdinClosed = true
		r.mu.Unlock()
		return switchAck{ok: false, errMsg: err.Error()}, false
	}
	r.mu.Unlock()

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
// 1. initialize (protocolVersion 1) — mandatory; failure aborts Start
// 2. session/load (when explicitly resuming nativeSessionID; NEVER silently falls back to session/new)
//    OR session/new (cwd + mcpServers: []) — mandatory; failure or missing sessionId aborts Start
// 3. optional session/set_config_option(configId: effortID, value: desiredEffort) when effort was requested.
// Only optional effort degrades to unappliedReasoningEffort; mandatory handshake failures return an error.
func (r *ManagedProcess) handshakeACP(workdir, requestedSessionID, desiredEffort string, timeout time.Duration) error {
	if workdir == "" {
		workdir = "."
	}
	initAck, _ := r.sendJSONRPCRequest("acp-init", "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
	}, timeout)
	if !initAck.ok {
		return fmt.Errorf("acp-initialize-failed: %s", initAck.errMsg)
	}

	var sessAck switchAck
	var establishedID string
	if requestedSessionID != "" {
		sessAck, _ = r.sendJSONRPCRequest("acp-sess-load", "session/load", map[string]any{
			"sessionId":  requestedSessionID,
			"cwd":        workdir,
			"mcpServers": []any{},
		}, timeout)
		if !sessAck.ok {
			return fmt.Errorf("acp-session-resume-failed: %s", sessAck.errMsg)
		}
		establishedID = sessAck.sessionID
		if establishedID == "" {
			establishedID = requestedSessionID
		}
	} else {
		sessAck, _ = r.sendJSONRPCRequest("acp-sess-new", "session/new", map[string]any{
			"cwd":        workdir,
			"mcpServers": []any{},
		}, timeout)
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
	effortConfigID := r.acpEffortConfigID
	r.mu.Unlock()

	if desiredEffort == "" {
		return nil
	}
	effAck, _ := r.sendJSONRPCRequest("acp-effort", "session/set_config_option", map[string]any{
		"sessionId": establishedID,
		"configId":  effortConfigID,
		"value":     desiredEffort,
	}, timeout)
	r.mu.Lock()
	if effAck.ok {
		if effAck.hasConfigOpts {
			r.updateACPConfigOptionsLocked(effAck.configOptions)
		}
		r.reasoningEffort = desiredEffort
		r.unappliedReasoningEffort = ""
	} else {
		r.reasoningEffort = ""
		r.unappliedReasoningEffort = desiredEffort
	}
	r.mu.Unlock()
	return nil
}

func resolvePostModelACPEffort(ack switchAck, effortConfigID, prevEffort string, modelChanged bool) string {
	if ack.hasConfigOpts {
		if opt, ok := findACPConfigOption(ack.configOptions, effortConfigID, "thought_level"); ok {
			return opt.CurrentValue
		}
		return ""
	}
	if modelChanged {
		return ""
	}
	return prevEffort
}

func (s *Supervisor) switchModelACP(
	run *ManagedProcess,
	p proto.AgentSwitchModelParams,
	reqID, sessionID, modelConfigID string,
	modelAdvertised bool,
	effortConfigID, prevModel, prevEffort, newRoute, upstreamModel, effectiveModel string,
	modelChanged bool,
	modelGen, effortGen uint64,
	wait time.Duration,
) (proto.AgentSwitchModelResult, error) {
	backend := run.backend
	postModelEffort := prevEffort
	wantModelSend := modelChanged || p.ReasoningEffort == ""
	if wantModelSend {
		ctrl := formatACPSetConfigOptionPayload(reqID, sessionID, modelConfigID, upstreamModel)
		meta := &pendingSwitch{
			ch:             make(chan switchAck, 1),
			kind:           "model",
			isACP:          true,
			modelChanged:   modelChanged,
			opGen:          modelGen,
			modelGen:       modelGen,
			effortGen:      effortGen,
			prevModel:      prevModel,
			effectiveModel: effectiveModel,
			newRoute:       newRoute,
			prevEffort:     prevEffort,
			nextEffort:     "",
			unapplied:      p.ReasoningEffort,
		}
		ack, timedOut, sendErr := run.sendSwitchAndWait(reqID, ctrl, meta, wait)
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
			fbMeta := &pendingSwitch{
				ch:             make(chan switchAck, 1),
				kind:           "model",
				isACP:          true,
				modelChanged:   modelChanged,
				opGen:          modelGen,
				modelGen:       modelGen,
				effortGen:      effortGen,
				prevModel:      prevModel,
				effectiveModel: effectiveModel,
				newRoute:       newRoute,
				prevEffort:     prevEffort,
				nextEffort:     "",
				unapplied:      p.ReasoningEffort,
			}
			ack, timedOut, sendErr = run.sendSwitchAndWait(fbID, formatLegacyACPSetModelPayload(fbID, sessionID, upstreamModel), fbMeta, wait)
			if sendErr != nil {
				return proto.AgentSwitchModelResult{}, sendErr
			}
			if timedOut {
				return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-result-unknown: ACP backend %s did not confirm session/set_model %s within timeout", backend, fbID)
			}
		}
		if !ack.ok {
			return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-rejected: %s", ack.errMsg)
		}
		if ack.hasConfigOpts {
			run.mu.Lock()
			run.updateACPConfigOptionsLocked(ack.configOptions)
			effortConfigID = run.acpEffortConfigID
			run.mu.Unlock()
		}
		postModelEffort = resolvePostModelACPEffort(ack, effortConfigID, prevEffort, modelChanged)
	}

	appliedEffort := postModelEffort
	var unappliedEffort string
	if p.ReasoningEffort != "" && p.ReasoningEffort != postModelEffort {
		run.mu.Lock()
		run.switchSeq++
		effReqID := fmt.Sprintf("sw-%d", run.switchSeq)
		run.mu.Unlock()
		effCtrl := formatACPSetConfigOptionPayload(effReqID, sessionID, effortConfigID, p.ReasoningEffort)
		effMeta := &pendingSwitch{
			ch:             make(chan switchAck, 1),
			kind:           "effort",
			isACP:          true,
			opGen:          effortGen,
			modelGen:       modelGen,
			prevModel:      effectiveModel,
			effectiveModel: effectiveModel,
			prevEffort:     postModelEffort,
			nextEffort:     p.ReasoningEffort,
		}
		effAck, effTimedOut, effErr := run.sendSwitchAndWait(effReqID, effCtrl, effMeta, wait)
		if effErr != nil {
			if modelChanged {
				_, _ = commitModelSwitch(run, p.RunID, backend, prevModel, effectiveModel, newRoute, postModelEffort, p.ReasoningEffort, modelGen, effortGen)
			}
			return proto.AgentSwitchModelResult{}, effErr
		}
		if effTimedOut {
			if modelChanged {
				_, _ = commitModelSwitch(run, p.RunID, backend, prevModel, effectiveModel, newRoute, postModelEffort, p.ReasoningEffort, modelGen, effortGen-1)
			}
			return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-result-unknown: ACP backend %s did not confirm effort %s within timeout", backend, effReqID)
		}
		if !effAck.ok {
			if !modelChanged {
				return proto.AgentSwitchModelResult{}, fmt.Errorf("model-switch-rejected: %s", effAck.errMsg)
			}
			unappliedEffort = p.ReasoningEffort
		} else {
			if effAck.hasConfigOpts {
				run.mu.Lock()
				run.updateACPConfigOptionsLocked(effAck.configOptions)
				run.mu.Unlock()
			}
			appliedEffort = p.ReasoningEffort
		}
	}
	return commitModelSwitch(run, p.RunID, backend, prevModel, effectiveModel, newRoute, appliedEffort, unappliedEffort, modelGen, effortGen)
}
