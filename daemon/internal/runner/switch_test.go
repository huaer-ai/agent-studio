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

func TestLiveSwitchRequiresBackendConfirmationAndPreservesStateOnRejection(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	content := proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"mycorp": {API: "anthropic-messages", BaseURL: "https://mycorp.example/v1", Models: []any{"corp-sonnet-1", "corp-opus-1"}},
			},
			BackendBindings: map[string]json.RawMessage{
				"opencode": json.RawMessage(`{"provider":"mycorp","model":"corp-sonnet-1"}`),
			},
		},
	}
	if _, _, err := syncer.New(managed).Sync("p-sw", "d-sw", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	fakeOC := `#!/bin/sh
if [ "$FAKE_OC_MODE" != "no_session" ]; then
  printf '{"jsonrpc":"2.0","id":"init-1","result":{"sessionId":"ses_live_1"}}\n'
fi
IFS= read -r line || exit 0
case "$FAKE_OC_MODE" in
  reject)
    printf '{"jsonrpc":"2.0","id":"sw-1","error":{"code":-32602,"message":"Invalid params"}}\n'
    ;;
  accept)
    case "$line" in
      *'"method":"session/set_model"'*)
        case "$line" in
          *'"sessionId":"ses_live_1"'*)
            case "$line" in
              *'"modelId":"mycorp/corp-opus-1"'*)
                printf '{"jsonrpc":"2.0","id":"sw-1","result":{}}\n'
                ;;
              *)
                printf '{"jsonrpc":"2.0","id":"sw-1","error":{"code":-32602,"message":"missing modelId"}}\n'
                ;;
            esac
            ;;
          *)
            printf '{"jsonrpc":"2.0","id":"sw-1","error":{"code":-32602,"message":"missing sessionId"}}\n'
            ;;
        esac
        ;;
      *)
        printf '{"jsonrpc":"2.0","id":"sw-1","error":{"code":-32601,"message":"unexpected method"}}\n'
        ;;
    esac
    ;;
  silent|no_session)
    sleep 1
    ;;
esac
sleep 0.3
`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(fakeOC), 0o755); err != nil {
		t.Fatalf("write fake opencode: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) {
		return "http://127.0.0.1:29998", "tok-sw"
	})
	sup.switchTimeout = 150 * time.Millisecond

	waitSession := func(runID string) {
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			for _, r := range sup.List("ws-sw").Runs {
				if r.RunID == runID && r.NativeSessionID != "" {
					return
				}
			}
			time.Sleep(15 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for nativeSessionID on %s", runID)
	}
	hasSwitchedEvent := func(runID string) bool {
		att, unsub, _ := sup.Attach(runID, 0, nil)
		if unsub != nil {
			unsub()
		}
		for _, ev := range att.Events {
			if ev.Kind == "model_switched" {
				return true
			}
		}
		return false
	}
	runModel := func(runID string) string {
		for _, r := range sup.List("ws-sw").Runs {
			if r.RunID == runID {
				return r.Model
			}
		}
		return ""
	}

	// 1. Explicit backend rejection (-32602): error returned, old model preserved, ZERO model_switched event.
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-sw-reject", EnvID: "ws-sw", Backend: proto.BackendOpencode, Workdir: dir,
		Env: map[string]string{"FAKE_OC_MODE": "reject"},
	}); err != nil {
		t.Fatalf("Start reject failed: %v", err)
	}
	waitSession("run-sw-reject")
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-sw-reject", Model: "mycorp/corp-opus-1"}); err == nil || !strings.Contains(err.Error(), "model-switch-rejected") || !strings.Contains(err.Error(), "-32602") {
		t.Fatalf("expected model-switch-rejected with -32602, got: %v", err)
	}
	if got := runModel("run-sw-reject"); got != "mycorp/corp-sonnet-1" {
		t.Fatalf("rejected switch mutated run.model to %q", got)
	}
	if hasSwitchedEvent("run-sw-reject") {
		t.Fatalf("rejected switch must NOT emit model_switched")
	}
	_, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-sw-reject", Force: true})

	// 2. Missing sessionId or silent timeout: returns model-switch-next-turn-only, preserves old model, ZERO model_switched.
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-sw-nosess", EnvID: "ws-sw", Backend: proto.BackendOpencode, Workdir: dir,
		Env: map[string]string{"FAKE_OC_MODE": "no_session"},
	}); err != nil {
		t.Fatalf("Start no_session failed: %v", err)
	}
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-sw-nosess", Model: "mycorp/corp-opus-1"}); err == nil || !strings.Contains(err.Error(), "model-switch-next-turn-only") {
		t.Fatalf("expected model-switch-next-turn-only without sessionId, got: %v", err)
	}
	if runModel("run-sw-nosess") != "mycorp/corp-sonnet-1" || hasSwitchedEvent("run-sw-nosess") {
		t.Fatalf("no-session switch must not mutate state or emit model_switched")
	}
	_, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-sw-nosess", Force: true})

	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-sw-silent", EnvID: "ws-sw", Backend: proto.BackendOpencode, Workdir: dir,
		Env: map[string]string{"FAKE_OC_MODE": "silent"},
	}); err != nil {
		t.Fatalf("Start silent failed: %v", err)
	}
	waitSession("run-sw-silent")
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-sw-silent", Model: "mycorp/corp-opus-1"}); err == nil || !strings.Contains(err.Error(), "model-switch-next-turn-only") {
		t.Fatalf("expected model-switch-next-turn-only on unconfirmed timeout, got: %v", err)
	}
	if runModel("run-sw-silent") != "mycorp/corp-sonnet-1" || hasSwitchedEvent("run-sw-silent") {
		t.Fatalf("unconfirmed switch must not mutate state or emit model_switched")
	}
	_, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-sw-silent", Force: true})

	// 3. Confirmed ACP session/set_model (sessionId + modelId validated): updates model and emits model_switched.
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-sw-ok", EnvID: "ws-sw", Backend: proto.BackendOpencode, Workdir: dir,
		Env: map[string]string{"FAKE_OC_MODE": "accept"},
	}); err != nil {
		t.Fatalf("Start accept failed: %v", err)
	}
	waitSession("run-sw-ok")
	swRes, err := sup.SwitchModel(proto.AgentSwitchModelParams{RunID: "run-sw-ok", Model: "mycorp/corp-opus-1"})
	if err != nil || swRes.Model != "mycorp/corp-opus-1" {
		t.Fatalf("expected confirmed live switch to succeed, got res=%+v err=%v", swRes, err)
	}
	if runModel("run-sw-ok") != "mycorp/corp-opus-1" || !hasSwitchedEvent("run-sw-ok") {
		t.Fatalf("confirmed switch must update run.model and emit model_switched")
	}
	_, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-sw-ok", Force: true})
}
