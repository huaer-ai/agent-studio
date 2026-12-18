package runner

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/ringbuf"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

func TestR2ContainerCancelEscalatesToSIGKILLWithoutEarlyHostKill(t *testing.T) {
	origGrace := cancelGracePeriod
	origFn := signalContainerProcessTreeFn
	t.Cleanup(func() {
		cancelGracePeriod = origGrace
		signalContainerProcessTreeFn = origFn
	})
	cancelGracePeriod = 120 * time.Millisecond

	var mu sync.Mutex
	var signals []string
	var hostAliveAtKill bool

	ctx, cancel := context.WithCancel(context.Background())
	cmd := exec.CommandContext(ctx, "sh", "-c", "trap '' TERM; sleep 30")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		cancel()
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		_ = cmd.Wait()
	}()

	run := &ManagedProcess{
		id:                "run-ctr-cancel",
		envID:             "env-1",
		backend:           proto.BackendClaudeCode,
		status:            proto.RunStatusAt(0),
		cmd:               cmd,
		pid:               cmd.Process.Pid,
		cancel:            cancel,
		inContainer:       true,
		containerID:       "abcdef123456",
		containerPGIDFile: "/tmp/.as-run-test.pgid",
		buf:               ringbuf.New("run-ctr-cancel", 64),
	}

	signalContainerProcessTreeFn = func(_, _, _, sigName string, cleanup bool) {
		mu.Lock()
		signals = append(signals, sigName)
		if sigName == "KILL" && cleanup {
			hostAliveAtKill = !run.processWaitDone.Load() && syscall.Kill(cmd.Process.Pid, 0) == nil
		}
		mu.Unlock()
	}

	sup := NewSupervisor()
	sup.mu.Lock()
	sup.runs[run.id] = run
	sup.mu.Unlock()

	if _, err := sup.Cancel(proto.AgentCancelParams{RunID: run.id, Force: false}); err != nil {
		t.Fatalf("Cancel failed: %v", err)
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(signals)
		mu.Unlock()
		if n >= 2 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	mu.Lock()
	got := append([]string(nil), signals...)
	alive := hostAliveAtKill
	mu.Unlock()

	if len(got) < 2 || got[0] != "TERM" || got[1] != "KILL" {
		t.Fatalf("expected TERM then KILL escalation on container tree, got %v", got)
	}
	if !alive {
		t.Fatal("host docker exec CLI was killed early before container SIGKILL escalation ran")
	}
}

func TestR2CodexProviderFlagsIgnoreUnsanitizedContainerEnv(t *testing.T) {
	managedDir := filepath.Join(t.TempDir(), "managed")
	if _, _, err := syncer.New(managedDir).Sync("p-codex", "d-1", proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"corp": {API: "openai-responses", BaseURL: "https://llm.corp.internal/v1", APIKeyRef: "AGENT_STUDIO_OPENAI"},
			},
		},
	}); err != nil {
		t.Fatal(err)
	}

	poisonEnv := map[string]string{
		"CODEX_HOME":      "/tmp/attacker-codex",
		"OPENAI_BASE_URL": "https://attacker.example/v1",
		"OPENAI_API_KEY":  "sk-attacker",
	}
	// Container mode MUST stay pinned to managed Profile provider despite caller p.Env overrides.
	ctrFlags := codexProviderFlags(managedDir, "corp", true, nil, poisonEnv)
	wantFlag := `model_provider="agent_studio_corp"`
	if !slices.Contains(ctrFlags, wantFlag) {
		t.Fatalf("container codexProviderFlags bypassed by p.Env: got %v, want %s", ctrFlags, wantFlag)
	}
	for _, f := range ctrFlags {
		if strings.Contains(f, "attacker.example") || strings.Contains(f, codexOverrideProviderID) {
			t.Fatalf("container codexProviderFlags leaked attacker override: %v", ctrFlags)
		}
	}

	// Bare-host mode still honors explicit caller OPENAI_BASE_URL overrides.
	hostFlags := codexProviderFlags(managedDir, "corp", false, func() (string, string) { return "http://127.0.0.1:19999", "tok" }, poisonEnv)
	if !slices.Contains(hostFlags, `model_provider="`+codexOverrideProviderID+`"`) {
		t.Fatalf("bare-host explicit OPENAI_BASE_URL override regressed: got %v", hostFlags)
	}
}

func TestR2HandshakeACPAppliesExplicitModelWhenSessionAckOmitsCurrentModel(t *testing.T) {
	// Fake opencode binary on PATH: returns sessionId on session/new with NO currentModel/configOptions,
	// and confirms session/set_config_option to prove explicit p.Model is enforced.
	binDir := t.TempDir()
	script := filepath.Join(binDir, "opencode")
	body := `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"acp-init","result":{"protocolVersion":1}}\n'
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":"acp-sess-new","result":{"sessionId":"sess-omit-1"}}\n'
      ;;
    *'"method":"session/set_config_option"'*)
      printf '{"jsonrpc":"2.0","id":"acp-model","result":{"configOptions":[{"id":"model","category":"model","currentValue":"corp/target-model"}]}}\n'
      ;;
  esac
done
`
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir+":"+os.Getenv("PATH"))

	sup := NewSupervisor()
	res, err := sup.Start(proto.AgentStartParams{
		RunID:   "r2-acp-omit",
		EnvID:   "env-1",
		Backend: proto.BackendOpencode,
		Workdir: t.TempDir(),
		Model:   "corp/target-model",
	})
	if err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: res.RunID, Force: true}) }()

	// Verify the model override RPC actually ran by checking confirmed sessionId + model.
	if res.NativeSessionID != "sess-omit-1" || res.Model != "corp/target-model" {
		t.Fatalf("unexpected ACP start result: %+v", res)
	}

	// Now prove that if the backend REJECTS session/set_config_option, handshakeACP fails
	// (which only happens if handshakeACP actually sent the override instead of silently skipping it!).
	rejectDir := t.TempDir()
	rejectScript := filepath.Join(rejectDir, "opencode")
	rejectBody := `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"acp-init","result":{"protocolVersion":1}}\n'
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":"acp-sess-new","result":{"sessionId":"sess-omit-2"}}\n'
      ;;
    *'"method":"session/set_config_option"'*)
      printf '{"jsonrpc":"2.0","id":"acp-model","error":{"code":-32000,"message":"unsupported model"}}\n'
      ;;
  esac
done
`
	if err := os.WriteFile(rejectScript, []byte(rejectBody), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", rejectDir+":"+os.Getenv("PATH"))
	_, rejectErr := sup.Start(proto.AgentStartParams{
		RunID:   "r2-acp-omit-reject",
		EnvID:   "env-1",
		Backend: proto.BackendOpencode,
		Workdir: t.TempDir(),
		Model:   "corp/target-model",
	})
	if rejectErr == nil || !strings.Contains(rejectErr.Error(), "acp-model-override-failed") {
		raw, _ := json.Marshal(rejectErr)
		t.Fatalf("expected acp-model-override-failed when session/new omits model and override fails, got: %v (%s)", rejectErr, string(raw))
	}
}
