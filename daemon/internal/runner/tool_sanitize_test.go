package runner

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestAgyStreamNormalizationAndToolDetails(t *testing.T) {
	sup := NewSupervisor()
	script := `
printf '%s\n' '{"event":"init","conversation_id":"conv-agy-1","init":{"cwd":"/tmp/demo","model":"gemini-helium-high"}}'
printf '%s\n' '{"event":"step_update","step_update":{"conversation_id":"conv-agy-1","step_index":1,"state":"ACTIVE","step_type":"agent_response","thinking_delta":"checking repo"}}'
printf '%s\n' '{"event":"step_update","step_update":{"conversation_id":"conv-agy-1","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"git status -s","toolSummary":"Check git status","api_key":"sk-supersecret1234567890"}}}}'
printf '%s\n' '{"event":"step_update","step_update":{"conversation_id":"conv-agy-1","step_index":2,"state":"DONE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","output":"Command exited with code 0.\n\nCommand output:\nM README.md\nBearer eyJhbGciOiJIUzI1NiJ9.abcdefghijkl.sig"}}}'
printf '%s\n' '{"event":"step_update","step_update":{"conversation_id":"conv-agy-1","step_index":3,"state":"ACTIVE","step_type":"agent_response","text_delta":"All clean."}}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"conv-agy-1","status":"SUCCESS","duration_seconds":2.5,"num_turns":1,"response":"All clean.","usage":{"input_tokens":1200,"output_tokens":45,"thinking_tokens":12,"cache_read_tokens":300,"total_tokens":1245}}}'
`
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-agy-norm", EnvID: "ws-agy", Backend: proto.BackendAgy,
		Workdir: t.TempDir(), Argv: []string{"/bin/sh", "-c", script},
	}); err != nil {
		t.Fatal(err)
	}
	waitForState(t, sup, "run-agy-norm", proto.RunStatusAt(1))
	att, unsub, err := sup.Attach("run-agy-norm", 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	if unsub != nil {
		unsub()
	}
	raw, _ := json.Marshal(att.Events)
	rawStr := string(raw)
	if strings.Contains(rawStr, "sk-supersecret1234567890") || strings.Contains(rawStr, "eyJhbGciOiJIUzI1NiJ9") {
		t.Fatalf("secrets must be redacted from tool input/output: %s", rawStr)
	}
	var sawThinking, sawText, sawToolCall, sawToolResult, sawUsage bool
	for _, ev := range att.Events {
		switch ev.Kind {
		case "reasoning_delta":
			if ev.Data["text"] == "checking repo" {
				sawThinking = true
			}
		case "assistant_delta":
			if ev.Data["text"] == "All clean." {
				sawText = true
			}
		case "tool_call":
			in, _ := ev.Data["input"].(map[string]any)
			if ev.Data["id"] == "conv-agy-1:2" && ev.Data["name"] == "run_command" && in["CommandLine"] == "git status -s" && in["api_key"] == "[redacted]" {
				sawToolCall = true
			}
		case "tool_result":
			outStr, _ := ev.Data["output"].(string)
			ecInt, okInt := ev.Data["exit_code"].(int)
			ecFloat, okFloat := ev.Data["exit_code"].(float64)
			if ev.Data["id"] == "conv-agy-1:2" && strings.Contains(outStr, "M README.md") && strings.Contains(outStr, "[redacted]") && ((okInt && ecInt == 0) || (okFloat && ecFloat == 0)) {
				sawToolResult = true
			}
		case "usage":
			if ev.Data["total_tokens"] == int64(1245) && ev.Data["duration_ms"] == int64(2500) && ev.Data["cumulative"] == true {
				sawUsage = true
			}
		case "step_update", "init":
			t.Fatalf("agy %s envelope should be normalized, not leaked raw: %+v", ev.Kind, ev)
		}
	}
	if !sawThinking || !sawText || !sawToolCall || !sawToolResult || !sawUsage {
		t.Fatalf("missing normalized agy events: thinking=%v text=%v call=%v result=%v usage=%v raw=%s", sawThinking, sawText, sawToolCall, sawToolResult, sawUsage, rawStr)
	}
}

func TestClaudeToolDetailsPreserveSafeArgsAndOutput(t *testing.T) {
	sup := NewSupervisor()
	script := `
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"plan first"},{"type":"tool_use","id":"call_bash_1","name":"Bash","input":{"command":"ls -la src","description":"List src directory"}}]}}'
printf '%s\n' '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"call_bash_1","is_error":false,"content":"total 8\n-rw-r--r-- app.js"}]}}'
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"Found app.js."}]}}'
`
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-claude-tools", EnvID: "ws-cc", Backend: proto.BackendClaudeCode,
		Workdir: t.TempDir(), Argv: []string{"/bin/sh", "-c", script},
	}); err != nil {
		t.Fatal(err)
	}
	waitForState(t, sup, "run-claude-tools", proto.RunStatusAt(1))
	att, unsub, err := sup.Attach("run-claude-tools", 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	if unsub != nil {
		unsub()
	}
	var sawThinking, sawCall, sawRes bool
	for _, ev := range att.Events {
		switch ev.Kind {
		case "reasoning_delta":
			if ev.Data["text"] == "plan first" {
				sawThinking = true
			}
		case "tool_call":
			in, _ := ev.Data["input"].(map[string]any)
			if ev.Data["id"] == "call_bash_1" && ev.Data["name"] == "Bash" && in["command"] == "ls -la src" && ev.Data["summary"] == "List src directory" {
				sawCall = true
			}
		case "tool_result":
			if ev.Data["id"] == "call_bash_1" && strings.Contains(firstNonEmptyStr(ev.Data, "output"), "app.js") {
				sawRes = true
			}
		}
	}
	if !sawThinking || !sawCall || !sawRes {
		raw, _ := json.Marshal(att.Events)
		t.Fatalf("expected claude thinking + bash call/result details, got %s", string(raw))
	}
}
