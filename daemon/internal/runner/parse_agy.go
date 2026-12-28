package runner

import "strings"

// ingestAgyEvent normalizes agy >= 1.5 `--output-format stream-json` envelopes (`init`, `step_update`, `result`)
// into standard daemon event kinds (`assistant_delta`, `reasoning_delta`, `tool_call`, `tool_result`, `usage`, `error`)
// so chat, Runs Inspector Timeline, token metering, and Super Agent all see uniform events.
func (r *ManagedProcess) ingestAgyEvent(kind string, obj map[string]any) bool {
	switch kind {
	case "init":
		if _, ok := obj["init"].(map[string]any); ok {
			return true
		}
		return false
	case "step_update":
		step, ok := obj["step_update"].(map[string]any)
		if !ok {
			return false
		}
		stepType := firstNonEmptyStr(step, "step_type")
		state := strings.ToUpper(firstNonEmptyStr(step, "state"))
		switch stepType {
		case "user_input":
			return true
		case "agent_response":
			if td, ok := step["thinking_delta"].(string); ok && td != "" {
				r.appendOutputEvent("reasoning_delta", map[string]any{"text": td})
			}
			if txt, ok := step["text_delta"].(string); ok && txt != "" {
				r.markAssistantTextSeen()
				r.appendOutputEvent("assistant_delta", map[string]any{"text": txt})
			}
			if state == "DONE" {
				if _, hasUsage := step["usage"].(map[string]any); hasUsage {
					r.emitUsageIfPresent(step)
				}
			}
			return true
		case "tool":
			convID := firstNonEmptyStr(step, "conversation_id")
			if convID == "" {
				convID = "agy"
			}
			idxStr, _ := jsonIDToString(step["step_index"])
			if idxStr == "" {
				idxStr = "0"
			}
			callID := convID + ":" + idxStr
			info, _ := step["tool_info"].(map[string]any)
			name := firstNonEmptyStr(step, "tool_name")
			if name == "" && info != nil {
				name = firstNonEmptyStr(info, "name")
			}
			if name == "" {
				name = "agy_tool"
			}
			if state == "ACTIVE" || state == "" {
				out := map[string]any{"id": callID, "name": name, "status": "running"}
				if info != nil {
					if in := sanitizeToolInput(info["parameters"]); len(in) > 0 {
						if toolInputHasSensitivePath(in) {
							r.markToolSensitive(callID)
						}
						out["input"] = in
						if s := extractToolSummaryLine(name, in); s != "" {
							out["summary"] = s
						}
					}
				}
				r.appendOutputEvent("tool_call", out)
				return true
			}
			resStatus := "completed"
			isErr := state == "ERROR" || state == "FAILED" || state == "CANCELLED"
			if isErr {
				resStatus = "error"
			}
			sens := r.consumeToolSensitive(callID)
			out := map[string]any{"id": callID, "name": name, "status": resStatus}
			if info != nil {
				txt, exitCode, detectedErr := extractToolOutputAndExit(info, nil, nil)
				if detectedErr {
					isErr = true
					out["status"] = "error"
				}
				if exitCode != nil {
					out["exit_code"] = *exitCode
				}
				if sens && txt != "" {
					out["output"] = "[redacted sensitive file content]"
				} else if txt != "" {
					out["output"] = txt
				}
			}
			if isErr {
				out["is_error"] = true
			}
			r.appendOutputEvent("tool_result", out)
			return true
		}
		return true
	case "result":
		res, ok := obj["result"].(map[string]any)
		if !ok {
			return false
		}
		r.emitUsageIfPresent(map[string]any{
			"type":             "result",
			"usage":            res["usage"],
			"duration_seconds": res["duration_seconds"],
			"num_turns":        res["num_turns"],
		})
		st := strings.ToUpper(firstNonEmptyStr(res, "status"))
		if st != "" && st != "SUCCESS" {
			msg := firstNonEmptyStr(res, "error", "message", "response")
			if msg == "" {
				msg = "agy run ended with status " + st
			}
			r.appendOutputEvent("error", map[string]any{"message": redactToolString(msg)})
			return true
		}
		if resp := firstNonEmptyStr(res, "response"); resp != "" && !r.hasSeenAssistantText() {
			r.markAssistantTextSeen()
			r.appendOutputEvent("assistant_delta", map[string]any{"text": resp})
		}
		return true
	}
	return false
}
