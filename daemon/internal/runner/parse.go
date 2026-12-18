package runner

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/ringbuf"
)

func (r *ManagedProcess) ingestLine(stream, line string) {
	trimmed := strings.TrimSpace(line)
	if strings.HasPrefix(trimmed, "{") {
		var obj map[string]any
		if err := json.Unmarshal([]byte(trimmed), &obj); err == nil {
			r.ingestStructured(obj)
			return
		}
	}
	r.buf.Append(stream, map[string]any{"text": line})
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
	changed := r.nativeSessionID != sid
	if changed {
		r.nativeSessionID = sid
	}
	r.mu.Unlock()
	return sid, changed
}

// emitApprovalRequest records a newly discovered approval_id and appends approval_request once;
// duplicate announcements for already-pending or already-decided IDs never reset state or reopen UI cards.
func (r *ManagedProcess) emitApprovalRequest(aid string, payload map[string]any) {
	r.emitApprovalRequestWithMeta(aid, approvalMetaEntry{}, payload)
}

func (r *ManagedProcess) emitApprovalRequestWithMeta(aid string, meta approvalMetaEntry, payload map[string]any) {
	if aid == "" {
		r.buf.Append("approval_request", payload)
		return
	}
	r.mu.Lock()
	if prev := r.approvals[aid]; prev == "allow" || prev == "deny" || prev == "pending" || prev == "resolving" {
		r.mu.Unlock()
		return
	}
	r.approvals[aid] = "pending"
	if r.approvalMeta == nil {
		r.approvalMeta = make(map[string]approvalMetaEntry)
	}
	r.approvalMeta[aid] = meta
	r.pendingApprovalQueue = append(r.pendingApprovalQueue, aid)
	r.pendingApprovalID = r.pendingApprovalQueue[0]
	ev, subs := r.buf.AppendOnly("approval_request", payload)
	r.mu.Unlock()
	ringbuf.Notify(ev, subs)
}

func (r *ManagedProcess) ingestStructured(obj map[string]any) {
	sid, newlyCaptured := r.captureSessionID(obj)

	// 0. Correlate backend confirmations / rejections for pending ACP handshake or live SwitchModel requests.
	if r.tryResolveSwitchResponse(obj) {
		if newlyCaptured && sid != "" {
			r.buf.Append("native_session", map[string]any{"session_id": sid})
		}
		return
	}

	// 1. Explicit studio envelope protocol (used by shims, fixtures, and custom wrappers).
	if kind, ok := obj["event"].(string); ok && kind != "" {
		if kind == "approval_request" {
			aid, rawID := jsonIDToString(obj["approval_id"])
			if aid == "" {
				aid, rawID = jsonIDToString(obj["id"])
			}
			r.emitApprovalRequestWithMeta(aid, approvalMetaEntry{rawID: rawID}, obj)
			return
		}
		if kind == "tool_call" || kind == "tool_use" {
			r.buf.Append("tool_call", extractToolSummary(obj, "", "running"))
			return
		}
		if kind == "tool_result" {
			r.buf.Append("tool_result", extractToolSummary(obj, "", "completed"))
			return
		}
		r.buf.Append(kind, obj)
		return
	}

	if newlyCaptured && sid != "" {
		r.buf.Append("native_session", map[string]any{"session_id": sid})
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
				r.buf.Append("assistant_delta", map[string]any{"text": txt})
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
							r.buf.Append("assistant_delta", map[string]any{"text": txt})
						}
					case "tool_use":
						r.buf.Append("tool_call", extractToolSummary(blk, "", "running"))
					}
				}
				return
			}
		}
		if txt, ok := obj["text"].(string); ok && txt != "" {
			r.buf.Append("assistant_delta", map[string]any{"text": txt})
		}
		return

	case "user":
		if msg, ok := obj["message"].(map[string]any); ok {
			if blocks, ok := msg["content"].([]any); ok {
				for _, rawBlock := range blocks {
					blk, ok := rawBlock.(map[string]any)
					if ok && blk["type"] == "tool_result" {
						r.buf.Append("tool_result", extractToolSummary(blk, "", "completed"))
					}
				}
				return
			}
		}
		return

	case "result":
		if isErr, _ := obj["is_error"].(bool); isErr {
			msg, _ := obj["result"].(string)
			r.buf.Append("error", map[string]any{"message": msg, "raw": obj})
		}
		return

	case "thread.started", "turn.started", "turn.completed":
		return

	case "turn.failed", "error":
		msg := extractErrorMessage(obj)
		r.buf.Append("error", map[string]any{"message": msg, "raw": obj})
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
					r.buf.Append("assistant_delta", map[string]any{"text": txt})
				}
			}
		case "command_execution", "mcp_tool_call", "function_call":
			if typ == "item.started" {
				r.buf.Append("tool_call", extractToolSummary(item, itemType, "running"))
			} else if typ == "item.completed" {
				r.buf.Append("tool_result", extractToolSummary(item, itemType, "completed"))
			}
		case "approval_request":
			aid, rawID := jsonIDToString(item["id"])
			r.emitApprovalRequestWithMeta(aid, approvalMetaEntry{rawID: rawID}, map[string]any{"approval_id": aid, "item": item})
		}
		return

	case "text", "message", "content_delta":
		if part, ok := obj["part"].(map[string]any); ok {
			if txt, ok := part["text"].(string); ok && txt != "" {
				r.buf.Append("assistant_delta", map[string]any{"text": txt})
				return
			}
		}
		if txt, ok := obj["text"].(string); ok && txt != "" {
			r.buf.Append("assistant_delta", map[string]any{"text": txt})
			return
		}
		if delta, ok := obj["delta"].(string); ok && delta != "" {
			r.buf.Append("assistant_delta", map[string]any{"text": delta})
			return
		}
		return

	case "tool_use", "tool_call":
		r.buf.Append("tool_call", extractToolSummary(obj, "", "running"))
		return

	case "tool_result":
		r.buf.Append("tool_result", extractToolSummary(obj, "", "completed"))
		return

	case "permission", "approval_request":
		aid, rawID := jsonIDToString(obj["approval_id"])
		if aid == "" {
			aid, rawID = jsonIDToString(obj["id"])
		}
		r.emitApprovalRequestWithMeta(aid, approvalMetaEntry{rawID: rawID}, map[string]any{"approval_id": aid, "raw": obj})
		return
	}

	if typ != "" {
		r.buf.Append("assistant_delta", obj)
		return
	}
	r.buf.Append("stdout", obj)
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
					if sid, _ := resMap["sessionId"].(string); sid != "" {
						ack.sessionID = sid
					} else if sid, _ := resMap["session_id"].(string); sid != "" {
						ack.sessionID = sid
					}
				}
				return r.resolvePendingSwitch(reqID, ack)
			}
		}
	}
	return false
}

func formatSwitchModelPayload(backend proto.BackendName, reqID, sessionID, model, effort string) []byte {
	switch backend {
	case proto.BackendClaudeCode:
		b, _ := json.Marshal(map[string]any{
			"type":       "control_request",
			"request_id": reqID,
			"request": map[string]any{
				"subtype": "set_model",
				"model":   model,
			},
		})
		return b
	case proto.BackendAgy, proto.BackendOpencode:
		return formatACPSetConfigOptionPayload(reqID, sessionID, "model", model)
	default:
		b, _ := json.Marshal(map[string]any{
			"type":             "switch_model",
			"request_id":       reqID,
			"model":            model,
			"reasoning_effort": effort,
		})
		return b
	}
}

func formatLegacyACPSetModelPayload(reqID, sessionID, model string) []byte {
	b, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      reqID,
		"method":  "session/set_model",
		"params": map[string]any{
			"sessionId": sessionID,
			"modelId":   model,
		},
	})
	return b
}

func formatACPSetConfigOptionPayload(reqID, sessionID, configID, value string) []byte {
	b, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      reqID,
		"method":  "session/set_config_option",
		"params": map[string]any{
			"sessionId": sessionID,
			"configId":  configID,
			"value":     value,
		},
	})
	return b
}
