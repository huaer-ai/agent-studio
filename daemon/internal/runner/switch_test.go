package runner

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

func hasEventKind(sup *Supervisor, runID, kind string) (bool, proto.AgentEvent) {
	att, unsub, _ := sup.Attach(runID, 0, nil)
	if unsub != nil {
		unsub()
	}
	for _, ev := range att.Events {
		if ev.Kind == kind {
			return true, ev
		}
	}
	return false, proto.AgentEvent{}
}

func findRun(sup *Supervisor, envID, runID string) proto.AgentRunSummary {
	for _, r := range sup.List(envID).Runs {
		if r.RunID == runID {
			return r
		}
	}
	return proto.AgentRunSummary{}
}

func TestCustomArgvSilenceIsNotAckAndLateResponsesReconcileState(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	content := proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"a": {API: "anthropic-messages", BaseURL: "https://a.example/v1", Models: []any{"claude-haiku-4-5", "claude-sonnet-4-6", "claude-opus-4-6"}},
			},
		},
	}
	if _, _, err := syncer.New(managed).Sync("p-late", "d-late", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) {
		return "http://127.0.0.1:29997", "tok-late"
	})
	sup.switchTimeout = 120 * time.Millisecond

	// 1. Explicit argv echo-only process (silence) MUST NOT fake ACK; returns model-switch-result-unknown.
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-silent-argv", EnvID: "ws-late", Backend: proto.BackendClaudeCode, Workdir: dir,
		Model: "a/claude-haiku-4-5", ReasoningEffort: "low",
		Argv: []string{"/bin/sh", "-c", `while IFS= read -r line; do echo "echo:$line"; done`},
	}); err != nil {
		t.Fatalf("Start silent argv failed: %v", err)
	}
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-silent-argv", Model: "a/claude-sonnet-4-6"}); err == nil || !strings.Contains(err.Error(), "model-switch-result-unknown") {
		t.Fatalf("expected model-switch-result-unknown for silent explicit argv, got: %v", err)
	}
	if got := findRun(sup, "ws-late", "run-silent-argv").Model; got != "a/claude-haiku-4-5" {
		t.Fatalf("silent timeout must not mutate model, got %q", got)
	}
	if ok, ev := hasEventKind(sup, "run-silent-argv", "model_switched"); ok {
		t.Fatalf("silent timeout must NOT emit model_switched: %+v", ev)
	}
	_, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-silent-argv", Force: true})

	// 2. Late explicit rejection arriving AFTER timeout keeps old model & emits model_switch_rejected.
	lateRejectScript := `while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
  sleep 0.25
  printf '{"type":"control_response","response":{"subtype":"error","request_id":"%s","error":"not_found"}}\n' "$rid"
  sleep 0.2
done`
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-late-rej", EnvID: "ws-late", Backend: proto.BackendClaudeCode, Workdir: dir,
		Model: "a/claude-haiku-4-5", Argv: []string{"/bin/sh", "-c", lateRejectScript},
	}); err != nil {
		t.Fatalf("Start late-rej failed: %v", err)
	}
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-late-rej", Model: "a/claude-sonnet-4-6"}); err == nil || !strings.Contains(err.Error(), "model-switch-result-unknown") {
		t.Fatalf("expected model-switch-result-unknown before late rejection, got: %v", err)
	}
	time.Sleep(320 * time.Millisecond)
	if got := findRun(sup, "ws-late", "run-late-rej").Model; got != "a/claude-haiku-4-5" {
		t.Fatalf("late rejection must preserve old model, got %q", got)
	}
	if ok, _ := hasEventKind(sup, "run-late-rej", "model_switch_rejected"); !ok {
		t.Fatalf("expected late model_switch_rejected event after delayed error response")
	}
	_, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-late-rej", Force: true})

	// 3. Late positive ACK arriving AFTER timeout reconciles run.model & emits late model_switched.
	lateAckScript := `while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
  sleep 0.25
  printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s"}}\n' "$rid"
  sleep 0.2
done`
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-late-ok", EnvID: "ws-late", Backend: proto.BackendClaudeCode, Workdir: dir,
		Model: "a/claude-haiku-4-5", ReasoningEffort: "low", Argv: []string{"/bin/sh", "-c", lateAckScript},
	}); err != nil {
		t.Fatalf("Start late-ok failed: %v", err)
	}
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-late-ok", Model: "a/claude-opus-4-6", ReasoningEffort: "high"}); err == nil || !strings.Contains(err.Error(), "model-switch-result-unknown") {
		t.Fatalf("expected model-switch-result-unknown before late ack, got: %v", err)
	}
	time.Sleep(320 * time.Millisecond)
	reconciled := findRun(sup, "ws-late", "run-late-ok")
	if reconciled.Model != "a/claude-opus-4-6" || reconciled.ReasoningEffort != "low" || reconciled.UnappliedReasoningEffort != "high" {
		t.Fatalf("late ack must reconcile model while keeping unconfirmed effort intact: %+v", reconciled)
	}
	if ok, ev := hasEventKind(sup, "run-late-ok", "model_switched"); !ok || ev.Data["late"] != true || ev.Data["unapplied_reasoning_effort"] != "high" {
		t.Fatalf("expected late model_switched event with unapplied_reasoning_effort, got ok=%v ev=%+v", ok, ev)
	}
	_, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-late-ok", Force: true})
}

func TestClaudeEffortNotFalselyConfirmedAndCodexAppServerRefusesACPFrame(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	content := proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"a":  {API: "anthropic-messages", BaseURL: "https://a.example/v1", Models: []any{"claude-haiku-4-5", "claude-sonnet-4-6"}},
				"oz": {API: "openai-responses", BaseURL: "https://oz.example/v1", Models: []any{"gpt-5.4", "gpt-4.1"}},
			},
			BackendBindings: map[string]json.RawMessage{
				"codex": json.RawMessage(`{"provider":"oz","model":"gpt-5.4"}`),
			},
		},
	}
	if _, _, err := syncer.New(managed).Sync("p-ce", "d-ce", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	stdinLog := filepath.Join(dir, "codex-stdin.log")
	fakeCodex := "#!/bin/sh\nwhile IFS= read -r line; do printf '%s\\n' \"$line\" >> " + stdinLog + "; done\n"
	if err := os.WriteFile(filepath.Join(binDir, "codex"), []byte(fakeCodex), 0o755); err != nil {
		t.Fatalf("write fake codex: %v", err)
	}
	fakeClaude := `#!/bin/sh
while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
  printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s"}}\n' "$rid"
done`
	if err := os.WriteFile(filepath.Join(binDir, "claude"), []byte(fakeClaude), 0o755); err != nil {
		t.Fatalf("write fake claude: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) {
		return "http://127.0.0.1:29996", "tok-ce"
	})

	// 1. Codex app-server is NOT ACP: SwitchModel must reject as next-turn-only BEFORE writing any stdin bytes!
	if _, err := sup.Start(proto.AgentStartParams{RunID: "run-codex-app", EnvID: "ws-ce", Backend: proto.BackendCodex, Workdir: dir}); err != nil {
		t.Fatalf("Start codex failed: %v", err)
	}
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-codex-app", Model: "oz/gpt-4.1"}); err == nil || !strings.Contains(err.Error(), "model-switch-next-turn-only") {
		t.Fatalf("expected codex app-server next-turn-only before sending ACP frame, got: %v", err)
	}
	time.Sleep(60 * time.Millisecond)
	if raw, _ := os.ReadFile(stdinLog); len(raw) > 0 {
		t.Fatalf("codex app-server must NOT receive session/set_model frame on stdin, got: %s", string(raw))
	}
	_, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-codex-app", Force: true})

	// 2. Claude set_model only confirms model, NEVER reasoning_effort:
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-cl-eff", EnvID: "ws-ce", Backend: proto.BackendClaudeCode, Workdir: dir,
		Model: "a/claude-haiku-4-5", ReasoningEffort: "low",
	}); err != nil {
		t.Fatalf("Start claude failed: %v", err)
	}
	// Same-model effort-only change -> deterministically next-turn-only!
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-cl-eff", Model: "a/claude-haiku-4-5", ReasoningEffort: "high"}); err == nil || !strings.Contains(err.Error(), "model-switch-next-turn-only") {
		t.Fatalf("expected effort-only claude switch to return next-turn-only, got: %v", err)
	}
	// Model + effort change -> confirms model, keeps previous effort "low", surfaces unapplied_reasoning_effort "high".
	sw, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-cl-eff", Model: "a/claude-sonnet-4-6", ReasoningEffort: "high"})
	if err != nil {
		t.Fatalf("expected claude model switch to succeed, got: %v", err)
	}
	if sw.Model != "a/claude-sonnet-4-6" || sw.ReasoningEffort != "low" || sw.UnappliedReasoningEffort != "high" {
		t.Fatalf("claude model ACK must NOT confirm effort: %+v", sw)
	}
	cur := findRun(sup, "ws-ce", "run-cl-eff")
	if cur.ReasoningEffort != "low" || cur.UnappliedReasoningEffort != "high" {
		t.Fatalf("run summary must retain low effort & mark high unapplied: %+v", cur)
	}
	_, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-cl-eff", Force: true})
}

func TestOpenCodeACPHandshakeAndLiveSwitchStrictShimAndRealCLI(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	content := proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"mycorp": {
					API:     "anthropic-messages",
					BaseURL: "https://mycorp.example/v1",
					Models: []any{
						map[string]any{"id": "corp-sonnet-1", "name": "Corp Sonnet 1", "reasoningEfforts": []any{"low", "medium", "high"}},
						map[string]any{"id": "corp-opus-1", "name": "Corp Opus 1", "reasoningEfforts": []any{"low", "high"}},
						map[string]any{"id": "corp-plain-1", "name": "Corp Plain 1"},
					},
				},
			},
			BackendBindings: map[string]json.RawMessage{
				"opencode": json.RawMessage(`{"provider":"mycorp","model":"corp-sonnet-1","reasoningEffort":"high"}`),
			},
		},
	}
	if _, _, err := syncer.New(managed).Sync("p-acp", "d-acp", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}

	// Part 1: Strict ACP shim that refuses to emit sessionId until it receives valid initialize -> session/new in order.
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	strictShim := `#!/bin/sh
inited=0
while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      inited=1
      printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid"
      ;;
    *'"method":"session/new"'*)
      if [ "$inited" = "1" ]; then
        printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_strict_1","configOptions":[{"id":"model","category":"model","currentValue":"mycorp/corp-sonnet-1"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid"
      else
        printf '{"jsonrpc":"2.0","id":"%s","error":{"code":-32600,"message":"not initialized"}}\n' "$rid"
      fi
      ;;
    *'"method":"session/set_model"'*)
      # OpenCode 2.3.2 rejects legacy session/set_model with -32601 Method not found!
      printf '{"jsonrpc":"2.0","id":"%s","error":{"code":-32601,"message":"Method not found"}}\n' "$rid"
      ;;
    *'"method":"session/set_config_option"'*)
      case "$line" in
        *'"configId":"model"'*)
          case "$line" in
            *'"value":"mycorp/corp-opus-1"'*)
              printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"mycorp/corp-opus-1"},{"id":"effort","category":"thought_level","currentValue":"high"}]}}\n' "$rid"
              ;;
            *)
              printf '{"jsonrpc":"2.0","id":"%s","error":{"code":-32602,"message":"model not found"}}\n' "$rid"
              ;;
          esac
          ;;
        *'"configId":"effort"'*)
          case "$line" in
            *'"value":"high"'*)
              printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"mycorp/corp-sonnet-1"},{"id":"effort","category":"thought_level","currentValue":"high"}]}}\n' "$rid"
              ;;
            *)
              printf '{"jsonrpc":"2.0","id":"%s","error":{"code":-32602,"message":"effort unsupported"}}\n' "$rid"
              ;;
          esac
          ;;
      esac
      ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(strictShim), 0o755); err != nil {
		t.Fatalf("write strict shim: %v", err)
	}
	origPath := os.Getenv("PATH")
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+origPath)

	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) {
		return "http://127.0.0.1:29995", "tok-acp"
	})
	started, err := sup.Start(proto.AgentStartParams{RunID: "run-acp-strict", EnvID: "ws-acp", Backend: proto.BackendOpencode, Workdir: dir})
	if err != nil {
		t.Fatalf("Start strict ACP failed: %v", err)
	}
	if started.NativeSessionID != "ses_strict_1" || started.ReasoningEffort != "high" || started.UnappliedReasoningEffort != "" {
		t.Fatalf("ACP handshake must establish sessionId & confirm effort: %+v", started)
	}
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-acp-strict", Model: "mycorp/corp-plain-1"}); err == nil || !strings.Contains(err.Error(), "model-switch-rejected") || !strings.Contains(err.Error(), "-32602") {
		t.Fatalf("expected -32602 rejection from strict ACP shim, got: %v", err)
	}
	if findRun(sup, "ws-acp", "run-acp-strict").Model != "mycorp/corp-sonnet-1" {
		t.Fatalf("rejected ACP switch must keep old model")
	}
	// Model accepted, effort "low" rejected by shim -> model switches, effort stays "high" with unapplied="low"!
	sw, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-acp-strict", Model: "mycorp/corp-opus-1", ReasoningEffort: "low"})
	if err != nil || sw.Model != "mycorp/corp-opus-1" || sw.ReasoningEffort != "high" || sw.UnappliedReasoningEffort != "low" {
		t.Fatalf("expected model switched with effort retained=high and unapplied=low, got sw=%+v err=%v", sw, err)
	}
	_, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-acp-strict", Force: true})
	// Explicit startup effort rejection on strict shim -> keeps session's actual effort ("low") and surfaces UnappliedReasoningEffort="medium".
	unappStart, err := sup.Start(proto.AgentStartParams{RunID: "run-acp-unapp", EnvID: "ws-acp", Backend: proto.BackendOpencode, Workdir: dir, ReasoningEffort: "medium"})
	if err != nil || unappStart.ReasoningEffort != "low" || unappStart.UnappliedReasoningEffort != "medium" {
		t.Fatalf("rejected startup effort must keep actual effort=low and report unapplied=medium: start=%+v err=%v", unappStart, err)
	}
	_, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-acp-unapp", Force: true})

	// Part 2: Opt-in real OpenCode end-to-end ACP handshake (hermetic by default; Q-P1-1).
	if os.Getenv("AGENT_STUDIO_TEST_REAL_OPENCODE") != "1" {
		return
	}
	home, herr := os.UserHomeDir()
	realDir := filepath.Join(home, ".opencode", "bin")
	if herr != nil {
		return
	}
	if fi, serr := os.Stat(filepath.Join(realDir, "opencode")); serr != nil || fi.IsDir() {
		return
	}
	t.Setenv("PATH", realDir+string(os.PathListSeparator)+origPath)
	clean := t.TempDir()
	realEnv := map[string]string{
		"XDG_CONFIG_HOME": filepath.Join(clean, "cfg"),
		"XDG_DATA_HOME":   filepath.Join(clean, "data"),
		"XDG_CACHE_HOME":  filepath.Join(clean, "cache"),
		"XDG_STATE_HOME":  filepath.Join(clean, "state"),
	}
	realSup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) {
		return "http://127.0.0.1:29994", "tok-real-oc"
	})
	realSup.acpInitTimeout = 10 * time.Second
	realSup.switchTimeout = 5 * time.Second

	realStart, err := realSup.Start(proto.AgentStartParams{
		RunID: "run-real-oc", EnvID: "ws-real-oc", Backend: proto.BackendOpencode, Workdir: clean, Env: realEnv,
	})
	if err != nil {
		t.Fatalf("real opencode Start failed: %v", err)
	}
	defer func() { _, _ = realSup.Cancel(proto.AgentCancelParams{RunID: "run-real-oc", Force: true}) }()
	if realStart.NativeSessionID == "" || realStart.ReasoningEffort != "high" || realStart.UnappliedReasoningEffort != "" {
		t.Fatalf("real opencode ACP handshake must capture sessionId & confirm high effort: %+v", realStart)
	}
	realSw, err := realSup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-real-oc", Model: "mycorp/corp-opus-1", ReasoningEffort: "low"})
	if err != nil || realSw.Model != "mycorp/corp-opus-1" || realSw.ReasoningEffort != "low" || realSw.UnappliedReasoningEffort != "" {
		t.Fatalf("real opencode live model+effort switch failed: sw=%+v err=%v", realSw, err)
	}
	if _, err := realSup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-real-oc", Model: "mycorp/does-not-exist"}); err == nil || !strings.Contains(err.Error(), "model-switch-rejected") || !strings.Contains(err.Error(), "-32602") {
		t.Fatalf("real opencode must reject unknown model with -32602, got: %v", err)
	}
	if got := findRun(realSup, "ws-real-oc", "run-real-oc").Model; got != "mycorp/corp-opus-1" {
		t.Fatalf("real opencode rejected switch must preserve model, got %q", got)
	}
	// Switching from effort=low model to plain model (no variants) without specifying effort MUST clear effort (never carry over)!
	plainSw, err := realSup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-real-oc", Model: "mycorp/corp-plain-1"})
	if err != nil || plainSw.Model != "mycorp/corp-plain-1" || plainSw.ReasoningEffort != "" {
		t.Fatalf("switching to plain model must clear stale effort, got sw=%+v err=%v", plainSw, err)
	}
	if got := findRun(realSup, "ws-real-oc", "run-real-oc").ReasoningEffort; got != "" {
		t.Fatalf("run summary must clear stale effort after switching to plain model, got %q", got)
	}

	// Plain Anthropic model + requested effort "high":
	// - OpenCode 1.18.35 rejects effort on plain models -> ReasoningEffort=="" && UnappliedReasoningEffort=="high"
	// - OpenCode 2.3.2 supports adaptive thinking natively and sends output_config.effort=high -> ReasoningEffort=="high" && UnappliedReasoningEffort==""
	plainStart, err := realSup.Start(proto.AgentStartParams{
		RunID: "run-real-oc-plain", EnvID: "ws-real-oc", Backend: proto.BackendOpencode, Workdir: clean,
		Model: "mycorp/corp-plain-1", ReasoningEffort: "high", Env: realEnv,
	})
	if err != nil {
		t.Fatalf("real opencode plain Start failed: %v", err)
	}
	defer func() { _, _ = realSup.Cancel(proto.AgentCancelParams{RunID: "run-real-oc-plain", Force: true}) }()
	rejectedCleanly := plainStart.ReasoningEffort == "" && plainStart.UnappliedReasoningEffort == "high"
	appliedCleanly := plainStart.ReasoningEffort == "high" && plainStart.UnappliedReasoningEffort == ""
	if plainStart.NativeSessionID == "" || (!rejectedCleanly && !appliedCleanly) {
		t.Fatalf("real opencode plain model must report either rejected (unapplied=high) or confirmed adaptive (effort=high): %+v", plainStart)
	}
}
