package runner

import (
	"encoding/json"
	"time"
)

const defaultACPInitTimeout = 8 * time.Second

// sendJSONRPCRequest sends one correlated JSON-RPC 2.0 request to an ACP process and waits for
// its response, process exit, or timeout. Used by the ACP startup handshake (initialize / session/new / effort).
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

// handshakeACP drives the standard ACP JSON-RPC 2.0 session establishment sequence:
// 1. initialize (protocolVersion 1)
// 2. session/load (when resuming nativeSessionID) or session/new (cwd + mcpServers: [])
// 3. optional session/set_config_option(configId: "effort", value: desiredEffort) when effort was requested.
// Only confirmed reasoning_effort is recorded on ManagedProcess; unconfirmed effort is surfaced via unappliedReasoningEffort.
func (r *ManagedProcess) handshakeACP(workdir, nativeSessionID, desiredEffort string, timeout time.Duration) {
	if workdir == "" {
		workdir = "."
	}
	initAck, _ := r.sendJSONRPCRequest("acp-init", "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
	}, timeout)
	if !initAck.ok {
		r.markStartupEffortUnapplied(desiredEffort)
		return
	}

	var sessAck switchAck
	if nativeSessionID != "" {
		sessAck, _ = r.sendJSONRPCRequest("acp-sess-load", "session/load", map[string]any{
			"sessionId":  nativeSessionID,
			"cwd":        workdir,
			"mcpServers": []any{},
		}, timeout)
	}
	if !sessAck.ok {
		sessAck, _ = r.sendJSONRPCRequest("acp-sess-new", "session/new", map[string]any{
			"cwd":        workdir,
			"mcpServers": []any{},
		}, timeout)
	}
	if !sessAck.ok {
		r.markStartupEffortUnapplied(desiredEffort)
		return
	}

	r.mu.Lock()
	sid := r.nativeSessionID
	r.mu.Unlock()
	if desiredEffort == "" {
		return
	}
	if sid == "" {
		r.markStartupEffortUnapplied(desiredEffort)
		return
	}
	effAck, _ := r.sendJSONRPCRequest("acp-effort", "session/set_config_option", map[string]any{
		"sessionId": sid,
		"configId":  "effort",
		"value":     desiredEffort,
	}, timeout)
	r.mu.Lock()
	if effAck.ok {
		r.reasoningEffort = desiredEffort
		r.unappliedReasoningEffort = ""
	} else {
		r.reasoningEffort = ""
		r.unappliedReasoningEffort = desiredEffort
	}
	r.mu.Unlock()
}

func (r *ManagedProcess) markStartupEffortUnapplied(desiredEffort string) {
	if desiredEffort == "" {
		return
	}
	r.mu.Lock()
	r.reasoningEffort = ""
	r.unappliedReasoningEffort = desiredEffort
	r.mu.Unlock()
}
