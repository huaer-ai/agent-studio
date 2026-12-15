package runner

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
	"github.com/deepseek-ai/agent-studio-daemon/internal/testutil"
)

func TestBareHostRunRoutesSelectedProviderViaLoopbackAndFailsClosedWithoutGateway(t *testing.T) {
	var hitA, hitZ atomic.Int32
	srvA := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hitA.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srvA.Close()
	srvZ := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-api-key") != "real-secret-z" {
			http.Error(w, "bad upstream key", http.StatusUnauthorized)
			return
		}
		hitZ.Add(1)
		_, _ = w.Write([]byte("ok-from-z"))
	}))
	defer srvZ.Close()

	dir := t.TempDir()
	managedDir := filepath.Join(dir, "managed")
	content := proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1/32", Action: "direct"}},
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"a": {API: "anthropic-messages", BaseURL: srvA.URL, APIKeyRef: "AGENT_STUDIO_A", Models: []any{"claude-haiku-4-5"}},
				"z": {API: "anthropic-messages", BaseURL: srvZ.URL, APIKeyRef: "AGENT_STUDIO_Z", Models: []any{"claude-opus-4-6"}},
			},
			BackendBindings: map[string]json.RawMessage{
				"claude-code": json.RawMessage(`{"provider":"z","model":"claude-opus-4-6","reasoningEffort":"high"}`),
			},
		},
	}
	if _, _, err := syncer.New(managedDir).Sync("prof-host", "dig-1", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}

	// 1. Bare host WITHOUT host loopback gateway MUST fail closed instead of dropping route z to CLI default account.
	supNoGW := NewSupervisor().WithManagedDir(managedDir)
	if _, err := supNoGW.Start(proto.AgentStartParams{
		RunID:   "run-host-nogw",
		EnvID:   "ws-host",
		Backend: proto.BackendClaudeCode,
		Workdir: dir,
		Model:   "z/claude-opus-4-6",
		Prompt:  "do not leak to default account",
	}); err == nil || !strings.Contains(err.Error(), "host-route-unavailable") {
		t.Fatalf("expected host-route-unavailable when bare-host has no reachable gateway, got: %v", err)
	}

	// 2. Bare host WITH live Egress Gateway loopback: asserts BOTH bare model AND reachable loopback endpoint for z.
	gw := egress.NewGateway(filepath.Join(testutil.SocketDir(t), "egress.sock"))
	if err := gw.Start(); err != nil {
		t.Fatalf("gw.Start failed: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()
	gw.UpdatePolicy(egress.BuildPolicy(content, map[string]string{
		"AGENT_STUDIO_A": "real-secret-a",
		"AGENT_STUDIO_Z": "real-secret-z",
	}))
	loopURL, loopTok := gw.HostLoopback()
	if loopURL == "" || loopTok == "" {
		t.Fatalf("expected active loopback gateway URL and token")
	}

	// Create a fake `claude` executable in PATH to inspect exact argv AND env received on bare host (ContainerID == "").
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	fakeClaude := filepath.Join(binDir, "claude")
	script := "#!/bin/sh\nprintf 'ARGS=%s\\nURL=%s\\nKEY=%s\\n' \"$*\" \"$ANTHROPIC_BASE_URL\" \"$ANTHROPIC_API_KEY\"\n"
	if err := os.WriteFile(fakeClaude, []byte(script), 0o755); err != nil {
		t.Fatalf("write fake claude: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	sup := NewSupervisor().WithManagedDir(managedDir).WithHostGateway(gw.HostLoopback)
	// Start with OMITTED model -> MUST populate from Profile's backend_bindings (z / claude-opus-4-6 / high)!
	started, err := sup.Start(proto.AgentStartParams{
		RunID:   "run-host-binding",
		EnvID:   "ws-host",
		Backend: proto.BackendClaudeCode,
		Workdir: dir,
		Prompt:  "hello host",
	})
	if err != nil {
		t.Fatalf("bare-host Start failed: %v", err)
	}
	if started.Model != "z/claude-opus-4-6" || started.ReasoningEffort != "high" {
		t.Fatalf("expected backend_bindings to populate model=z/claude-opus-4-6 effort=high, got %+v", started)
	}
	done := waitForState(t, sup, "run-host-binding", proto.RunStatusAt(1))
	if done.ExitCode == nil || *done.ExitCode != 0 {
		t.Fatalf("expected clean exit, got %+v", done)
	}
	att, unsub, err := sup.Attach("run-host-binding", 0, nil)
	if err != nil {
		t.Fatalf("Attach failed: %v", err)
	}
	if unsub != nil {
		unsub()
	}
	var outLines []string
	for _, ev := range att.Events {
		if ev.Kind == "stdout" {
			if txt, ok := ev.Data["text"].(string); ok {
				outLines = append(outLines, txt)
			}
		}
	}
	joined := strings.Join(outLines, "\n")
	if !strings.Contains(joined, "--model claude-opus-4-6") || !strings.Contains(joined, "--effort high") {
		t.Fatalf("bare-host CLI did not receive bound upstream model/effort:\n%s", joined)
	}
	if strings.Contains(joined, "z/claude-opus-4-6") {
		t.Fatalf("bare-host claude CLI must receive bare model ID, not route/model:\n%s", joined)
	}
	wantURL := loopURL + "/_llm/z"
	if !strings.Contains(joined, "URL="+wantURL) || !strings.Contains(joined, "KEY="+loopTok) {
		t.Fatalf("bare-host CLI did not receive reachable loopback endpoint %s and token:\n%s", wantURL, joined)
	}
	if strings.Contains(joined, "real-secret-z") {
		t.Fatalf("real upstream secret must NEVER enter child process env:\n%s", joined)
	}

	// Verify loopback gateway rejects unauthenticated calls and forwards authenticated calls to provider z only.
	unauthResp, err := http.Get(wantURL + "/v1/messages")
	if err != nil {
		t.Fatalf("unauth loopback call failed: %v", err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without loopback token, got %d", unauthResp.StatusCode)
	}
	req, _ := http.NewRequest(http.MethodPost, wantURL+"/v1/messages", nil)
	req.Header.Set("x-api-key", loopTok)
	authResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("auth loopback call failed: %v", err)
	}
	_ = authResp.Body.Close()
	if authResp.StatusCode != http.StatusOK || hitZ.Load() != 1 || hitA.Load() != 0 {
		t.Fatalf("expected loopback call to hit z only (status=%d hitZ=%d hitA=%d)", authResp.StatusCode, hitZ.Load(), hitA.Load())
	}
}

func TestOmittedModelUsesBackendBindingsInContainer(t *testing.T) {
	managed := t.TempDir()
	content := proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"a": {API: "anthropic-messages", BaseURL: "https://a.example/v1", Models: []any{"claude-haiku-4-5"}},
				"z": {API: "anthropic-messages", BaseURL: "https://z.example/v1", Models: []any{"claude-opus-4-6"}},
			},
			BackendBindings: map[string]json.RawMessage{
				"claude": json.RawMessage(`{"provider":"z","model":"claude-opus-4-6","reasoningEffort":"medium"}`),
			},
		},
	}
	if _, _, err := syncer.New(managed).Sync("p-bind", "d-bind", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}

	route, upstream, effective, effort, err := selectModelRoute(managed, proto.BackendClaudeCode, "", "")
	if err != nil || route != "z" || upstream != "claude-opus-4-6" || effective != "z/claude-opus-4-6" || effort != "medium" {
		t.Fatalf("expected backend_bindings fallback to z/claude-opus-4-6, got route=%q upstream=%q eff=%q effort=%q err=%v", route, upstream, effective, effort, err)
	}
	p := proto.AgentStartParams{ContainerID: "cid-bind", Workdir: "/workspace", Model: upstream, ReasoningEffort: effort, Prompt: "hi"}
	argv := resolveArgv(p, proto.BackendClaudeCode)
	cmd, err := buildCommand(context.Background(), p, proto.BackendClaudeCode, argv, managed, route, upstream, nil, nil)
	if err != nil {
		t.Fatalf("buildCommand failed: %v", err)
	}
	if !slices.Contains(cmd.Args, "ANTHROPIC_BASE_URL=http://127.0.0.1:18080/_llm/z") {
		t.Fatalf("expected bound provider z in container args, got: %v", cmd.Args)
	}
	if !slices.Contains(cmd.Args, "--model") || !slices.Contains(cmd.Args, "claude-opus-4-6") {
		t.Fatalf("expected bound upstream model passed to CLI, got: %v", cmd.Args)
	}
}

func TestActiveRunRejectsCrossProviderSwitchWithoutFakeSuccess(t *testing.T) {
	managed := t.TempDir()
	content := proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"a": {API: "anthropic-messages", BaseURL: "https://a.example/v1", Models: []any{"claude-haiku-4-5", "claude-sonnet-4-6"}},
				"z": {API: "anthropic-messages", BaseURL: "https://z.example/v1", Models: []any{"claude-opus-4-6"}},
			},
		},
	}
	if _, _, err := syncer.New(managed).Sync("p-sw", "d-sw", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}

	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) {
		return "http://127.0.0.1:19999", "tok-test"
	})
	script := `while IFS= read -r line; do echo "stdin:$line"; case "$line" in *"set_model"*) rid=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p'); printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s"}}\n' "$rid" ;; *EXIT*) exit 0 ;; esac; done`
	started, err := sup.Start(proto.AgentStartParams{
		RunID:   "run-switch-guard",
		EnvID:   "ws-sw",
		Backend: proto.BackendClaudeCode,
		Workdir: t.TempDir(),
		Model:   "a/claude-haiku-4-5",
		Argv:    []string{"/bin/sh", "-c", script},
	})
	if err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	if started.Model != "a/claude-haiku-4-5" {
		t.Fatalf("unexpected initial model: %+v", started)
	}

	// 1. Cross-provider switch (a -> z) MUST fail closed, MUST NOT mutate run.model, MUST NOT emit model_switched.
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{
		RunID: "run-switch-guard",
		Model: "z/claude-opus-4-6",
	}); err == nil || !strings.Contains(err.Error(), "provider-switch-requires-restart") {
		t.Fatalf("expected provider-switch-requires-restart on a->z switch, got: %v", err)
	}
	if got := sup.List("ws-sw").Runs[0].Model; got != "a/claude-haiku-4-5" {
		t.Fatalf("rejected cross-provider switch must not mutate active model, got %q", got)
	}
	attBefore, unsub, _ := sup.Attach("run-switch-guard", 0, nil)
	if unsub != nil {
		unsub()
	}
	for _, ev := range attBefore.Events {
		if ev.Kind == "model_switched" {
			t.Fatalf("rejected cross-provider switch must NOT record model_switched event: %+v", ev)
		}
	}

	// 2. Same-provider switch (a/claude-haiku-4-5 -> a/claude-sonnet-4-6) succeeds and sends bare model ID.
	sw, err := sup.SwitchModel(proto.AgentSwitchModelParams{
		RunID: "run-switch-guard",
		Model: "a/claude-sonnet-4-6",
	})
	if err != nil || sw.Model != "a/claude-sonnet-4-6" || sw.Seq == 0 {
		t.Fatalf("same-provider switch should succeed, got sw=%+v err=%v", sw, err)
	}

	_, _ = sup.SendInput(proto.AgentInputParams{RunID: "run-switch-guard", Text: "EXIT\n", EOF: true})
	waitForState(t, sup, "run-switch-guard", proto.RunStatusAt(1))
	attAfter, unsub2, _ := sup.Attach("run-switch-guard", 0, nil)
	if unsub2 != nil {
		unsub2()
	}
	var sawSonnet, sawOpus bool
	for _, ev := range attAfter.Events {
		if ev.Kind == "stdout" {
			txt, _ := ev.Data["text"].(string)
			if strings.Contains(txt, `"claude-sonnet-4-6"`) {
				sawSonnet = true
			}
			if strings.Contains(txt, "claude-opus-4-6") {
				sawOpus = true
			}
		}
	}
	if !sawSonnet || sawOpus {
		t.Fatalf("expected stdin to receive only same-provider claude-sonnet-4-6 (never rejected claude-opus-4-6): sawSonnet=%v sawOpus=%v", sawSonnet, sawOpus)
	}
}
