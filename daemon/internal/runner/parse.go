package runner

import (
	"encoding/json"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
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
		return "", false
	}
	r.mu.Lock()
	changed := r.nativeSessionID != sid
	if r.nativeSessionID == "" {
		r.nativeSessionID = sid
	}
	r.mu.Unlock()
	return sid, changed
}

func (r *ManagedProcess) recordPendingApproval(aid string) {
	if aid == "" {
		return
	}
	r.mu.Lock()
	r.approvals[aid] = "pending"
	r.pendingApprovalID = aid
	r.mu.Unlock()
}

func (r *ManagedProcess) ingestStructured(obj map[string]any) {
	sid, newlyCaptured := r.captureSessionID(obj)

	// 1. Explicit studio envelope protocol (used by shims, fixtures, and custom wrappers).
	if kind, ok := obj["event"].(string); ok && kind != "" {
		if kind == "approval_request" {
			if aid, ok := obj["approval_id"].(string); ok {
				r.recordPendingApproval(aid)
			}
		}
		r.buf.Append(kind, obj)
		return
	}

	if newlyCaptured && sid != "" {
		r.buf.Append("native_session", map[string]any{"session_id": sid})
	}

	typ, _ := obj["type"].(string)
	switch typ {
	case "system":
		// Init metadata (session_id already emitted as native_session above).
		return

	case "control_request":
		aid, _ := obj["request_id"].(string)
		if aid == "" {
			aid, _ = obj["approval_id"].(string)
		}
		r.recordPendingApproval(aid)
		r.buf.Append("approval_request", map[string]any{
			"approval_id": aid,
			"request":     obj["request"],
			"raw":         obj,
		})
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
						r.buf.Append("tool_call", map[string]any{
							"id":    blk["id"],
							"name":  blk["name"],
							"input": blk["input"],
						})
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
						r.buf.Append("tool_result", blk)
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
				r.buf.Append("tool_call", map[string]any{
					"id":    item["id"],
					"name":  itemType,
					"input": item,
				})
			} else if typ == "item.completed" {
				r.buf.Append("tool_result", item)
			}
		case "approval_request":
			aid, _ := item["id"].(string)
			r.recordPendingApproval(aid)
			r.buf.Append("approval_request", map[string]any{"approval_id": aid, "item": item})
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
		r.buf.Append("tool_call", obj)
		return

	case "tool_result":
		r.buf.Append("tool_result", obj)
		return

	case "permission", "approval_request":
		aid, _ := obj["approval_id"].(string)
		if aid == "" {
			aid, _ = obj["id"].(string)
		}
		r.recordPendingApproval(aid)
		r.buf.Append("approval_request", map[string]any{"approval_id": aid, "raw": obj})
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
				return s
			}
		}
	}
	return "agent error"
}

func formatApprovalPayload(backend proto.BackendName, p proto.AgentApproveParams) []byte {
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
			"id":      p.ApprovalID,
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

func formatSwitchModelPayload(backend proto.BackendName, model, effort string) []byte {
	switch backend {
	case proto.BackendClaudeCode:
		b, _ := json.Marshal(map[string]any{
			"type": "control_request",
			"request": map[string]any{
				"subtype": "set_model",
				"model":   model,
			},
		})
		return b
	case proto.BackendCodex, proto.BackendAgy, proto.BackendOpencode:
		b, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"method":  "session/set_model",
			"params": map[string]any{
				"model":            model,
				"reasoning_effort": effort,
			},
		})
		return b
	default:
		b, _ := json.Marshal(map[string]any{
			"type":             "switch_model",
			"model":            model,
			"reasoning_effort": effort,
		})
		return b
	}
}
