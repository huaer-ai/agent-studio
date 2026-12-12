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

func waitForState(t *testing.T, sup *Supervisor, runID string, want proto.WireRunStatus) proto.AgentRunSummary {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		for _, r := range sup.List("").Runs {
			if r.RunID == runID && r.State == want {
				return r
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for run %s state=%s", runID, want)
	return proto.AgentRunSummary{}
}

func TestRunnerSeqReplayApprovalIdempotencyAndModelSwitch(t *testing.T) {
	sup := NewSupervisor()
	// Small POSIX shell simulating an interactive structured agent emitting native_session + approval_request,
	// reading control lines from stdin, and exiting cleanly.
	script := `
echo '{"event":"native_session","session_id":"claude-native-42"}'
echo '{"event":"approval_request","approval_id":"appr-1","tool":"bash","cmd":"git status"}'
while IFS= read -r line; do
  echo "got:$line"
  case "$line" in
    *"set_model"*)
      rid=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
      printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s"}}\n' "$rid"
      ;;
    *DONE*) exit 0 ;;
  esac
done
`
	started, err := sup.Start(proto.AgentStartParams{
		RunID:   "run-e2e-1",
		EnvID:   "ws-1",
		Backend: proto.BackendClaudeCode,
		Workdir: t.TempDir(),
		Argv:    []string{"/bin/sh", "-c", script},
		Model:   "claude-sonnet-4-6",
	})
	if err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	if started.State != proto.RunStatusAt(0) {
		t.Fatalf("expected running, got %s", started.State)
	}

	// Wait until the agent reports pending_approval_id and native_session while in running state.
	var waiting proto.AgentRunSummary
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		for _, r := range sup.List("").Runs {
			if r.RunID == "run-e2e-1" && r.PendingApprovalID == "appr-1" {
				waiting = r
				break
			}
		}
		if waiting.PendingApprovalID == "appr-1" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if waiting.State != proto.RunStatusAt(0) || waiting.PendingApprovalID != "appr-1" || waiting.NativeSessionID != "claude-native-42" {
		t.Fatalf("expected running with pending_approval_id=appr-1 and native_session_id=claude-native-42, got %+v", waiting)
	}

	// Simulate reconnect: attach with last_seq=1 replays missed events cleanly (I11).
	attached, unsub, err := sup.Attach("run-e2e-1", 1, nil)
	if err != nil {
		t.Fatalf("Attach failed: %v", err)
	}
	if unsub != nil {
		unsub()
	}
	if attached.Truncated || len(attached.Events) < 2 {
		t.Fatalf("expected replayed events after seq 1, got %+v", attached)
	}

	// Idempotent approval: first applies, duplicate does NOT replay side effects (I11).
	ap1, err := sup.Approve(proto.AgentApproveParams{RunID: "run-e2e-1", ApprovalID: "appr-1", Decision: "allow"})
	if err != nil || !ap1.Applied {
		t.Fatalf("first approve failed: %+v err=%v", ap1, err)
	}
	ap2, err := sup.Approve(proto.AgentApproveParams{RunID: "run-e2e-1", ApprovalID: "appr-1", Decision: "deny"})
	if err != nil || ap2.Applied || ap2.Decision != "allow" {
		t.Fatalf("duplicate approve must be idempotent no-op: %+v err=%v", ap2, err)
	}

	// Live intra-backend model switch (T3 Code style).
	sw, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-e2e-1", Model: "claude-opus-4-6", ReasoningEffort: "high"})
	if err != nil || sw.Model != "claude-opus-4-6" || sw.Seq == 0 {
		t.Fatalf("SwitchModel failed: %+v err=%v", sw, err)
	}

	// Send finish input and verify clean exit.
	if _, err := sup.SendInput(proto.AgentInputParams{RunID: "run-e2e-1", Text: "DONE\n", EOF: true}); err != nil {
		t.Fatalf("SendInput failed: %v", err)
	}
	done := waitForState(t, sup, "run-e2e-1", proto.RunStatusAt(1))
	if done.Model != "claude-opus-4-6" || done.ExitCode == nil || *done.ExitCode != 0 {
		t.Fatalf("unexpected final run summary: %+v", done)
	}
}

func TestResolveArgvMatchesReal5Backends(t *testing.T) {
	cases := []struct {
		name    string
		backend proto.BackendName
		params  proto.AgentStartParams
		want    []string
	}{
		{
			name:    "claude prompt with model, effort, resume",
			backend: proto.BackendClaudeCode,
			params:  proto.AgentStartParams{Prompt: "fix bug", Model: "claude-sonnet-4-5", ReasoningEffort: "high", NativeSessionID: "sess-1"},
			want:    []string{"claude", "-p", "--output-format", "stream-json", "--verbose", "--model", "claude-sonnet-4-5", "--effort", "high", "--resume", "sess-1", "--", "fix bug"},
		},
		{
			name:    "codex exec prompt with model and effort",
			backend: proto.BackendCodex,
			params:  proto.AgentStartParams{Prompt: "run tests", Model: "gpt-5.4", ReasoningEffort: "high"},
			want:    []string{"codex", "exec", "--skip-git-repo-check", "--json", "-m", "gpt-5.4", "-c", "model_reasoning_effort=high", "--", "run tests"},
		},
		{
			name:    "agy print prompt with conversation resume",
			backend: proto.BackendAgy,
			params:  proto.AgentStartParams{Prompt: "summarize", Model: "gemini-2.5-pro", ReasoningEffort: "medium", NativeSessionID: "conv-9"},
			want:    []string{"agy", "--print", "--output-format", "stream-json", "--model", "gemini-2.5-pro", "--effort", "medium", "--conversation", "conv-9", "--", "summarize"},
		},
		{
			name:    "agy interactive acp",
			backend: proto.BackendAgy,
			params:  proto.AgentStartParams{},
			want:    []string{"agy", "acp"},
		},
		{
			name:    "opencode run prompt with variant and session",
			backend: proto.BackendOpencode,
			params:  proto.AgentStartParams{Prompt: "audit", Model: "openai/gpt-5", ReasoningEffort: "high", NativeSessionID: "oc-7"},
			want:    []string{"opencode", "run", "--format", "json", "-m", "openai/gpt-5", "--variant", "high", "-s", "oc-7", "--", "audit"},
		},
		{
			name:    "opencode interactive acp",
			backend: proto.BackendOpencode,
			params:  proto.AgentStartParams{},
			want:    []string{"opencode", "acp"},
		},
	}
	for _, tc := range cases {
		got := resolveArgv(tc.params, tc.backend)
		if len(got) != len(tc.want) {
			t.Fatalf("%s: got %v, want %v", tc.name, got, tc.want)
		}
		for i := range tc.want {
			if got[i] != tc.want[i] {
				t.Fatalf("%s: arg[%d]=%q, want %q (full=%v)", tc.name, i, got[i], tc.want[i], got)
			}
		}
	}
}

func TestRunnerParsesRealClaudeCodexOpencodeStreamJSONAndManagedEnv(t *testing.T) {
	managed := t.TempDir()
	_ = os.WriteFile(filepath.Join(managed, "gitconfig"), []byte("[url \"http://127.0.0.1:18080/_git/github.com/\"]\n"), 0o644)
	_ = os.WriteFile(filepath.Join(managed, "models.json"), []byte(`{"anthropic":{"api":"anthropic-messages","baseURL":"http://127.0.0.1:18080/_llm/anthropic","placeholderApiKey":"agent-studio-egress-managed"}}`), 0o644)

	env, err := managedEnvForBackend(managed, proto.BackendClaudeCode, true, "", "", nil, nil)
	if err != nil || env["ANTHROPIC_BASE_URL"] != "http://127.0.0.1:18080/_llm/anthropic" || env["GIT_CONFIG_GLOBAL"] != "/etc/agent-studio/managed/gitconfig" {
		t.Fatalf("unexpected container managed env: %+v err=%v", env, err)
	}

	sup := NewSupervisor().WithManagedDir(managed)
	script := `
printf '%s\n' '{"type":"system","subtype":"init","session_id":"claude-real-99"}'
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"hello from claude"},{"type":"tool_use","id":"tc-1","name":"bash","input":{"cmd":"ls"}}]}}'
printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"hello from codex"}}'
printf '%s\n' '{"type":"text","part":{"text":"hello from opencode"}}'
printf '%s\n' '{"type":"control_request","request_id":"req-77","request":{"subtype":"can_use_tool"}}'
`
	_, err = sup.Start(proto.AgentStartParams{
		RunID:   "run-real-parse",
		EnvID:   "ws-parse",
		Backend: proto.BackendClaudeCode,
		Workdir: t.TempDir(),
		Argv:    []string{"/bin/sh", "-c", script},
	})
	if err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	done := waitForState(t, sup, "run-real-parse", proto.RunStatusAt(1))
	if done.NativeSessionID != "claude-real-99" {
		t.Fatalf("expected captured native_session_id claude-real-99, got %q", done.NativeSessionID)
	}
	att, unsub, err := sup.Attach("run-real-parse", 0, nil)
	if err != nil {
		t.Fatalf("Attach failed: %v", err)
	}
	if unsub != nil {
		unsub()
	}
	var sawNative, sawTool, sawApproval bool
	var texts []string
	for _, ev := range att.Events {
		switch ev.Kind {
		case "native_session":
			if ev.Data["session_id"] == "claude-real-99" {
				sawNative = true
			}
		case "assistant_delta":
			if txt, ok := ev.Data["text"].(string); ok {
				texts = append(texts, txt)
			}
		case "tool_call":
			if ev.Data["name"] == "bash" {
				sawTool = true
			}
		case "approval_request":
			if ev.Data["approval_id"] == "req-77" {
				sawApproval = true
			}
		}
	}
	if !sawNative || !sawTool || !sawApproval || len(texts) != 3 {
		t.Fatalf("expected native_session+tool_call+approval_request+3 deltas, got native=%v tool=%v approval=%v texts=%v", sawNative, sawTool, sawApproval, texts)
	}
}

func TestRunnerRoutesSelectedProviderAndStripsRoutePrefix(t *testing.T) {
	managed := t.TempDir()
	modelsJSON := `{
		"a": {"api": "anthropic-messages", "baseURL": "http://127.0.0.1:18080/_llm/a", "placeholderApiKey": "key-a", "models": ["claude-haiku-4-5"]},
		"z": {"api": "anthropic-messages", "baseURL": "http://127.0.0.1:18080/_llm/z", "placeholderApiKey": "key-z", "models": [{"id": "claude-opus-4-6"}]},
		"oa": {"api": "openai-responses", "baseURL": "http://127.0.0.1:18080/_llm/oa", "placeholderApiKey": "key-oa", "models": ["gpt-4.1"]},
		"oz": {"api": "openai-responses", "baseURL": "http://127.0.0.1:18080/_llm/oz", "placeholderApiKey": "key-oz", "models": ["gpt-5.4"]}
	}`
	if err := os.WriteFile(filepath.Join(managed, "models.json"), []byte(modelsJSON), 0o644); err != nil {
		t.Fatalf("write models.json: %v", err)
	}

	// 1. Selecting z/claude-opus-4-6 must target provider z (NOT alphabetically first a) and pass bare model ID to claude CLI.
	route, upstream, _, _, err := selectModelRoute(managed, proto.BackendClaudeCode, "z/claude-opus-4-6", "")
	if err != nil || route != "z" || upstream != "claude-opus-4-6" {
		t.Fatalf("expected route=z upstream=claude-opus-4-6, got route=%q upstream=%q err=%v", route, upstream, err)
	}
	p := proto.AgentStartParams{ContainerID: "cid-1", Workdir: "/workspace", Model: upstream, Prompt: "hello"}
	argv := resolveArgv(p, proto.BackendClaudeCode)
	cmd, err := buildCommand(context.Background(), p, proto.BackendClaudeCode, argv, managed, route, upstream, nil, nil)
	if err != nil {
		t.Fatalf("buildCommand failed: %v", err)
	}
	joined := strings.Join(cmd.Args, " ")
	if !slices.Contains(cmd.Args, "ANTHROPIC_BASE_URL=http://127.0.0.1:18080/_llm/z") || !slices.Contains(cmd.Args, "ANTHROPIC_API_KEY=key-z") {
		t.Fatalf("expected provider z URL and key in docker exec args, got: %s", joined)
	}
	if strings.Contains(joined, "/_llm/a") || strings.Contains(joined, "z/claude-opus-4-6") || !strings.Contains(joined, "--model claude-opus-4-6") {
		t.Fatalf("must not route to provider a or pass route prefix to claude CLI: %s", joined)
	}

	// 2. Same check for two OpenAI providers on codex: selecting oz/gpt-5.4 routes to oz and passes -m gpt-5.4.
	oRoute, oUpstream, _, _, err := selectModelRoute(managed, proto.BackendCodex, "oz/gpt-5.4", "")
	if err != nil || oRoute != "oz" || oUpstream != "gpt-5.4" {
		t.Fatalf("expected route=oz upstream=gpt-5.4, got route=%q upstream=%q err=%v", oRoute, oUpstream, err)
	}
	oEnv, err := managedEnvForBackend(managed, proto.BackendCodex, true, oRoute, oUpstream, nil, nil)
	if err != nil || oEnv["OPENAI_BASE_URL"] != "http://127.0.0.1:18080/_llm/oz" || oEnv["OPENAI_API_KEY"] != "key-oz" {
		t.Fatalf("expected codex to route to oz, got: %+v err=%v", oEnv, err)
	}

	// 3. Bare model ID declared only under z also resolves to provider z.
	bRoute, bUpstream, _, _, err := selectModelRoute(managed, proto.BackendClaudeCode, "claude-opus-4-6", "")
	if err != nil || bRoute != "z" || bUpstream != "claude-opus-4-6" {
		t.Fatalf("expected bare model to resolve to z, got route=%q upstream=%q err=%v", bRoute, bUpstream, err)
	}

	// 4. OpenCode retains provider/model format while setting the selected provider base URL.
	ocRoute, ocUpstream, _, _, err := selectModelRoute(managed, proto.BackendOpencode, "z/claude-opus-4-6", "")
	if err != nil || ocRoute != "z" || ocUpstream != "z/claude-opus-4-6" {
		t.Fatalf("expected opencode route=z upstream=z/claude-opus-4-6, got route=%q upstream=%q err=%v", ocRoute, ocUpstream, err)
	}

	// 5. Unknown provider route fails closed instead of silently falling back to provider a.
	sup := NewSupervisor().WithManagedDir(managed)
	if _, err := sup.Start(proto.AgentStartParams{
		RunID:   "run-bad-route",
		EnvID:   "ws-1",
		Backend: proto.BackendClaudeCode,
		Model:   "missing/claude-opus-4-6",
		Prompt:  "do not leak to a",
	}); err == nil {
		t.Fatalf("expected unknown model provider route to fail closed")
	}
}

func TestApproveFailsCleanlyWhenBackendClosedStdinAndTruncatedAttachPreservesNativeSessionID(t *testing.T) {
	sup := NewSupervisor()

	// 1. Finding 2 (#4815065863): backend emits approval_request, closes stdin, and stays alive.
	// Approve MUST fail, keep pending_approval_id, NOT cache decision, and emit ZERO approval_resolved!
	closedStdinScript := `exec 0<&-
echo '{"type":"approval_request","approval_id":"appr-closed"}'
sleep 10`
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-ap-fail", EnvID: "ws-ap-fail", Backend: proto.BackendClaudeCode,
		Workdir: t.TempDir(), Argv: []string{"sh", "-c", closedStdinScript},
	}); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-ap-fail", Force: true}) }()

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		list := sup.List("ws-ap-fail")
		if len(list.Runs) == 1 && list.Runs[0].PendingApprovalID == "appr-closed" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if _, err := sup.Approve(proto.AgentApproveParams{RunID: "run-ap-fail", ApprovalID: "appr-closed", Decision: "deny"}); err == nil {
		t.Fatal("expected Approve to fail when backend closed stdin")
	}
	if _, err := sup.Approve(proto.AgentApproveParams{RunID: "run-ap-fail", ApprovalID: "appr-closed", Decision: "deny"}); err == nil {
		t.Fatal("expected second Approve attempt to also fail without caching failed write")
	}
	att, unsub, err := sup.Attach("run-ap-fail", 0, nil)
	if err != nil {
		t.Fatalf("Attach failed: %v", err)
	}
	if unsub != nil {
		unsub()
	}
	if att.PendingApprovalID != "appr-closed" {
		t.Fatalf("failed Approve must keep pending_approval_id=appr-closed, got %q", att.PendingApprovalID)
	}
	for _, ev := range att.Events {
		if ev.Kind == "approval_resolved" {
			t.Fatalf("failed Approve must NOT emit approval_resolved, got %+v", ev)
		}
	}

	// 2. Finding 3 (#4815065870): native_session evicted by 2200 stdout lines -> truncated Attach preserves NativeSessionID!
	truncScript := `echo '{"type":"system","session_id":"native-42"}'
i=0
while [ "$i" -lt 2200 ]; do
  echo "line-$i"
  i=$((i + 1))
done`
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-trunc-ns", EnvID: "ws-trunc-ns", Backend: proto.BackendClaudeCode,
		Workdir: t.TempDir(), Argv: []string{"sh", "-c", truncScript},
	}); err != nil {
		t.Fatalf("Start trunc run failed: %v", err)
	}
	done := waitForState(t, sup, "run-trunc-ns", proto.RunStatusAt(1))
	if done.NativeSessionID != "native-42" {
		t.Fatalf("expected List summary NativeSessionID=native-42, got %+v", done)
	}
	tAtt, tUnsub, err := sup.Attach("run-trunc-ns", 0, nil)
	if err != nil {
		t.Fatalf("Attach trunc run failed: %v", err)
	}
	if tUnsub != nil {
		tUnsub()
	}
	if !tAtt.Truncated {
		t.Fatalf("expected truncated=true after 2200 lines, got %+v", tAtt)
	}
	if tAtt.NativeSessionID != "native-42" {
		t.Fatalf("truncated Attach must preserve NativeSessionID=native-42, got %+v", tAtt)
	}
}
