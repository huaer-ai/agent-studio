package runner

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/ringbuf"
)

func TestClaudeApprovalDetailsBudget167(t *testing.T) {
	for _, size := range []int{100, 35 * 1024, 80 * 1024} {
		run := &ManagedProcess{buf: ringbuf.New("claude", 2), approvals: make(map[string]string)}
		run.ingestLine("stdout", `{"type":"control_request","request_id":"edit","request":{"tool_name":"MultiEdit","input":{"edits":[{"new_string":"`+strings.Repeat("a", size)+`"}]}}}`)
		events, _, _ := run.buf.Replay(0)
		if len(events) != 1 || events[0].Kind != "approval_request" {
			t.Fatalf("size %d: expected one approval", size)
		}
		data := events[0].Data
		encoded, err := json.Marshal(data)
		if err != nil || len(encoded) > 64*1024 || data["approval_id"] != "edit" {
			t.Fatalf("size %d: invalid approval envelope", size)
		}
		if (data["raw"] != nil) != (size == 100) || (data["request"] != nil) != (size <= 60*1024) ||
			(data["details_truncated"] == true) != (size > 60*1024) {
			t.Fatalf("size %d: should omit duplicate raw before truncating the reviewable request", size)
		}
	}
}

func TestApprovalDetails167(t *testing.T) {
	run := &ManagedProcess{buf: ringbuf.New("test", 32), approvals: make(map[string]string)}
	for _, line := range []string{
		`{"method":"session/update","params":{"sessionId":"a","update":{"sessionUpdate":"tool_call","toolCallId":"tc","rawInput":{"path":"one.txt"},"rawOutput":"private-output"}}}`,
		`{"id":7,"method":"session/request_permission","params":{"sessionId":"a","toolCall":{"title":"edit","toolCallId":"tc","locations":[{"path":"one.txt"}],"content":[{"type":"diff","path":"one.txt","oldText":"before","newText":"after"},{"type":"content","content":{"text":"private-output"}}]},"options":[]}}`,
		`{"method":"item/started","params":{"threadId":"one","turnId":"t","item":{"type":"fileChange","id":"f","changes":[{"path":"old.txt","diff":"old patch"}]}}}`,
		`{"method":"item/fileChange/patchUpdated","params":{"threadId":"one","turnId":"t","itemId":"f","changes":[{"path":"a.txt","kind":{"type":"update"},"diff":"+hello"}]}}`,
		`{"id":8,"method":"item/fileChange/requestApproval","params":{"threadId":"one","turnId":"t","itemId":"f","grantRoot":"/project"}}`,
		`{"id":9,"method":"item/fileChange/requestApproval","params":{"threadId":"other","turnId":"t","itemId":"f"}}`,
		`{"id":10,"method":"item/commandExecution/requestApproval","params":{"command":"npm test","cwd":"/project","reason":"test changes","env":{"value":"private-output"}}}`,
		`{"method":"item/completed","params":{"threadId":"one","turnId":"t","item":{"type":"fileChange","id":"f"}}}`,
		`{"id":11,"method":"item/fileChange/requestApproval","params":{"threadId":"one","turnId":"t","itemId":"f"}}`,
		`{"id":12,"method":"session/request_permission","params":{"toolCall":{"title":"edit","rawInput":{"path":"` + strings.Repeat("长", 50000) + `"}}}}`,
	} {
		run.ingestLine("stdout", line)
	}
	events, _, _ := run.buf.Replay(0)
	requests := map[string]string{}
	for _, event := range events {
		encoded, err := json.Marshal(event.Data)
		if err != nil || strings.Contains(string(encoded), "private-output") {
			t.Fatalf("unexpected approval or tool output: %v", err)
		}
		if event.Kind == "approval_request" {
			requests[event.Data["approval_id"].(string)] = string(encoded)
		} else if strings.Contains(string(encoded), "one.txt") || strings.Contains(string(encoded), "patch") {
			t.Fatal("ordinary tool events must remain metadata-only")
		}
	}
	for id, expected := range map[string][]string{
		"7": {"rawInput", "one.txt", "locations", "before", "after"},
		"8": {"/project", "a.txt", "+hello"}, "10": {"npm test", "/project", "test changes"}, "12": {`"details_truncated":true`},
	} {
		for _, value := range expected {
			if !strings.Contains(requests[id], value) {
				t.Errorf("request %s missing %s", id, value)
			}
		}
	}
	if len(requests) != 6 || len(requests["12"]) > 64*1024 || strings.Contains(requests["8"], "old patch") ||
		strings.Contains(requests["9"], "hello") || strings.Contains(requests["11"], "hello") {
		t.Fatal("approval details exceeded the size limit or crossed item boundaries")
	}
}
