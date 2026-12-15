package runner

import (
	"encoding/json"
	"maps"
	"strings"
)

type approvalItemKey struct {
	kind, session, turn, item string
}

func approvalKey(params map[string]any, kind, item string) approvalItemKey {
	return approvalItemKey{kind, firstNonEmptyStr(params, "sessionId", "threadId"), firstNonEmptyStr(params, "turnId"), item}
}

func boundedDetails(fields map[string]any) map[string]any {
	encoded, err := json.Marshal(fields)
	if err != nil {
		return map[string]any{"details_truncated": true}
	}
	if len(encoded) <= 60*1024 {
		return fields
	}
	return map[string]any{"details_truncated": true, "preview": strings.ToValidUTF8(string(encoded[:8192]), "")}
}

func reviewFields(item map[string]any) map[string]any {
	fields := make(map[string]any)
	for _, name := range []string{"command", "cwd", "reason", "grantRoot", "path", "changes", "diff", "rawInput", "locations", "commandActions", "networkApprovalContext", "additionalPermissions"} {
		if value := item[name]; value != nil {
			fields[name] = value
		}
	}
	if content, ok := item["content"].([]any); ok {
		var diffs []any
		for _, entry := range content {
			if diff, ok := entry.(map[string]any); ok && diff["type"] == "diff" {
				diffs = append(diffs, map[string]any{"path": diff["path"], "oldText": diff["oldText"], "newText": diff["newText"]})
			}
		}
		if len(diffs) > 0 {
			fields["changes"] = diffs
		}
	}
	return fields
}

func (run *ManagedProcess) trackApprovalItem(key approvalItemKey, item map[string]any, start, done bool) {
	if key.item == "" || len(key.item)+len(key.session)+len(key.turn) > 1024 {
		return
	}
	run.mu.Lock()
	defer run.mu.Unlock()
	if done || start {
		delete(run.approvalItems, key)
	}
	if done || (len(run.approvalItems) >= 32 && run.approvalItems[key] == nil) {
		return
	}
	fields := reviewFields(item)
	if len(fields) == 0 {
		return
	}
	if run.approvalItems == nil {
		run.approvalItems = make(map[approvalItemKey]map[string]any)
	}
	if previous := run.approvalItems[key]; previous != nil {
		maps.Copy(previous, fields)
		fields = previous
	}
	run.approvalItems[key] = boundedDetails(fields)
}

func (run *ManagedProcess) approvalDetails(method string, params map[string]any) map[string]any {
	var key approvalItemKey
	tool, _ := params["toolCall"].(map[string]any)
	if subject, ok := params["subject"].(map[string]any); ok && tool == nil {
		tool, _ = subject["toolCall"].(map[string]any)
	}
	switch method {
	case "session/request_permission":
		key = approvalKey(params, "acp", firstNonEmptyStr(tool, "toolCallId", "id"))
	case "item/fileChange/requestApproval":
		key = approvalKey(params, "fileChange", firstNonEmptyStr(params, "itemId"))
	case "item/commandExecution/requestApproval":
		key = approvalKey(params, "commandExecution", firstNonEmptyStr(params, "itemId"))
	}
	fields := make(map[string]any)
	run.mu.Lock()
	maps.Copy(fields, run.approvalItems[key])
	run.mu.Unlock()
	maps.Copy(fields, reviewFields(tool))
	maps.Copy(fields, reviewFields(params))
	if title := firstNonEmptyStr(tool, "title", "kind", "toolName"); title != "" {
		fields["tool"] = title
	}
	if key.kind == "acp" && key.item != "" {
		fields["tool_call_id"] = key.item
	}
	if summary := firstNonEmptyStr(params, "command", "parsedCmd", "reason"); summary != "" {
		fields["summary"] = summary
	}
	if argv, ok := fields["command"].([]any); ok {
		parts := make([]string, 0, len(argv))
		for _, value := range argv {
			if part, ok := value.(string); ok {
				parts = append(parts, part)
			}
		}
		fields["command"] = strings.Join(parts, " ")
		fields["rawInput"] = argv
	}
	return boundedDetails(fields)
}
