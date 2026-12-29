package runner

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

const (
	maxToolStringBytes = 4096
	maxToolInputBytes  = 8192
	maxToolOutputBytes = 8192
	maxToolMapKeys     = 24
	maxToolSliceItems  = 32
	maxToolDepth       = 4
)

var (
	toolPrivateKeyRe = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	toolSecretRe     = regexp.MustCompile(`(?i)(?:sk-[A-Za-z0-9_-]{10,}|sk_[A-Za-z0-9_-]{10,}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?|gh[pousr]_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{16,}|ya29\.[A-Za-z0-9._-]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,})`)
	toolEnvSecretRe  = regexp.MustCompile(`(?i)\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|COOKIE|AUTHORIZATION))\s*([:=])\s*(['"]?)([^\s'"\\]{6,})(['"]?)`)
	toolJSONSecretRe = regexp.MustCompile(`(?i)("[A-Za-z0-9_.-]*(?:api_?key|secret|token|password|passwd|private_?key|cookie|authorization)"\s*:\s*")([^"\\]{6,})(")`)
	agyExitCodeRe    = regexp.MustCompile(`^Command exited with code (-?\d+)\.`)
)

func isSensitiveToolKey(key string) bool {
	low := strings.ToLower(strings.TrimSpace(key))
	switch low {
	case "token", "secret", "password", "passwd", "api_key", "apikey", "authorization",
		"cookie", "private_key", "privatekey", "credential", "credentials",
		"access_token", "refresh_token", "client_secret", "x-api-key", "session_key":
		return true
	}
	for _, suffix := range []string{"_token", "_secret", "_password", "_api_key", "_private_key"} {
		if strings.HasSuffix(low, suffix) {
			return true
		}
	}
	return false
}

func isSensitiveFilePath(p string) bool {
	if p == "" {
		return false
	}
	clean := strings.ToLower(filepath.ToSlash(strings.TrimSpace(p)))
	base := filepath.Base(clean)
	if clean == "/etc/shadow" || clean == "/etc/gshadow" || clean == "/etc/secret" ||
		strings.Contains(clean, "/.ssh/id_") || strings.Contains(clean, "/.aws/credentials") ||
		strings.HasPrefix(clean, "/secret/") || strings.Contains(clean, "/secrets/") {
		return true
	}
	if base == ".env" || strings.HasPrefix(base, ".env.") || base == ".npmrc" || base == ".netrc" ||
		base == "secret" || base == "secrets" || base == "credentials" || base == "id_rsa" || base == "id_ed25519" {
		return true
	}
	for _, ext := range []string{".pem", ".key", ".p12", ".pfx"} {
		if strings.HasSuffix(base, ext) {
			return true
		}
	}
	return false
}

func redactToolString(s string) string {
	if s == "" {
		return ""
	}
	out := toolPrivateKeyRe.ReplaceAllString(s, "[redacted-private-key]")
	out = toolSecretRe.ReplaceAllString(out, "[redacted]")
	out = toolJSONSecretRe.ReplaceAllString(out, "$1[redacted]$3")
	out = toolEnvSecretRe.ReplaceAllString(out, "$1$2$3[redacted]$5")
	return out
}

func truncateToolString(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	if maxBytes <= 64 {
		return s[:maxBytes]
	}
	headLen := maxBytes * 3 / 4
	tailLen := maxBytes - headLen - 40
	if tailLen < 0 {
		tailLen = 0
	}
	for headLen > 0 && (s[headLen]&0xc0) == 0x80 {
		headLen--
	}
	tailStart := len(s) - tailLen
	for tailStart < len(s) && (s[tailStart]&0xc0) == 0x80 {
		tailStart++
	}
	omitted := tailStart - headLen
	if tailLen == 0 || omitted <= 0 {
		return s[:headLen] + "… [truncated]"
	}
	return fmt.Sprintf("%s\n… [truncated %d bytes]\n%s", s[:headLen], omitted, s[tailStart:])
}

func sanitizeToolValue(v any, depth int, sensitivePath bool) any {
	if v == nil || depth > maxToolDepth {
		return nil
	}
	switch x := v.(type) {
	case string:
		return truncateToolString(redactToolString(x), maxToolStringBytes)
	case bool, float64, int, int64:
		return x
	case []any:
		limit := len(x)
		if limit > maxToolSliceItems {
			limit = maxToolSliceItems
		}
		out := make([]any, 0, limit)
		for i := 0; i < limit; i++ {
			out = append(out, sanitizeToolValue(x[i], depth+1, sensitivePath))
		}
		return out
	case map[string]any:
		pathHint := firstNonEmptyStr(x, "file_path", "path", "Path", "TargetFile", "AbsolutePath", "FilePath")
		sens := sensitivePath || isSensitiveFilePath(pathHint)
		out := make(map[string]any, min(len(x), maxToolMapKeys))
		count := 0
		for k, val := range x {
			if count >= maxToolMapKeys {
				break
			}
			count++
			if isSensitiveToolKey(k) {
				out[k] = "[redacted]"
				continue
			}
			lowK := strings.ToLower(k)
			if sens && (lowK == "content" || lowK == "codecontent" || lowK == "replacement" || lowK == "new_string" || lowK == "old_string" || lowK == "file_text" || lowK == "text") {
				out[k] = "[redacted sensitive file content]"
				continue
			}
			out[k] = sanitizeToolValue(val, depth+1, sens)
		}
		return out
	default:
		return truncateToolString(redactToolString(fmt.Sprint(x)), maxToolStringBytes)
	}
}

func sanitizeToolInput(raw any) map[string]any {
	if raw == nil {
		return nil
	}
	var m map[string]any
	switch x := raw.(type) {
	case map[string]any:
		m = x
	case string:
		trimmed := strings.TrimSpace(x)
		if strings.HasPrefix(trimmed, "{") {
			var parsed map[string]any
			if err := json.Unmarshal([]byte(trimmed), &parsed); err == nil {
				m = parsed
			}
		}
		if m == nil && trimmed != "" {
			m = map[string]any{"raw": trimmed}
		}
	default:
		return nil
	}
	if len(m) == 0 {
		return nil
	}
	sanitized, _ := sanitizeToolValue(m, 0, false).(map[string]any)
	if len(sanitized) == 0 {
		return nil
	}
	if b, err := json.Marshal(sanitized); err == nil && len(b) <= maxToolInputBytes {
		return sanitized
	}
	// Shrink oversized inputs while keeping primary display fields intact.
	compact := map[string]any{}
	for _, k := range []string{
		"command", "CommandLine", "description", "toolSummary",
		"file_path", "path", "Path", "TargetFile", "AbsolutePath",
		"pattern", "Query", "query", "url", "Url", "workdir", "cwd",
	} {
		if val, ok := sanitized[k]; ok {
			if s, ok := val.(string); ok {
				compact[k] = truncateToolString(s, 1024)
			} else {
				compact[k] = val
			}
		}
	}
	if len(compact) == 0 {
		compact["summary"] = truncateToolString(redactToolString(extractToolSummaryLine("", sanitized)), 512)
	}
	compact["truncated"] = true
	return compact
}

func extractToolInputFromObj(obj, part, state map[string]any, fallbackName string) map[string]any {
	for _, src := range []map[string]any{state, obj, part} {
		if src == nil {
			continue
		}
		for _, key := range []string{"input", "rawInput", "parameters", "arguments", "args"} {
			if raw, ok := src[key]; ok && raw != nil {
				if m := sanitizeToolInput(raw); len(m) > 0 {
					return m
				}
			}
		}
	}
	// Codex commandExecution / fileChange put fields directly on item.
	if cmd := firstNonEmptyStr(obj, "command", "CommandLine"); cmd != "" {
		in := map[string]any{"command": cmd}
		if cwd := firstNonEmptyStr(obj, "cwd", "workdir"); cwd != "" {
			in["workdir"] = cwd
		}
		return sanitizeToolInput(in)
	}
	if changes, ok := obj["changes"]; ok && changes != nil {
		return sanitizeToolInput(map[string]any{"changes": changes})
	}
	if fp := firstNonEmptyStr(obj, "file_path", "path"); fp != "" {
		return sanitizeToolInput(map[string]any{"file_path": fp})
	}
	if q := firstNonEmptyStr(obj, "query", "pattern", "url"); q != "" {
		return sanitizeToolInput(map[string]any{"query": q})
	}
	_ = fallbackName
	return nil
}

func extractToolSummaryLine(name string, input map[string]any) string {
	if len(input) == 0 {
		return ""
	}
	for _, key := range []string{
		"description", "toolSummary", "command", "CommandLine",
		"file_path", "path", "Path", "TargetFile", "AbsolutePath", "SearchPath",
		"pattern", "query", "Query", "url", "Url",
	} {
		if s, ok := input[key].(string); ok {
			s = strings.TrimSpace(strings.SplitN(s, "\n", 2)[0])
			if s != "" {
				return truncateToolString(s, 200)
			}
		}
	}
	_ = name
	return ""
}

func flattenToolContent(raw any) string {
	if raw == nil {
		return ""
	}
	switch x := raw.(type) {
	case string:
		return x
	case []any:
		var parts []string
		for _, item := range x {
			switch it := item.(type) {
			case string:
				if it != "" {
					parts = append(parts, it)
				}
			case map[string]any:
				if txt, ok := it["text"].(string); ok && txt != "" {
					parts = append(parts, txt)
				} else if txt, ok := it["output"].(string); ok && txt != "" {
					parts = append(parts, txt)
				} else if inner, ok := it["content"].(map[string]any); ok {
					if txt, ok := inner["text"].(string); ok && txt != "" {
						parts = append(parts, txt)
					}
				}
			}
		}
		return strings.Join(parts, "\n")
	case map[string]any:
		if msg := firstNonEmptyStr(x, "message", "error", "text", "output", "aggregated_output"); msg != "" {
			return msg
		}
		if content, ok := x["content"]; ok {
			return flattenToolContent(content)
		}
		if b, err := json.Marshal(x); err == nil {
			return string(b)
		}
	}
	return fmt.Sprint(raw)
}

func extractToolOutputAndExit(obj, part, state map[string]any) (output string, exitCode *int, isErr bool) {
	if b, ok := obj["is_error"].(bool); ok && b {
		isErr = true
	} else if b, ok := obj["isError"].(bool); ok && b {
		isErr = true
	}
	for _, src := range []map[string]any{obj, state, part} {
		if src == nil {
			continue
		}
		if exitCode == nil {
			for _, k := range []string{"exit_code", "exitCode"} {
				if v, ok := src[k].(float64); ok {
					ec := int(v)
					exitCode = &ec
					if ec != 0 {
						isErr = true
					}
					break
				}
			}
			if exitCode == nil {
				if meta, ok := src["metadata"].(map[string]any); ok {
					if v, ok := meta["exit"].(float64); ok {
						ec := int(v)
						exitCode = &ec
						if ec != 0 {
							isErr = true
						}
					}
				}
			}
		}
		if output == "" {
			for _, k := range []string{"aggregated_output", "output", "rawOutput", "content", "result", "error"} {
				if raw, ok := src[k]; ok && raw != nil {
					txt := strings.TrimSpace(flattenToolContent(raw))
					if txt != "" {
						output = txt
						break
					}
				}
			}
		}
	}
	if exitCode == nil && output != "" {
		if m := agyExitCodeRe.FindStringSubmatch(output); len(m) == 2 {
			if n, err := strconv.Atoi(m[1]); err == nil {
				exitCode = &n
				if n != 0 {
					isErr = true
				}
			}
		}
	}
	if output != "" {
		output = truncateToolString(redactToolString(output), maxToolOutputBytes)
	}
	return output, exitCode, isErr
}

func (r *ManagedProcess) markAssistantTextSeen() {
	r.sawAssistantText.Store(true)
}

func (r *ManagedProcess) hasSeenAssistantText() bool {
	return r.sawAssistantText.Load()
}

func (r *ManagedProcess) markToolSensitive(id string) {
	if id == "" {
		return
	}
	r.mu.Lock()
	if r.sensitiveToolIDs == nil {
		r.sensitiveToolIDs = make(map[string]bool)
	}
	if len(r.sensitiveToolIDs) < 512 {
		r.sensitiveToolIDs[id] = true
	}
	r.mu.Unlock()
}

func (r *ManagedProcess) consumeToolSensitive(id string) bool {
	if id == "" {
		return false
	}
	r.mu.Lock()
	sens := r.sensitiveToolIDs[id]
	delete(r.sensitiveToolIDs, id)
	r.mu.Unlock()
	return sens
}

func toolInputHasSensitivePath(in map[string]any) bool {
	if len(in) == 0 {
		return false
	}
	return isSensitiveFilePath(firstNonEmptyStr(in, "file_path", "path", "Path", "TargetFile", "AbsolutePath", "FilePath"))
}

func (r *ManagedProcess) emitToolCall(obj map[string]any, fallbackName, defaultStatus string) {
	payload := extractToolSummary(obj, fallbackName, defaultStatus)
	id, _ := payload["id"].(string)
	in, _ := payload["input"].(map[string]any)
	sens := toolInputHasSensitivePath(in)
	if sens {
		r.markToolSensitive(id)
	}
	r.appendOutputEvent("tool_call", payload)
	// OpenCode emits a single `tool_use` envelope already in a terminal state with output/error;
	// emit a matching `tool_result` right after so native tool cards settle with output.
	part, _ := obj["part"].(map[string]any)
	if part != nil {
		if stMap, ok := part["state"].(map[string]any); ok {
			st := strings.ToLower(firstNonEmptyStr(stMap, "status"))
			if st == "completed" || st == "error" || st == "failed" {
				if stMap["output"] != nil || stMap["error"] != nil {
					r.emitToolResult(obj, fallbackName, st)
				}
			}
		}
	}
}

func (r *ManagedProcess) emitToolResult(obj map[string]any, fallbackName, defaultStatus string) {
	part, _ := obj["part"].(map[string]any)
	var state map[string]any
	if part != nil {
		state, _ = part["state"].(map[string]any)
	}
	id := firstNonEmptyStr(obj, "tool_use_id", "call_id", "callID", "toolCallId", "id")
	if id == "" && part != nil {
		id = firstNonEmptyStr(part, "callID", "call_id", "toolCallId", "id")
	}
	if id == "" && state != nil {
		id = firstNonEmptyStr(state, "callID", "call_id", "id")
	}
	sens := r.consumeToolSensitive(id)
	payload := extractToolResultSummary(obj, fallbackName, defaultStatus, sens)
	r.appendOutputEvent("tool_result", payload)
}
