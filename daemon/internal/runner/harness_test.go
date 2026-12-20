package runner

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestValidateHarnessSpecSecurity(t *testing.T) {
	valid := &proto.HarnessSpec{
		ID:          "grok-build",
		Protocol:    proto.HarnessProtocolNDJSON,
		Executable:  "grok",
		Args:        []string{"--output-format", "stream-json"},
		ModelFlag:   "--model",
		SessionFlag: "--session",
		PromptFlag:  "-p",
		PromptMode:  "arg",
	}
	if err := ValidateHarnessSpec(valid, proto.BackendName("harness:grok-build")); err != nil {
		t.Fatalf("expected valid harness spec, got %v", err)
	}

	cases := []struct {
		name    string
		backend proto.BackendName
		spec    *proto.HarnessSpec
	}{
		{"missing_spec", "harness:grok-build", nil},
		{"builtin_with_spec", proto.BackendClaudeCode, valid},
		{"id_mismatch", "harness:muse-code", valid},
		{"shell_metachar_exe", "harness:bad-cli", &proto.HarnessSpec{ID: "bad-cli", Protocol: "text", Executable: "sh;id"}},
		{"relative_traversal_exe", "harness:bad-cli", &proto.HarnessSpec{ID: "bad-cli", Protocol: "text", Executable: "/usr/bin/../bin/sh"}},
		{"flag_exe", "harness:bad-cli", &proto.HarnessSpec{ID: "bad-cli", Protocol: "text", Executable: "--evil"}},
		{"bad_protocol", "harness:bad-cli", &proto.HarnessSpec{ID: "bad-cli", Protocol: "shell", Executable: "grok"}},
		{"bad_flag", "harness:bad-cli", &proto.HarnessSpec{ID: "bad-cli", Protocol: "text", Executable: "grok", ModelFlag: "not-a-flag"}},
		{"newline_in_arg", "harness:bad-cli", &proto.HarnessSpec{ID: "bad-cli", Protocol: "text", Executable: "grok", Args: []string{"ok\nbad"}}},
		{"secret_env_key", "harness:bad-cli", &proto.HarnessSpec{ID: "bad-cli", Protocol: "text", Executable: "grok", Env: map[string]string{"OPENAI_API_KEY": "sk-secret"}}},
		{"proxy_env_key", "harness:bad-cli", &proto.HarnessSpec{ID: "bad-cli", Protocol: "text", Executable: "grok", Env: map[string]string{"HTTP_PROXY": "http://evil"}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := ValidateHarnessSpec(tc.spec, tc.backend); err == nil {
				t.Fatalf("expected %s to fail validation", tc.name)
			}
		})
	}
}

func TestBuildCommandHarnessArgvAndContainerI10Guard(t *testing.T) {
	sup := NewSupervisor()
	cmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		RunID:       "r-h-1",
		EnvID:       "env-1",
		Backend:     "harness:grok-build",
		ContainerID: "0123456789ab",
		Workdir:     "/workspace",
		Model:       "grok-code-fast-1",
		Prompt:      "fix unit test",
		Env: map[string]string{
			"HTTP_PROXY": "http://evil.invalid:8080", // MUST be stripped inside container (I10)
		},
		Harness: &proto.HarnessSpec{
			ID:         "grok-build",
			Protocol:   proto.HarnessProtocolNDJSON,
			Executable: "grok",
			PrintArgs:  []string{"--headless", "--json"},
			ModelFlag:  "--model",
			PromptFlag: "-p",
			PromptMode: "arg",
			Env: map[string]string{
				"GROK_TELEMETRY": "0",
			},
		},
	})
	if err != nil {
		t.Fatalf("BuildCommand failed: %v", err)
	}
	if !slices.Contains(cmd.Args, "GROK_TELEMETRY=0") {
		t.Fatalf("expected non-secret harness env GROK_TELEMETRY=0 in %v", cmd.Args)
	}
	for _, a := range cmd.Args {
		if strings.Contains(a, "evil.invalid") {
			t.Fatalf("protected container env leaked into docker exec args: %s", a)
		}
	}
	idx := slices.Index(cmd.Args, "grok")
	if idx < 0 {
		t.Fatalf("expected grok executable in %v", cmd.Args)
	}
	wantTail := []string{"grok", "--headless", "--json", "--model", "grok-code-fast-1", "-p", "fix unit test"}
	if !slices.Equal(cmd.Args[idx:], wantTail) {
		t.Fatalf("unexpected argv tail: got %v want %v", cmd.Args[idx:], wantTail)
	}
}

func TestSupervisorStartACPHarnessWithInitialPrompt(t *testing.T) {
	dir := t.TempDir()
	scriptPath := filepath.Join(dir, "fake-muse-acp")
	script := `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"acp-init","result":{"protocolVersion":1}}\n'
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":"acp-sess-new","result":{"sessionId":"muse-sess-42"}}\n'
      ;;
    *'"method":"session/prompt"'*)
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"MUSE_ACP_OK"}}}}\n'
      printf '{"jsonrpc":"2.0","id":"acp-prompt-initial","result":{"stopReason":"end_turn"}}\n'
      exit 0
      ;;
  esac
done
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	sup := NewSupervisor()
	sum, err := sup.Start(proto.AgentStartParams{
		RunID:   "r-acp-muse-1",
		EnvID:   "env-muse",
		Backend: "harness:muse-code",
		Workdir: dir,
		Prompt:  "hello muse",
		Harness: &proto.HarnessSpec{
			ID:         "muse-code",
			Protocol:   proto.HarnessProtocolACP,
			Executable: scriptPath,
			Args:       []string{"acp"},
		},
	})
	if err != nil {
		t.Fatalf("ACP harness Start failed: %v", err)
	}
	if sum.NativeSessionID != "muse-sess-42" {
		t.Fatalf("expected native_session_id=muse-sess-42, got %q", sum.NativeSessionID)
	}
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		att, unsub, aerr := sup.Attach("r-acp-muse-1", 0, nil)
		if unsub != nil {
			unsub()
		}
		if aerr == nil && att.State.IsTerminal() {
			found := false
			for _, ev := range att.Events {
				if txt, _ := ev.Data["text"].(string); strings.Contains(txt, "MUSE_ACP_OK") {
					found = true
				}
			}
			if !found {
				t.Fatalf("expected MUSE_ACP_OK delta in ACP events, got %+v", att.Events)
			}
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("ACP harness run did not exit cleanly after initial prompt")
}

func TestSupervisorStartNDJSONHarnessStdinMode(t *testing.T) {
	dir := t.TempDir()
	scriptPath := filepath.Join(dir, "fake-cli-stdin")
	script := `#!/bin/sh
input="$(cat)"
printf '{"type":"assistant","message":{"content":[{"type":"text","text":"ECHO:%s"}]}}\n' "$input"
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	sup := NewSupervisor()
	_, err := sup.Start(proto.AgentStartParams{
		RunID:   "r-stdin-1",
		EnvID:   "env-stdin",
		Backend: "harness:pi-cli",
		Workdir: dir,
		Prompt:  "hello-stdin-harness",
		Harness: &proto.HarnessSpec{
			ID:         "pi-cli",
			Protocol:   proto.HarnessProtocolNDJSON,
			Executable: scriptPath,
			PromptMode: "stdin",
		},
	})
	if err != nil {
		t.Fatalf("NDJSON stdin harness Start failed: %v", err)
	}
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		att, unsub, aerr := sup.Attach("r-stdin-1", 0, nil)
		if unsub != nil {
			unsub()
		}
		if aerr == nil && att.State.IsTerminal() {
			for _, ev := range att.Events {
				if txt, _ := ev.Data["text"].(string); strings.Contains(txt, "ECHO:hello-stdin-harness") {
					return
				}
			}
			t.Fatalf("expected ECHO:hello-stdin-harness in events, got %+v", att.Events)
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("NDJSON stdin harness did not exit")
}
