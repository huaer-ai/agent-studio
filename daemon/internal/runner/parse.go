package runner

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/ringbuf"
)

func (r *ManagedProcess) canEmitOutput() bool {
	r.mu.Lock()
	ok := !r.handshakePending && !r.exitedEmitted
	r.mu.Unlock()
	return ok
}

// appendOutputEvent appends child-originated events strictly after startup completes
// (handshakePending==false) and before terminal exit (exitedEmitted==false). During ACP
// handshake, bounded startup output is buffered and flushed after started only on success (#226).
func (r *ManagedProcess) appendOutputEvent(kind string, data map[string]any) bool {
	r.mu.Lock()
	if r.exitedEmitted {
		r.mu.Unlock()
		return false
	}
	if r.handshakePending {
		if kind != "native_session" && len(r.preStartEvents) < 64 {
			r.preStartEvents = append(r.preStartEvents, pendingOutputEvent{kind: kind, data: data})
		}
		r.mu.Unlock()
		return false
	}
	ev, subs := r.buf.AppendOnly(kind, data)
	r.mu.Unlock()
	ringbuf.Notify(ev, subs)
	return true
}

func (r *ManagedProcess) ingestLine(stream, line string) {
	trimmed := strings.TrimSpace(line)
	if strings.HasPrefix(trimmed, "{") {
		var obj map[string]any
		if err := json.Unmarshal([]byte(trimmed), &obj); err == nil {
			r.ingestStructured(obj)
			return
		}
	}
	r.appendOutputEvent(stream, map[string]any{"text": line})
}

func validCLIArgValue(s string) bool {
	if s == "" || len(s) > 256 || s[0] == '-' {
		return false
	}
	for _, r := range s {
		if r <= 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func validateStartArgValues(p proto.AgentStartParams) error {
	if p.NativeSessionID != "" && !validCLIArgValue(p.NativeSessionID) {
		return fmt.Errorf("invalid-session-id: unsafe native_session_id")
	}
	if p.Model != "" && !validCLIArgValue(p.Model) {
		return fmt.Errorf("invalid-model: unsafe model value")
	}
	if p.ReasoningEffort != "" && !validCLIArgValue(p.ReasoningEffort) {
		return fmt.Errorf("invalid-reasoning-effort: unsafe reasoning_effort value")
	}
	return nil
}

func (r *ManagedProcess) captureSessionID(obj map[string]any) (string, bool) {
	var sid string
	for _, key := range []string{"session_id", "sessionID", "thread_id", "conversation_id"} {
		if v, ok := obj[key].(string); ok && v != "" {
			sid = v
			break
		}
	}
	if sid == "" {
		if sess, ok := obj["session"].(map[string]any); ok {
			if v, ok := sess["id"].(string); ok && v != "" {
				sid = v
			}
		}
	}
	if sid == "" {
		if res, ok := obj["result"].(map[string]any); ok {
			for _, key := range []string{"sessionId", "session_id"} {
				if v, ok := res[key].(string); ok && v != "" {
					sid = v
					break
				}
			}
		}
	}
	if !validCLIArgValue(sid) {
		return "", false
	}
	r.mu.Lock()
	if r.protocol == protocolACP && !r.handshakePending && r.nativeSessionID != "" {
		r.mu.Unlock()
		return "", false
	}
	changed := r.nativeSessionID != sid
	if changed {
		r.nativeSessionID = sid
	}
	r.mu.Unlock()
	return sid, changed
}

func isDaemonAuthoritativeEvent(kind string) bool {
	switch kind {
	case "started", "exited", "approval_resolved",
		"model_switched", "model_switch_superseded",
		"model_switch_rejected", "model_switch_ack":
		return true
	default:
		return false
	}
}

func (r *ManagedProcess) ingestStructured(obj map[string]any) {
	sid, newlyCaptured := r.captureSessionID(obj)

	// 0. Correlate backend confirmations / rejections for pending ACP handshake or live SwitchModel requests.
	if r.tryResolveSwitchResponse(obj) {
		if newlyCaptured && sid != "" {
			r.appendOutputEvent("native_session", map[string]any{"session_id": sid})
		}
		return
	}
	if !r.canEmitOutput() {
		return
	}

	// 1. Explicit studio envelope protocol (used by shims, fixtures, and custom wrappers).
	if kind, ok := obj["event"].(string); ok && kind != "" {
		if newlyCaptured && sid != "" {
			r.appendOutputEvent("native_session", map[string]any{"session_id": sid})
		}
		if kind == "native_session" {
			return
		}
		if isDaemonAuthoritativeEvent(kind) {
			r.appendOutputEvent("stdout", obj)
			return
		}
		if kind == "approval_request" {
			aid, rawID := jsonIDToString(obj["approval_id"])
			if aid == "" {
				aid, rawID = jsonIDToString(obj["id"])
			}
			r.emitApprovalRequestWithMeta(aid, approvalMetaEntry{rawID: rawID}, obj)
			return
		}
		if kind == "tool_call" || kind == "tool_use" {
			r.emitToolCall(obj, "", "running")
			return
		}
		if kind == "tool_result" {
			r.emitToolResult(obj, "", "completed")
			return
		}
		if r.ingestAgyEvent(kind, obj) {
			return
		}
		r.appendOutputEvent(kind, obj)
		return
	}

	if newlyCaptured && sid != "" {
		r.appendOutputEvent("native_session", map[string]any{"session_id": sid})
	}

	// 2. JSON-RPC 2.0 notifications & requests (ACP: opencode/agy; Codex App-Server) (#57.4).
	if r.ingestJSONRPCMethod(obj) {
		return
	}

	typ, _ := obj["type"].(string)
	switch typ {
	case "system":
		// Init metadata (session_id already emitted as native_session above).
		return

	case "control_request":
		aid, rawID := jsonIDToString(obj["request_id"])
		if aid == "" {
			aid, rawID = jsonIDToString(obj["approval_id"])
		}
		if !validApprovalID(aid) {
			return
		}
		payload := boundedDetails(map[string]any{"request": obj["request"], "raw": obj})
		if payload["details_truncated"] == true {
			payload = boundedDetails(map[string]any{"request": obj["request"]})
		}
		payload["approval_id"] = aid
		r.emitApprovalRequestWithMeta(aid, approvalMetaEntry{rawID: rawID}, payload)
		return

	case "content_block_delta":
		if delta, ok := obj["delta"].(map[string]any); ok {
			if txt, ok := delta["text"].(string); ok && txt != "" {
				r.markAssistantTextSeen()
				r.appendOutputEvent("assistant_delta", map[string]any{"text": txt})
				return
			}
			if td, ok := delta["thinking"].(string); ok && td != "" {
				r.appendOutputEvent("reasoning_delta", map[string]any{"text": td})
				return
			}
		}
		return

	case "stream_event":
		if ev, ok := obj["event"].(map[string]any); ok {
			r.ingestStructured(ev)
			return
		}
		return

	case "assistant":
		if msg, ok := obj["message"].(map[string]any); ok {
			if blocks, ok := msg["content"].([]any); ok {
				for _, rawBlock := range blocks {
					blk, ok := rawBlock.(map[string]any)
					if !ok {
						continue
					}
					switch blk["type"] {
					case "text":
						if txt, ok := blk["text"].(string); ok && txt != "" {
							r.markAssistantTextSeen()
							r.appendOutputEvent("assistant_delta", map[string]any{"text": txt})
						}
					case "thinking":
						if td, ok := blk["thinking"].(string); ok && td != "" {
							r.appendOutputEvent("reasoning_delta", map[string]any{"text": td})
						}
					case "tool_use":
						r.emitToolCall(blk, "", "running")
					}
				}
				return
			}
		}
		if txt, ok := obj["text"].(string); ok && txt != "" {
			r.markAssistantTextSeen()
			r.appendOutputEvent("assistant_delta", map[string]any{"text": txt})
		}
		return

	case "user":
		if msg, ok := obj["message"].(map[string]any); ok {
			if blocks, ok := msg["content"].([]any); ok {
				for _, rawBlock := range blocks {
					blk, ok := rawBlock.(map[string]any)
					if ok && blk["type"] == "tool_result" {
						r.emitToolResult(blk, "", "completed")
					}
				}
				return
			}
		}
		return

	case "result", "turn.completed", "step_finish":
		r.emitUsageIfPresent(obj)
		if isErr, _ := obj["is_error"].(bool); typ == "result" && isErr {
			msg, _ := obj["result"].(string)
			r.appendOutputEvent("error", map[string]any{"message": msg, "raw": obj})
		}
		return

	case "thread.started", "turn.started":
		return

	case "turn.failed", "error":
		msg := extractErrorMessage(obj)
		r.appendOutputEvent("error", map[string]any{"message": msg, "raw": obj})
		return

	case "item.completed", "item.updated", "item.started":
		item, ok := obj["item"].(map[string]any)
		if !ok {
			return
		}
		itemType, _ := item["type"].(string)
		switch itemType {
		case "agent_message", "message":
			if typ == "item.completed" {
				if txt, ok := item["text"].(string); ok && txt != "" {
					r.appendOutputEvent("assistant_delta", map[string]any{"text": txt})
				}
			}
		case "command_execution", "mcp_tool_call", "function_call":
			if typ == "item.started" {
				r.emitToolCall(item, itemType, "running")
			} else if typ == "item.completed" {
				r.emitToolResult(item, itemType, "completed")
			}
		case "reasoning":
			if typ == "item.completed" {
				if txt, ok := item["text"].(string); ok && txt != "" {
					r.appendOutputEvent("reasoning_delta", map[string]any{"text": txt})
				}
			}
		case "approval_request":
			aid, rawID := jsonIDToString(item["id"])
			if !validApprovalID(aid) {
				return
			}
			r.emitApprovalRequestWithMeta(aid, approvalMetaEntry{rawID: rawID}, map[string]any{"approval_id": aid, "item": item})
		}
		return

	case "text", "message", "content_delta":
		if part, ok := obj["part"].(map[string]any); ok {
			if txt, ok := part["text"].(string); ok && txt != "" {
				r.appendOutputEvent("assistant_delta", map[string]any{"text": txt})
				return
			}
		}
		if txt, ok := obj["text"].(string); ok && txt != "" {
			r.appendOutputEvent("assistant_delta", map[string]any{"text": txt})
			return
		}
		if delta, ok := obj["delta"].(string); ok && delta != "" {
			r.appendOutputEvent("assistant_delta", map[string]any{"text": delta})
			return
		}
		return

	case "tool_use", "tool_call":
		r.emitToolCall(obj, "", "running")
		return

	case "tool_result":
		r.emitToolResult(obj, "", "completed")
		return

	case "permission", "approval_request":
		aid, rawID := jsonIDToString(obj["approval_id"])
		if aid == "" {
			aid, rawID = jsonIDToString(obj["id"])
		}
		if !validApprovalID(aid) {
			return
		}
		r.emitApprovalRequestWithMeta(aid, approvalMetaEntry{rawID: rawID}, map[string]any{"approval_id": aid, "raw": obj})
		return
	}

	if typ != "" {
		r.appendOutputEvent("assistant_delta", obj)
		return
	}
	r.appendOutputEvent("stdout", obj)
}

func extractErrorMessage(obj map[string]any) string {
	for _, key := range []string{"message", "error", "result"} {
		if s, ok := obj[key].(string); ok && s != "" {
			return s
		}
		if sub, ok := obj[key].(map[string]any); ok {
			if s, ok := sub["message"].(string); ok && s != "" {
				if code, hasCode := sub["code"]; hasCode && code != nil {
					return fmt.Sprintf("%v %s", code, s)
				}
				return s
			}
		}
	}
	return "agent error"
}

func extractACPConfigOptions(res map[string]any) ([]acpConfigOption, bool) {
	rawList, ok := res["configOptions"].([]any)
	if !ok {
		return nil, false
	}
	opts := make([]acpConfigOption, 0, len(rawList))
	for _, raw := range rawList {
		item, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		id, _ := item["id"].(string)
		cat, _ := item["category"].(string)
		cur, _ := item["currentValue"].(string)
		opts = append(opts, acpConfigOption{ID: id, Category: cat, CurrentValue: cur})
	}
	return opts, true
}

func extractACPCurrentModel(res map[string]any, opts []acpConfigOption) string {
	if opt, ok := findACPConfigOption(opts, "model", "model"); ok && opt.CurrentValue != "" {
		return opt.CurrentValue
	}
	if modelsObj, ok := res["models"].(map[string]any); ok {
		if cur, _ := modelsObj["currentModelId"].(string); cur != "" {
			return cur
		}
	}
	return ""
}

func (r *ManagedProcess) tryResolveSwitchResponse(obj map[string]any) bool {
	if ev, _ := obj["event"].(string); ev == "model_switch_ack" {
		if reqID, _ := obj["request_id"].(string); reqID != "" {
			okFlag, _ := obj["ok"].(bool)
			errMsg := extractErrorMessage(obj)
			if okFlag {
				errMsg = ""
			}
			return r.resolvePendingSwitch(reqID, switchAck{ok: okFlag, errMsg: errMsg})
		}
	}
	if typ, _ := obj["type"].(string); typ == "control_response" {
		if resp, ok := obj["response"].(map[string]any); ok {
			if reqID, _ := resp["request_id"].(string); reqID != "" {
				sub, _ := resp["subtype"].(string)
				if sub == "success" {
					return r.resolvePendingSwitch(reqID, switchAck{ok: true})
				}
				return r.resolvePendingSwitch(reqID, switchAck{ok: false, errMsg: extractErrorMessage(resp)})
			}
		}
	}
	// ACP / JSON-RPC 2.0 response: must have id, no method, and result or error.
	if _, hasMethod := obj["method"]; !hasMethod {
		if rawID, hasID := obj["id"]; hasID && rawID != nil {
			reqID := fmt.Sprint(rawID)
			if errObj, hasErr := obj["error"]; hasErr && errObj != nil {
				return r.resolvePendingSwitch(reqID, switchAck{ok: false, errMsg: extractErrorMessage(obj)})
			}
			if rawRes, hasRes := obj["result"]; hasRes {
				ack := switchAck{ok: true}
				if resMap, ok := rawRes.(map[string]any); ok {
					ack.configOptions, ack.hasConfigOpts = extractACPConfigOptions(resMap)
					ack.currentModel = extractACPCurrentModel(resMap, ack.configOptions)
					rawSID, _ := resMap["sessionId"].(string)
					if rawSID == "" {
						rawSID, _ = resMap["session_id"].(string)
					}
					if rawSID != "" {
						if validCLIArgValue(rawSID) {
							ack.sessionID = rawSID
						} else {
							ack.invalidSessionID = true
						}
					}
				}
				return r.resolvePendingSwitch(reqID, ack)
			}
		}
	}
	return false
}
