package runner

import (
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

type approvalMetaEntry struct {
	rawID         json.RawMessage
	method        string
	allowOptionID string
	denyOptionID  string
}

func jsonIDToString(raw any) (string, json.RawMessage) {
	switch v := raw.(type) {
	case string:
		if v == "" {
			return "", nil
		}
		if len(v) > maxApprovalFieldBytes {
			return v, nil
		}
		b, _ := json.Marshal(v)
		return v, b
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return "", nil
		}
		if math.Trunc(v) == v && math.Abs(v) < 1e15 {
			iv := int64(v)
			s := strconv.FormatInt(iv, 10)
			return s, json.RawMessage(s)
		}
		s := strconv.FormatFloat(v, 'f', -1, 64)
		return s, json.RawMessage(s)
	case int:
		s := strconv.Itoa(v)
		return s, json.RawMessage(s)
	case int64:
		s := strconv.FormatInt(v, 10)
		return s, json.RawMessage(s)
	case json.Number:
		s := v.String()
		if s == "" {
			return "", nil
		}
		return s, json.RawMessage(s)
	default:
		return "", nil
	}
}

func firstNonEmptyStr(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if s, ok := m[k].(string); ok && s != "" {
			return s
		}
	}
	return ""
}

// extractToolSummary produces a secret-redacted, size-bounded tool_call payload
// containing metadata {id, name, status} plus sanitized display arguments {input, summary}.
func extractToolSummary(obj map[string]any, fallbackName, defaultStatus string) map[string]any {
	return buildToolEventPayload(obj, fallbackName, defaultStatus, false, false)
}

// extractToolResultSummary produces a secret-redacted, size-bounded tool_result payload
// containing metadata {id, name, status} plus sanitized {output, exit_code, is_error}.
func extractToolResultSummary(obj map[string]any, fallbackName, defaultStatus string, redactSensitiveOutput bool) map[string]any {
	return buildToolEventPayload(obj, fallbackName, defaultStatus, true, redactSensitiveOutput)
}

func buildToolEventPayload(obj map[string]any, fallbackName, defaultStatus string, isResult, redactSensitiveOutput bool) map[string]any {
	part, _ := obj["part"].(map[string]any)
	var state map[string]any
	if part != nil {
		state, _ = part["state"].(map[string]any)
	}
	if state == nil {
		state, _ = obj["state"].(map[string]any)
	}

	id := firstNonEmptyStr(obj, "tool_use_id", "call_id", "callID", "toolCallId", "id")
	if id == "" && part != nil {
		id = firstNonEmptyStr(part, "callID", "call_id", "toolCallId", "id")
	}
	if id == "" && state != nil {
		id = firstNonEmptyStr(state, "callID", "call_id", "id")
	}
	if id == "" {
		if rawID, ok := obj["id"]; ok {
			id, _ = jsonIDToString(rawID)
		}
	}

	name := firstNonEmptyStr(obj, "name", "tool", "toolName", "title")
	if name == "" && part != nil {
		name = firstNonEmptyStr(part, "tool", "name", "title")
	}
	if name == "" {
		name = fallbackName
	}

	status := firstNonEmptyStr(obj, "status")
	if status == "" && state != nil {
		status = firstNonEmptyStr(state, "status")
	}
	if status == "" {
		if isErr, ok := obj["is_error"].(bool); ok && isErr {
			status = "error"
		} else if isErr, ok := obj["isError"].(bool); ok && isErr {
			status = "error"
		} else if code, ok := obj["exit_code"].(float64); ok && code != 0 {
			status = "error"
		} else if code, ok := obj["exitCode"].(float64); ok && code != 0 {
			status = "error"
		} else {
			status = defaultStatus
		}
	}

	out := make(map[string]any, 6)
	if id != "" {
		out["id"] = id
	}
	if name != "" {
		out["name"] = name
	}
	if status != "" {
		out["status"] = status
	}
	if !isResult {
		if input := extractToolInputFromObj(obj, part, state, fallbackName); len(input) > 0 {
			out["input"] = input
			if summary := extractToolSummaryLine(name, input); summary != "" {
				out["summary"] = summary
			}
		}
		return out
	}
	txt, exitCode, isErr := extractToolOutputAndExit(obj, part, state)
	if exitCode != nil {
		out["exit_code"] = *exitCode
	}
	if isErr {
		out["is_error"] = true
		if status == "" || status == "completed" || status == "ok" {
			out["status"] = "error"
		}
	}
	if redactSensitiveOutput {
		if txt != "" {
			out["output"] = "[redacted sensitive file content]"
		}
	} else if txt != "" {
		out["output"] = txt
	}
	return out
}

func extractACPPermissionOptions(params map[string]any) (allowID, denyID string) {
	rawOpts, ok := params["options"].([]any)
	if !ok {
		return "", ""
	}
	for _, raw := range rawOpts {
		opt, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		oid := firstNonEmptyStr(opt, "optionId", "id")
		kind := strings.ToLower(firstNonEmptyStr(opt, "kind"))
		if oid == "" || len(oid) > maxApprovalFieldBytes {
			continue
		}
		switch kind {
		case "allow_once":
			allowID = oid
		case "allow_always":
			if allowID == "" {
				allowID = oid
			}
		case "reject_once":
			denyID = oid
		case "reject_always":
			if denyID == "" {
				denyID = oid
			}
		default:
			low := strings.ToLower(oid)
			if allowID == "" && strings.Contains(low, "allow") {
				allowID = oid
			}
			if denyID == "" && (strings.Contains(low, "reject") || strings.Contains(low, "deny")) {
				denyID = oid
			}
		}
	}
	return allowID, denyID
}

// ingestJSONRPCMethod parses JSON-RPC 2.0 notifications & server requests from ACP (opencode/agy)
// and Codex App-Server (method + params, integer or string id) (#57.4).
func (r *ManagedProcess) ingestJSONRPCMethod(obj map[string]any) bool {
	method, ok := obj["method"].(string)
	if !ok || method == "" {
		return false
	}
	params, _ := obj["params"].(map[string]any)
	if params == nil {
		params = map[string]any{}
	}
	if sid, changed := r.captureSessionID(params); changed && sid != "" {
		r.appendOutputEvent("native_session", map[string]any{"session_id": sid})
	}

	switch {
	case method == "session/request_permission" ||
		strings.HasSuffix(method, "/requestApproval") ||
		strings.HasSuffix(method, "/request_permission"):
		if len(method) > maxApprovalFieldBytes {
			return true
		}
		aid, rawID := jsonIDToString(obj["id"])
		if aid == "" {
			aid = firstNonEmptyStr(params, "approvalId", "approval_id", "requestId", "itemId", "id")
			if validApprovalID(aid) {
				rawID, _ = json.Marshal(aid)
			}
		}
		if !validApprovalID(aid) {
			return true
		}
		allowOpt, denyOpt := extractACPPermissionOptions(params)
		payload := r.approvalDetails(method, params)
		payload["approval_id"] = aid
		payload["method"] = method
		r.emitApprovalRequestWithMeta(aid, approvalMetaEntry{
			rawID:         rawID,
			method:        method,
			allowOptionID: allowOpt,
			denyOptionID:  denyOpt,
		}, payload)
		return true

	case method == "session/update":
		upd, ok := params["update"].(map[string]any)
		if !ok {
			upd = params
		}
		kind := firstNonEmptyStr(upd, "sessionUpdate", "type")
		switch kind {
		case "agent_message_chunk":
			if content, ok := upd["content"].(map[string]any); ok {
				if txt, ok := content["text"].(string); ok && txt != "" {
					r.markAssistantTextSeen()
					r.appendOutputEvent("assistant_delta", map[string]any{"text": txt})
					return true
				}
			}
			if txt, ok := upd["text"].(string); ok && txt != "" {
				r.markAssistantTextSeen()
				r.appendOutputEvent("assistant_delta", map[string]any{"text": txt})
			}
			return true
		case "agent_thought_chunk":
			if content, ok := upd["content"].(map[string]any); ok {
				if txt, ok := content["text"].(string); ok && txt != "" {
					r.appendOutputEvent("reasoning_delta", map[string]any{"text": txt})
					return true
				}
			}
			if txt, ok := upd["text"].(string); ok && txt != "" {
				r.appendOutputEvent("reasoning_delta", map[string]any{"text": txt})
			}
			return true
		case "tool_call":
			r.trackApprovalItem(approvalKey(params, "acp", firstNonEmptyStr(upd, "toolCallId", "id")), upd, true, false)
			r.emitToolCall(upd, firstNonEmptyStr(upd, "kind", "tool"), "running")
			return true
		case "tool_call_update":
			st := strings.ToLower(firstNonEmptyStr(upd, "status"))
			done := st == "completed" || st == "failed" || st == "error" || st == "cancelled"
			r.trackApprovalItem(approvalKey(params, "acp", firstNonEmptyStr(upd, "toolCallId", "id")), upd, false, done)
			if done {
				if st == "failed" {
					st = "error"
				}
				r.emitToolResult(upd, firstNonEmptyStr(upd, "kind", "tool"), st)
			} else {
				r.emitToolCall(upd, firstNonEmptyStr(upd, "kind", "tool"), "running")
			}
			return true
		}
		return true

	case method == "item/agentMessage/delta" || method == "agentMessage/delta":
		if txt := firstNonEmptyStr(params, "delta", "text"); txt != "" {
			r.appendOutputEvent("assistant_delta", map[string]any{"text": txt})
		}
		return true

	case method == "item/fileChange/patchUpdated":
		r.trackApprovalItem(approvalKey(params, "fileChange", firstNonEmptyStr(params, "itemId")), params, false, false)
		return true

	case method == "item/started" || method == "item/completed" || method == "item/updated":
		item, ok := params["item"].(map[string]any)
		if !ok {
			return true
		}
		itemType := firstNonEmptyStr(item, "type")
		if itemType == "fileChange" || itemType == "commandExecution" {
			r.trackApprovalItem(approvalKey(params, itemType, firstNonEmptyStr(item, "id")), item, method == "item/started", method == "item/completed")
		}
		switch itemType {
		case "agentMessage", "agent_message", "message":
			if method == "item/completed" {
				if txt := firstNonEmptyStr(item, "text"); txt != "" {
					r.appendOutputEvent("assistant_delta", map[string]any{"text": txt})
				}
			}
		case "commandExecution", "command_execution", "fileChange", "file_change", "mcpToolCall", "mcp_tool_call", "function_call":
			if method == "item/started" {
				r.emitToolCall(item, itemType, "running")
			} else if method == "item/completed" {
				r.emitToolResult(item, itemType, "completed")
			}
		}
		return true

	case method == "thread/started" || method == "turn/started" || method == "turn/completed":
		return true

	case method == "turn/failed" || method == "error":
		r.appendOutputEvent("error", map[string]any{"message": extractErrorMessage(params)})
		return true
	}
	return false
}

func formatApprovalPayloadWithMeta(backend proto.BackendName, protocol runProtocol, p proto.AgentApproveParams, meta approvalMetaEntry) []byte {
	idVal := any(p.ApprovalID)
	if len(meta.rawID) > 0 {
		idVal = meta.rawID
	}
	if meta.method == "session/request_permission" || protocol == protocolACP {
		var outcome map[string]any
		if p.Decision == "allow" {
			optID := meta.allowOptionID
			if optID == "" {
				optID = "allow_once"
			}
			outcome = map[string]any{"outcome": "selected", "optionId": optID}
		} else if meta.denyOptionID != "" {
			outcome = map[string]any{"outcome": "selected", "optionId": meta.denyOptionID}
		} else {
			outcome = map[string]any{"outcome": "cancelled"}
		}
		b, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      idVal,
			"result":  map[string]any{"outcome": outcome},
		})
		return b
	}
	if strings.HasPrefix(meta.method, "item/") && strings.HasSuffix(meta.method, "requestApproval") {
		decision := "decline"
		if p.Decision == "allow" {
			decision = "accept"
		}
		res := map[string]any{"decision": decision}
		if p.Reason != "" {
			res["reason"] = p.Reason
		}
		b, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      idVal,
			"result":  res,
		})
		return b
	}
	switch backend {
	case proto.BackendClaudeCode:
		b, _ := json.Marshal(map[string]any{
			"type": "control_response",
			"response": map[string]any{
				"subtype":    "success",
				"request_id": p.ApprovalID,
				"response": map[string]any{
					"behavior": p.Decision,
					"message":  p.Reason,
				},
			},
		})
		return b
	case proto.BackendCodex, proto.BackendAgy, proto.BackendOpencode:
		b, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      idVal,
			"result": map[string]any{
				"decision": p.Decision,
				"reason":   p.Reason,
			},
		})
		return b
	default:
		b, _ := json.Marshal(map[string]any{
			"type":        "approval_response",
			"approval_id": p.ApprovalID,
			"decision":    p.Decision,
			"reason":      p.Reason,
		})
		return b
	}
}

func formatApprovalPayload(backend proto.BackendName, p proto.AgentApproveParams) []byte {
	return formatApprovalPayloadWithMeta(backend, protocolCustom, p, approvalMetaEntry{})
}

func formatErrorSummary(obj map[string]any) map[string]any {
	msg := extractErrorMessage(obj)
	if msg == "" {
		msg = fmt.Sprint(obj["message"])
	}
	return map[string]any{"message": msg}
}

func (r *ManagedProcess) removePendingApprovalLocked(aid string) {
	if len(r.pendingApprovalQueue) > 0 {
		next := r.pendingApprovalQueue[:0]
		for _, id := range r.pendingApprovalQueue {
			if id != aid {
				next = append(next, id)
			}
		}
		r.pendingApprovalQueue = next
	}
	if len(r.pendingApprovalQueue) > 0 {
		r.pendingApprovalID = r.pendingApprovalQueue[0]
	} else {
		r.pendingApprovalID = ""
	}
}
