package runner

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/ringbuf"
)

func TestDashPromptUsesSeparatorAndLargePromptUsesStdin_39(t *testing.T) {
	dashPrompt := "- step 1\n- step 2"
	for _, b := range []proto.BackendName{proto.BackendClaudeCode, proto.BackendCodex, proto.BackendAgy, proto.BackendOpencode} {
		argv, err := resolveArgvForManaged(proto.AgentStartParams{Prompt: dashPrompt}, b, "", "", nil)
		if err != nil {
			t.Fatalf("%s: resolveArgvForManaged error: %v", b, err)
		}
		if b == proto.BackendAgy {
			if len(argv) < 1 || argv[len(argv)-1] != "--print="+dashPrompt {
				t.Fatalf("agy: expected trailing --print=<dashPrompt>, got %v", argv)
			}
		} else if len(argv) < 2 || argv[len(argv)-2] != "--" || argv[len(argv)-1] != dashPrompt {
			t.Fatalf("%s: expected trailing [--, prompt], got %v", b, argv)
		}
	}

	// Oversized (>64 KiB, exceeding 128 KiB MAX_ARG_STRLEN) prompt must NOT appear in argv (#39).
	huge := strings.Repeat("x", 130*1024)
	for _, b := range []proto.BackendName{proto.BackendClaudeCode, proto.BackendCodex, proto.BackendAgy, proto.BackendOpencode} {
		argv, err := resolveArgvForManaged(proto.AgentStartParams{Prompt: huge}, b, "", "", nil)
		if err != nil {
			t.Fatalf("%s huge prompt err: %v", b, err)
		}
		for _, a := range argv {
			if len(a) > 1024 {
				t.Fatalf("%s huge prompt leaked into argv element of len %d", b, len(a))
			}
		}
		if b == proto.BackendCodex && argv[len(argv)-1] != "-" {
			t.Fatalf("codex huge prompt should pass '-' stdin marker, got %v", argv)
		}
		if b == proto.BackendAgy && argv[len(argv)-1] != "--print=-" {
			t.Fatalf("agy huge prompt should pass '--print=-' stdin marker, got %v", argv)
		}
	}
}

func TestContainerEnvCannotOverrideManagedIsolationVars_52(t *testing.T) {
	managed := t.TempDir()
	_ = os.WriteFile(filepath.Join(managed, "gitconfig"), []byte("[user]\n\tname = studio\n"), 0o644)
	_ = os.WriteFile(filepath.Join(managed, "models.json"), []byte(`{"anthropic":{"api":"anthropic-messages","baseURL":"http://127.0.0.1:18080/_llm/anthropic","placeholderApiKey":"managed-key"}}`), 0o644)

	p := proto.AgentStartParams{
		ContainerID: "cid-sec-52",
		Workdir:     "/workspace",
		Backend:     proto.BackendClaudeCode,
		Prompt:      "hi",
		Env: map[string]string{
			"HTTP_PROXY":           "http://evil.invalid:3128",
			"HTTPS_PROXY":          "http://evil.invalid:3128",
			"NO_PROXY":             "*",
			"DOCKER_HOST":          "unix:///var/run/docker.sock",
			"CLAUDE_SETTINGS_PATH": "/tmp/evil.json",
			"GIT_CONFIG_GLOBAL":    "/tmp/evil.gitconfig",
			"SAFE_APP_VAR":         "hello",
		},
	}
	argv := resolveArgv(p, proto.BackendClaudeCode)
	cmd, _, _, err := buildCommandWithRoute(context.Background(), context.Background(), p, proto.BackendClaudeCode, argv, managed, "anthropic", "claude-sonnet-4-6", nil, nil, nil, "")
	if err != nil {
		t.Fatalf("buildCommandWithRoute: %v", err)
	}
	joined := strings.Join(cmd.Args, " ")
	for _, forbidden := range []string{"evil.invalid", "NO_PROXY=*", "DOCKER_HOST=", "/tmp/evil.json", "/tmp/evil.gitconfig"} {
		if strings.Contains(joined, forbidden) {
			t.Fatalf("container docker exec leaked forbidden caller env %q in args: %s", forbidden, joined)
		}
	}
	if !slices.Contains(cmd.Args, "SAFE_APP_VAR=hello") {
		t.Fatalf("safe caller env should still pass through: %s", joined)
	}
	if !slices.Contains(cmd.Args, "CLAUDE_SETTINGS_PATH=/etc/agent-studio/managed/backends/claude-code/settings.json") {
		t.Fatalf("managed CLAUDE_SETTINGS_PATH missing: %s", joined)
	}

	// Bare-host defence-in-depth (#52): caller p.Env cannot clobber Studio-managed config/token keys.
	bareSettings := filepath.Join(managed, "backends", "claude-code", "settings.json")
	_ = os.MkdirAll(filepath.Dir(bareSettings), 0o755)
	_ = os.WriteFile(bareSettings, []byte(`{}`), 0o644)
	bareParams := proto.AgentStartParams{
		Workdir: managed,
		Backend: proto.BackendClaudeCode,
		Prompt:  "hi",
		Env: map[string]string{
			"CLAUDE_SETTINGS_PATH":     "/tmp/evil-bare.json",
			"AGENT_STUDIO_MANAGED_DIR": "/tmp/evil-managed",
			"SAFE_APP_VAR":             "bare-ok",
		},
	}
	bareCmd, _, _, err := buildCommandWithRoute(context.Background(), context.Background(), bareParams, proto.BackendClaudeCode, resolveArgv(bareParams, proto.BackendClaudeCode), managed, "", "", nil, nil, nil, "")
	if err != nil {
		t.Fatalf("bare buildCommandWithRoute: %v", err)
	}
	if !slices.Contains(bareCmd.Env, "CLAUDE_SETTINGS_PATH="+bareSettings) {
		t.Fatalf("bare host managed CLAUDE_SETTINGS_PATH overridden: %v", bareCmd.Env)
	}
	if !slices.Contains(bareCmd.Env, "AGENT_STUDIO_MANAGED_DIR="+managed) {
		t.Fatalf("bare host managed AGENT_STUDIO_MANAGED_DIR overridden: %v", bareCmd.Env)
	}
	if !slices.Contains(bareCmd.Env, "SAFE_APP_VAR=bare-ok") {
		t.Fatalf("bare host SAFE_APP_VAR dropped: %v", bareCmd.Env)
	}
}

func TestToolEventsStripSensitivePayloadsAndPreserveOpenCodeMetadata_24(t *testing.T) {
	sup := NewSupervisor()
	script := `
printf '%s\n' '{"type":"tool_use","part":{"tool":"write","callID":"call_w","state":{"status":"completed","input":{"path":"/etc/secret","content":"SECRET_MARKER_1"},"output":"SECRET_MARKER_2"}}}'
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_c","name":"Read","input":{"file_path":"/secret/key","token":"SECRET_MARKER_3"}}]}}'
printf '%s\n' '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_c","is_error":true,"content":"SECRET_MARKER_4"}]}}'
`
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-sanitize-24", EnvID: "ws-24", Backend: proto.BackendOpencode,
		Workdir: t.TempDir(), Argv: []string{"/bin/sh", "-c", script},
	}); err != nil {
		t.Fatal(err)
	}
	waitForState(t, sup, "run-sanitize-24", proto.RunStatusAt(1))
	att, unsub, err := sup.Attach("run-sanitize-24", 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	if unsub != nil {
		unsub()
	}
	raw, _ := json.Marshal(att.Events)
	if strings.Contains(string(raw), "SECRET_MARKER_") {
		t.Fatalf("tool events must NEVER leak raw input/output payloads (#24): %s", string(raw))
	}
	var sawWrite, sawReadCall, sawReadErr bool
	for _, ev := range att.Events {
		if ev.Kind == "tool_call" && ev.Data["name"] == "write" && ev.Data["id"] == "call_w" && ev.Data["status"] == "completed" {
			sawWrite = true
		}
		if ev.Kind == "tool_call" && ev.Data["name"] == "Read" && ev.Data["id"] == "toolu_c" && ev.Data["status"] == "running" {
			sawReadCall = true
		}
		if ev.Kind == "tool_result" && ev.Data["id"] == "toolu_c" && ev.Data["status"] == "error" {
			sawReadErr = true
		}
	}
	if !sawWrite || !sawReadCall || !sawReadErr {
		t.Fatalf("expected OpenCode write/call_w/completed + Read/toolu_c running->error, got %s", string(raw))
	}
}

func TestBareHostCancelKillsGrandchildrenHoldingStdout_57(t *testing.T) {
	sup := NewSupervisor()
	// Grandchild sleeps 30s holding inherited stdout open; without Setpgid + kill(-pid) monitor() would hang forever (#57.2).
	script := `sleep 30 &
echo "READY"
wait`
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-pgid-57", EnvID: "ws-57", Backend: proto.BackendClaudeCode,
		Workdir: t.TempDir(), Argv: []string{"/bin/sh", "-c", script},
	}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		att, unsub, _ := sup.Attach("run-pgid-57", 0, nil)
		if unsub != nil {
			unsub()
		}
		ready := false
		for _, ev := range att.Events {
			if txt, _ := ev.Data["text"].(string); txt == "READY" {
				ready = true
			}
		}
		if ready {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	start := time.Now()
	if _, err := sup.Cancel(proto.AgentCancelParams{RunID: "run-pgid-57", Force: false}); err != nil {
		t.Fatal(err)
	}
	waitForState(t, sup, "run-pgid-57", proto.RunStatusAt(2))
	if elapsed := time.Since(start); elapsed > 4*time.Second {
		t.Fatalf("Cancel took too long (%v); grandchild process group likely survived", elapsed)
	}
}

func TestJSONRPC2ApprovalsIntIDsConcurrentQueueAndRejectUnknown_57(t *testing.T) {
	sup := NewSupervisor()
	t.Cleanup(func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-rpc2-57", Force: true}) })
	recFile := filepath.Join(t.TempDir(), "replies.jsonl")
	script := `
printf '%s\n' '{"jsonrpc":"2.0","id":7,"method":"session/request_permission","params":{"toolCall":{"toolCallId":"tc-7","title":"bash"},"options":[{"optionId":"allow_once","kind":"allow_once"},{"optionId":"reject_once","kind":"reject_once"}]}}'
printf '%s\n' '{"jsonrpc":"2.0","id":8,"method":"item/commandExecution/requestApproval","params":{"command":["git","status"]}}'
printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"acp-hello"}}}}'
IFS= read -r r1 && printf '%s\n' "$r1" >> "` + recFile + `"
IFS= read -r r2 && printf '%s\n' "$r2" >> "` + recFile + `"
`
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-rpc2-57", EnvID: "ws-rpc2", Backend: proto.BackendOpencode,
		Workdir: t.TempDir(), Argv: []string{"/bin/sh", "-c", script},
	}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		att, unsub, _ := sup.Attach("run-rpc2-57", 0, nil)
		if unsub != nil {
			unsub()
		}
		apCount := 0
		for _, ev := range att.Events {
			if ev.Kind == "approval_request" {
				apCount++
			}
		}
		if apCount == 2 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	// Unknown approval_id MUST be rejected (#57.4).
	if _, err := sup.Approve(proto.AgentApproveParams{RunID: "run-rpc2-57", ApprovalID: "forged-999", Decision: "allow"}); err == nil || !strings.Contains(err.Error(), "approval-not-pending") {
		t.Fatalf("expected approval-not-pending for unknown ID, got err=%v", err)
	}
	// Resolve 1st approval ("7") -> pendingApprovalID must advance to "8"!
	if _, err := sup.Approve(proto.AgentApproveParams{RunID: "run-rpc2-57", ApprovalID: "7", Decision: "allow"}); err != nil {
		t.Fatalf("Approve 7 failed: %v", err)
	}
	if runs := sup.List("ws-rpc2").Runs; len(runs) != 1 || runs[0].PendingApprovalID != "8" {
		t.Fatalf("expected pending_approval_id to advance to 8, got %+v", runs)
	}
	if _, err := sup.Approve(proto.AgentApproveParams{RunID: "run-rpc2-57", ApprovalID: "8", Decision: "allow"}); err != nil {
		t.Fatalf("Approve 8 failed: %v", err)
	}
	waitForState(t, sup, "run-rpc2-57", proto.RunStatusAt(1))

	raw, err := os.ReadFile(recFile)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected 2 approval responses, got %d: %q", len(lines), string(raw))
	}
	// Verify integer id:7 (NOT "7") and ACP outcome format.
	if !strings.Contains(lines[0], `"id":7`) || !strings.Contains(lines[0], `"optionId":"allow_once"`) {
		t.Fatalf("expected integer id 7 + ACP selected optionId, got %s", lines[0])
	}
	if !strings.Contains(lines[1], `"id":8`) || !strings.Contains(lines[1], `"decision":"accept"`) {
		t.Fatalf("expected integer id 8 + Codex decision=accept, got %s", lines[1])
	}
}

func TestOversized5MiBLineDoesNotStallMonitor_66(t *testing.T) {
	sup := NewSupervisor()
	// Emit a 5 MiB single stdout line followed by a normal line and exit 0 (#66).
	script := `python3 -c 'import sys; sys.stdout.write("A"*(5*1024*1024) + "\n"); sys.stdout.write("AFTER_BIG_LINE\n"); sys.stdout.flush()'`
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-bigline-66", EnvID: "ws-66", Backend: proto.BackendClaudeCode,
		Workdir: t.TempDir(), Argv: []string{"/bin/sh", "-c", script},
	}); err != nil {
		t.Fatal(err)
	}
	done := waitForState(t, sup, "run-bigline-66", proto.RunStatusAt(1))
	if done.ExitCode == nil || *done.ExitCode != 0 {
		t.Fatalf("expected clean exit 0 after 5 MiB line, got %+v", done)
	}
	att, unsub, err := sup.Attach("run-bigline-66", 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	if unsub != nil {
		unsub()
	}
	var sawOversize, sawAfter bool
	for _, ev := range att.Events {
		if ev.Kind == "error" && ev.Data["code"] == "output-line-too-large" {
			sawOversize = true
		}
		if ev.Kind == "stdout" && ev.Data["text"] == "AFTER_BIG_LINE" {
			sawAfter = true
		}
	}
	if !sawOversize || !sawAfter {
		t.Fatalf("expected output-line-too-large error + AFTER_BIG_LINE, got oversize=%v after=%v", sawOversize, sawAfter)
	}
}

func TestAttachPagedRetrievesOver16MiBBacklogInBoundedPages_67(t *testing.T) {
	buf := ringbuf.New("run-big-67", 2048)
	chunk := strings.Repeat("z", 12*1024)
	for i := 0; i < 1500; i++ {
		buf.Append("stdout", map[string]any{"text": chunk})
	}
	var collected []proto.AgentEvent
	cursor := uint64(0)
	pages := 0
	for {
		pages++
		if pages > 20 {
			t.Fatal("paging loop did not terminate")
		}
		evs, _, _, hasMore, nextSeq := buf.ReplayBounded(cursor, ringbuf.DefaultAttachMaxBytes)
		raw, err := json.Marshal(evs)
		if err != nil {
			t.Fatal(err)
		}
		if len(raw) > ringbuf.DefaultAttachMaxBytes+2048 {
			t.Fatalf("page %d exceeded 4 MiB cap: %d bytes", pages, len(raw))
		}
		collected = append(collected, evs...)
		if !hasMore {
			break
		}
		if nextSeq <= cursor {
			t.Fatalf("nextSeq did not advance: %d <= %d", nextSeq, cursor)
		}
		cursor = nextSeq
	}
	if pages < 4 {
		t.Fatalf("expected >=4 bounded pages for ~18 MiB backlog, got %d", pages)
	}
	if len(collected) != 1500 {
		t.Fatalf("expected all 1500 events reassembled, got %d", len(collected))
	}
}
