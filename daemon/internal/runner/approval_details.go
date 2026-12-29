package runner

import (
	"encoding/json"
	"maps"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/ringbuf"
)

const (
	maxApprovalFieldBytes = 256
	maxPendingApprovals   = 64
	maxApprovalHistory    = 512
)

func validApprovalID(aid string) bool {
	return aid != "" && len(aid) <= maxApprovalFieldBytes
}

func sanitizeApprovalMeta(meta approvalMetaEntry) (approvalMetaEntry, bool) {
	if len(meta.method) > maxApprovalFieldBytes {
		return approvalMetaEntry{}, false
	}
	if len(meta.rawID) > maxApprovalFieldBytes {
		meta.rawID = nil
	}
	if len(meta.allowOptionID) > maxApprovalFieldBytes {
		meta.allowOptionID = ""
	}
	if len(meta.denyOptionID) > maxApprovalFieldBytes {
		meta.denyOptionID = ""
	}
	return meta, true
}

func ensureBoundedApprovalPayload(aid, method string, payload map[string]any) map[string]any {
	if payload == nil {
		payload = map[string]any{}
	}
	out := boundedDetails(payload)
	out["approval_id"] = aid
	if method != "" {
		out["method"] = method
	}
	return out
}

func (r *ManagedProcess) markApprovalResolvedLocked(aid, decision string) {
	r.approvals[aid] = decision
	delete(r.approvalMeta, aid)
	r.approvalResolvedOrder = append(r.approvalResolvedOrder, aid)
	r.removePendingApprovalLocked(aid)
}

func (r *ManagedProcess) evictResolvedApprovalsLocked() {
	for len(r.approvals) >= maxApprovalHistory && len(r.approvalResolvedOrder) > 0 {
		oldest := r.approvalResolvedOrder[0]
		r.approvalResolvedOrder[0] = ""
		r.approvalResolvedOrder = r.approvalResolvedOrder[1:]
		if st := r.approvals[oldest]; st == "allow" || st == "deny" {
			delete(r.approvals, oldest)
			delete(r.approvalMeta, oldest)
		}
	}
	if len(r.approvalResolvedOrder) == 0 {
		r.approvalResolvedOrder = nil
	} else if cap(r.approvalResolvedOrder) > maxApprovalHistory*2 && len(r.approvalResolvedOrder) <= maxApprovalHistory {
		r.approvalResolvedOrder = append([]string(nil), r.approvalResolvedOrder...)
	}
	for id, st := range r.approvals {
		if len(r.approvals) < maxApprovalHistory {
			break
		}
		if st == "allow" || st == "deny" {
			delete(r.approvals, id)
			delete(r.approvalMeta, id)
		}
	}
}

// emitApprovalRequest records a newly discovered approval_id and appends approval_request once;
// duplicate announcements for already-pending or already-decided IDs never reset state or reopen UI cards.
func (r *ManagedProcess) emitApprovalRequest(aid string, payload map[string]any) {
	r.emitApprovalRequestWithMeta(aid, approvalMetaEntry{}, payload)
}

func (r *ManagedProcess) emitApprovalRequestWithMeta(aid string, meta approvalMetaEntry, payload map[string]any) {
	if !validApprovalID(aid) {
		return
	}
	sanitizedMeta, ok := sanitizeApprovalMeta(meta)
	if !ok {
		return
	}
	r.mu.Lock()
	if r.handshakePending || r.exitedEmitted || (r.status != "" && r.status.IsTerminal()) || len(r.pendingApprovalQueue) >= maxPendingApprovals {
		r.mu.Unlock()
		return
	}
	if prev := r.approvals[aid]; prev == "allow" || prev == "deny" || prev == "pending" || prev == "resolving" {
		r.mu.Unlock()
		return
	}
	r.mu.Unlock()

	bounded := ensureBoundedApprovalPayload(aid, sanitizedMeta.method, payload)

	r.mu.Lock()
	if r.handshakePending || r.exitedEmitted || (r.status != "" && r.status.IsTerminal()) || len(r.pendingApprovalQueue) >= maxPendingApprovals {
		r.mu.Unlock()
		return
	}
	if prev := r.approvals[aid]; prev == "allow" || prev == "deny" || prev == "pending" || prev == "resolving" {
		r.mu.Unlock()
		return
	}
	if r.approvals == nil {
		r.approvals = make(map[string]string)
	}
	if len(r.approvals) >= maxApprovalHistory {
		r.evictResolvedApprovalsLocked()
		if len(r.approvals) >= maxApprovalHistory {
			r.mu.Unlock()
			return
		}
	}
	r.approvals[aid] = "pending"
	if r.approvalMeta == nil {
		r.approvalMeta = make(map[string]approvalMetaEntry)
	}
	r.approvalMeta[aid] = sanitizedMeta
	r.pendingApprovalQueue = append(r.pendingApprovalQueue, aid)
	r.pendingApprovalID = r.pendingApprovalQueue[0]
	ev, subs := r.buf.AppendOnly("approval_request", bounded)
	r.approvalSeq = ev.Seq
	r.mu.Unlock()
	ringbuf.Notify(ev, subs)
}

type approvalItemKey struct {
	kind, session, turn, item string
}

func approvalKey(params map[string]any, kind, item string) approvalItemKey {
	return approvalItemKey{kind, firstNonEmptyStr(params, "sessionId", "threadId"), firstNonEmptyStr(params, "turnId"), item}
}

func boundedDetails(fields map[string]any) map[string]any {
	sanitized, _ := redactApprovalValue(fields, 0).(map[string]any)
	if sanitized == nil {
		sanitized = map[string]any{}
	}
	encoded, err := json.Marshal(sanitized)
	if err != nil {
		return map[string]any{"details_truncated": true}
	}
	if len(encoded) <= 60*1024 {
		return sanitized
	}
	return map[string]any{"details_truncated": true, "preview": redactToolString(strings.ToValidUTF8(string(encoded[:8192]), ""))}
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

// redactApprovalValue recursively redacts secret keys and secret patterns in approval payloads
// without shrinking normal reviewable diffs below the 60 KiB boundedDetails threshold (DAEMON-SEC-12).
func redactApprovalValue(v any, depth int) any {
	if v == nil || depth > 8 {
		return v
	}
	switch x := v.(type) {
	case string:
		return redactToolString(x)
	case []any:
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = redactApprovalValue(item, depth+1)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, val := range x {
			if isSensitiveToolKey(k) {
				out[k] = "[redacted]"
				continue
			}
			out[k] = redactApprovalValue(val, depth+1)
		}
		return out
	default:
		return v
	}
}
