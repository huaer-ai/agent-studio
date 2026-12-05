package runner

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

func TestOneShotClosedStdinRejectsLiveSwitchWithoutFakeSuccess(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	content := proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"a": {API: "anthropic-messages", BaseURL: "https://a.example/v1", Models: []any{"claude-haiku-4-5", "claude-sonnet-4-6"}},
			},
		},
	}
	if _, _, err := syncer.New(managed).Sync("p-oneshot", "d-1", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}

	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	// Fake one-shot claude stays alive briefly while stdin was closed by prompt-in-argv launch.
	fakeClaude := filepath.Join(binDir, "claude")
	if err := os.WriteFile(fakeClaude, []byte("#!/bin/sh\nsleep 0.4\necho done\n"), 0o755); err != nil {
		t.Fatalf("write fake claude: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) {
		return "http://127.0.0.1:19999", "tok"
	})
	started, err := sup.Start(proto.AgentStartParams{
		RunID:   "run-oneshot",
		EnvID:   "ws-1",
		Backend: proto.BackendClaudeCode,
		Workdir: dir,
		Model:   "a/claude-haiku-4-5",
		Prompt:  "one-shot prompt",
	})
	if err != nil {
		t.Fatalf("Start one-shot failed: %v", err)
	}
	if started.Model != "a/claude-haiku-4-5" {
		t.Fatalf("unexpected model: %+v", started)
	}

	// Same-provider SwitchModel on one-shot closed-stdin run MUST NOT claim success or mutate run.model!
	if _, err := sup.SwitchModel(proto.AgentSwitchModelParams{
		RunID: "run-oneshot",
		Model: "a/claude-sonnet-4-6",
	}); err == nil || !strings.Contains(err.Error(), "model-switch-next-turn-only") {
		t.Fatalf("expected model-switch-next-turn-only on one-shot run, got: %v", err)
	}
	if got := sup.List("ws-1").Runs[0].Model; got != "a/claude-haiku-4-5" {
		t.Fatalf("rejected switch must not mutate run.model, got %q", got)
	}
	waitForState(t, sup, "run-oneshot", proto.RunStatusAt(1))
	att, unsub, _ := sup.Attach("run-oneshot", 0, nil)
	if unsub != nil {
		unsub()
	}
	for _, ev := range att.Events {
		if ev.Kind == "model_switched" {
			t.Fatalf("one-shot closed-stdin run must NOT emit model_switched: %+v", ev)
		}
	}
}

func TestBareHostOpencodeProjectsCustomProviderAndModelsCatalog(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	content := proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"mycorp": {
					API:     "anthropic-messages",
					BaseURL: "https://llm.mycorp.internal/v1",
					Models:  []any{map[string]any{"id": "corp-sonnet-1", "name": "Corp Sonnet 1", "contextWindow": 200000}},
				},
			},
			BackendBindings: map[string]json.RawMessage{
				"opencode": json.RawMessage(`{"provider":"mycorp","model":"corp-sonnet-1"}`),
			},
		},
	}
	if _, _, err := syncer.New(managed).Sync("p-oc", "d-oc", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}

	gw := egress.NewGateway(filepath.Join(dir, "egress.sock"))
	if err := gw.Start(); err != nil {
		t.Fatalf("gw.Start failed: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()
	loopURL, loopTok := gw.HostLoopback()

	env, err := managedEnvForBackend(managed, proto.BackendOpencode, false, "mycorp", "mycorp/corp-sonnet-1", gw.HostLoopback, nil)
	if err != nil {
		t.Fatalf("managedEnvForBackend failed: %v", err)
	}
	rawCfg := env["OPENCODE_CONFIG_CONTENT"]
	if rawCfg == "" {
		t.Fatalf("expected OPENCODE_CONFIG_CONTENT for bare-host opencode")
	}
	var doc map[string]any
	if err := json.Unmarshal([]byte(rawCfg), &doc); err != nil {
		t.Fatalf("invalid OPENCODE_CONFIG_CONTENT JSON: %v (%s)", err, rawCfg)
	}
	if doc["model"] != "mycorp/corp-sonnet-1" {
		t.Fatalf("expected top-level model=mycorp/corp-sonnet-1, got %v", doc["model"])
	}
	provs, _ := doc["provider"].(map[string]any)
	mycorp, _ := provs["mycorp"].(map[string]any)
	if mycorp["npm"] != "@ai-sdk/anthropic" {
		t.Fatalf("expected npm adapter @ai-sdk/anthropic, got %v", mycorp["npm"])
	}
	opts, _ := mycorp["options"].(map[string]any)
	if opts["baseURL"] != loopURL+"/_llm/mycorp" || opts["apiKey"] != loopTok {
		t.Fatalf("unexpected opencode provider options: %+v", opts)
	}
	modelsMap, _ := mycorp["models"].(map[string]any)
	if _, ok := modelsMap["corp-sonnet-1"]; !ok {
		t.Fatalf("expected custom model corp-sonnet-1 projected in provider.models, got: %s", rawCfg)
	}

	// If real opencode binary is installed in this environment, verify with clean XDG dirs that it resolves the custom alias!
	if home, herr := os.UserHomeDir(); herr == nil {
		realBin := filepath.Join(home, ".opencode", "bin", "opencode")
		if fi, serr := os.Stat(realBin); serr == nil && !fi.IsDir() {
			clean := t.TempDir()
			cmd := exec.Command(realBin, "models", "mycorp", "--pure")
			cmd.Env = append(os.Environ(),
				"XDG_CONFIG_HOME="+filepath.Join(clean, "cfg"),
				"XDG_DATA_HOME="+filepath.Join(clean, "data"),
				"XDG_CACHE_HOME="+filepath.Join(clean, "cache"),
				"OPENCODE_CONFIG_CONTENT="+rawCfg,
			)
			out, err := cmd.CombinedOutput()
			if err != nil || !strings.Contains(string(out), "mycorp/corp-sonnet-1") {
				t.Fatalf("real opencode failed to resolve custom provider/model: err=%v out=%s", err, string(out))
			}
		}
	}
}

func TestNoPromptInteractiveStartupDeliversBoundModelToCodexAgyOpencode(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	content := proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"oa":     {API: "openai-responses", BaseURL: "https://oa.example/v1", Models: []any{"gpt-4.1"}},
				"oz":     {API: "openai-responses", BaseURL: "https://oz.example/v1", Models: []any{"gpt-5.4"}},
				"gz":     {API: "google-generative-ai", BaseURL: "https://gz.example/v1", Models: []any{"gemini-2.5-pro"}},
				"mycorp": {API: "anthropic-messages", BaseURL: "https://mycorp.example/v1", Models: []any{"corp-sonnet-1"}},
			},
			BackendBindings: map[string]json.RawMessage{
				"codex":    json.RawMessage(`{"provider":"oz","model":"gpt-5.4","reasoningEffort":"high"}`),
				"agy":      json.RawMessage(`{"provider":"gz","model":"gemini-2.5-pro","reasoningEffort":"medium"}`),
				"opencode": json.RawMessage(`{"provider":"mycorp","model":"corp-sonnet-1"}`),
			},
		},
	}
	if _, _, err := syncer.New(managed).Sync("p-inter", "d-inter", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}

	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	shim := "#!/bin/sh\nprintf 'ARGV=%s\\nOPENAI=%s\\nGEMINI=%s\\nOC=%s\\n' \"$*\" \"$OPENAI_BASE_URL\" \"$GEMINI_API_BASE_URL\" \"$OPENCODE_CONFIG_CONTENT\"\n"
	for _, name := range []string{"codex", "agy", "opencode"} {
		if err := os.WriteFile(filepath.Join(binDir, name), []byte(shim), 0o755); err != nil {
			t.Fatalf("write shim %s: %v", name, err)
		}
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	const loopBase = "http://127.0.0.1:29999"
	sup := NewSupervisor().WithManagedDir(managed).WithHostGateway(func() (string, string) {
		return loopBase, "tok-inter"
	})

	runAndRead := func(runID string, backend proto.BackendName) (proto.AgentRunSummary, string) {
		started, err := sup.Start(proto.AgentStartParams{
			RunID:   runID,
			EnvID:   "ws-inter",
			Backend: backend,
			Workdir: dir,
			// Production no-prompt, no-argv interactive dispatch!
		})
		if err != nil {
			t.Fatalf("Start %s failed: %v", backend, err)
		}
		waitForState(t, sup, runID, proto.RunStatusAt(1))
		att, unsub, _ := sup.Attach(runID, 0, nil)
		if unsub != nil {
			unsub()
		}
		var lines []string
		for _, ev := range att.Events {
			if ev.Kind == "stdout" {
				if txt, ok := ev.Data["text"].(string); ok {
					lines = append(lines, txt)
				}
			}
		}
		return started, strings.Join(lines, "\n")
	}

	// 1. Codex interactive app-server receives -c model="gpt-5.4" -c model_reasoning_effort="high" + oz endpoint.
	cSum, cOut := runAndRead("run-codex-np", proto.BackendCodex)
	if cSum.Model != "oz/gpt-5.4" || !strings.Contains(cOut, `app-server -c model="gpt-5.4" -c model_reasoning_effort="high"`) || !strings.Contains(cOut, "OPENAI="+loopBase+"/_llm/oz") {
		t.Fatalf("codex no-prompt start missed binding: sum=%+v out=\n%s", cSum, cOut)
	}

	// 2. Agy interactive stream-json receives --model gemini-2.5-pro --effort medium + gz endpoint.
	aSum, aOut := runAndRead("run-agy-np", proto.BackendAgy)
	if aSum.Model != "gz/gemini-2.5-pro" || !strings.Contains(aOut, "--input-format stream-json --model gemini-2.5-pro --effort medium") || !strings.Contains(aOut, "GEMINI="+loopBase+"/_llm/gz") {
		t.Fatalf("agy no-prompt start missed binding: sum=%+v out=\n%s", aSum, aOut)
	}

	// 3. OpenCode interactive acp receives OPENCODE_CONFIG_CONTENT with default model + custom provider catalog.
	oSum, oOut := runAndRead("run-oc-np", proto.BackendOpencode)
	if oSum.Model != "mycorp/corp-sonnet-1" || !strings.Contains(oOut, "ARGV=acp") || !strings.Contains(oOut, `"model":"mycorp/corp-sonnet-1"`) || !strings.Contains(oOut, `"npm":"@ai-sdk/anthropic"`) || !strings.Contains(oOut, `"corp-sonnet-1"`) {
		t.Fatalf("opencode no-prompt start missed binding/custom provider: sum=%+v out=\n%s", oSum, oOut)
	}
}
