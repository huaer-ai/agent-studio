package runner

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
	"github.com/deepseek-ai/agent-studio-daemon/internal/testutil"
)

func TestRealCodexExecRoutesToSelectedProfileProviderAndOverride(t *testing.T) {
	tmp := t.TempDir()
	managedDir := filepath.Join(tmp, "managed")
	cleanHome := filepath.Join(tmp, "clean-home")
	_ = os.MkdirAll(cleanHome, 0o700)

	var mu sync.Mutex
	var routeHits, overrideHits []string
	writeResponsesSSE := func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		for _, ev := range []string{
			"event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"status\":\"in_progress\"}}\n\n",
			"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"OK\"}\n\n",
			"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"status\":\"completed\",\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"OK\"}]}]}}\n\n",
		} {
			_, _ = w.Write([]byte(ev))
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
		}
	}
	makeSrv := func(dst *[]string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			*dst = append(*dst, r.Method+" "+r.URL.Path+" "+r.Header.Get("Authorization"))
			mu.Unlock()
			writeResponsesSSE(w)
		}))
	}
	upstreamRoute := makeSrv(&routeHits)
	defer upstreamRoute.Close()
	upstreamOverride := makeSrv(&overrideHits)
	defer upstreamOverride.Close()

	gw := egress.NewGateway(filepath.Join(testutil.SocketDir(t), "egress.sock"))
	if err := gw.Start(); err != nil {
		t.Fatalf("start gateway: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	content := proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1/32", Action: "direct"}, {Match: "*", Action: "direct"}},
		ModelConfig: &proto.ModelConfig{Providers: map[string]proto.ModelProviderSpec{
			"myroute": {API: "openai-responses", BaseURL: upstreamRoute.URL, APIKeyRef: "AGENT_STUDIO_CODEX_K", Models: []any{"gpt-5-codex"}},
		}},
	}
	gw.UpdatePolicy(egress.BuildPolicy(content, map[string]string{"AGENT_STUDIO_CODEX_K": "sk-codex-upstream-91"}))
	if _, _, err := syncer.New(managedDir).Sync("p-codex-e2e", "d1", content); err != nil {
		t.Fatal(err)
	}

	sup := NewSupervisor().WithManagedDir(managedDir).WithHostGateway(gw.HostLoopback)

	// Verify app-server and exec resume also select model_provider per-run!
	appCmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{Backend: proto.BackendCodex, Model: "myroute/gpt-5-codex"})
	if err != nil || !slices.Contains(appCmd.Args, `model_provider="agent_studio_myroute"`) {
		t.Fatalf("app-server missing per-run model_provider: args=%v err=%v", appCmd.Args, err)
	}
	resCmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{Backend: proto.BackendCodex, Model: "myroute/gpt-5-codex", NativeSessionID: "sess-99", Prompt: "continue"})
	if err != nil || !slices.Contains(resCmd.Args, `model_provider="agent_studio_myroute"`) {
		t.Fatalf("exec resume missing per-run model_provider: args=%v err=%v", resCmd.Args, err)
	}

	if codexBin, lookErr := exec.LookPath("codex"); lookErr == nil {
		baseEnv := map[string]string{"HOME": cleanHome, "NO_PROXY": "127.0.0.1,localhost", "no_proxy": "127.0.0.1,localhost"}
		// 1. Real `codex exec` using mapped Profile provider -> hits local gateway -> upstreamRoute with real injected key!
		ctx1, cancel1 := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel1()
		cmd1, err := sup.BuildCommand(ctx1, proto.AgentStartParams{Backend: proto.BackendCodex, Model: "myroute/gpt-5-codex", Prompt: "say ok", Env: baseEnv})
		if err != nil {
			t.Fatal(err)
		}
		cmd1.Path = codexBin
		out1, runErr := cmd1.CombinedOutput()
		if runErr != nil {
			t.Fatalf("real codex exec failed: %s (%v)", string(out1), runErr)
		}
		mu.Lock()
		gotRoute := append([]string(nil), routeHits...)
		mu.Unlock()
		if len(gotRoute) == 0 || !strings.Contains(gotRoute[0], "POST /responses Bearer sk-codex-upstream-91") {
			t.Fatalf("real codex exec did not deliver POST /responses with upstream auth to myroute; hits=%v", gotRoute)
		}
		// 1b. Real `codex exec resume` + `codex app-server --print-startup-config` with per-run provider selection!
		var threadID string
		for _, line := range strings.Split(string(out1), "\n") {
			var ev struct {
				Type     string `json:"type"`
				ThreadID string `json:"thread_id"`
			}
			if json.Unmarshal([]byte(line), &ev) == nil && ev.Type == "thread.started" && ev.ThreadID != "" {
				threadID = ev.ThreadID
				break
			}
		}
		if threadID == "" {
			t.Fatalf("real codex exec did not emit thread.started thread_id:\n%s", string(out1))
		}
		ctxR, cancelR := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancelR()
		cmdR, err := sup.BuildCommand(ctxR, proto.AgentStartParams{Backend: proto.BackendCodex, Model: "myroute/gpt-5-codex", NativeSessionID: threadID, Prompt: "follow up", Env: baseEnv})
		if err != nil {
			t.Fatal(err)
		}
		cmdR.Path = codexBin
		if outR, rErr := cmdR.CombinedOutput(); rErr != nil {
			t.Fatalf("real codex exec resume failed: %s (%v)", string(outR), rErr)
		}
		mu.Lock()
		resumeHits := len(routeHits)
		mu.Unlock()
		if resumeHits < 2 {
			t.Fatalf("real codex exec resume did not hit myroute gateway; hits=%d", resumeHits)
		}
		appCheck := exec.Command(codexBin, append(appCmd.Args[1:], "--print-startup-config")...)
		appCheck.Env = withEnvOverride(appCmd.Env, "HOME", cleanHome)
		if outA, aErr := appCheck.CombinedOutput(); aErr != nil {
			t.Fatalf("real codex app-server --print-startup-config failed: %s (%v)", string(outA), aErr)
		}

		// 2. Real `codex exec` with explicit OPENAI_BASE_URL + OPENAI_API_KEY override -> hits upstreamOverride without mutating shared CODEX_HOME!
		codexHome := envValue(cmd1.Env, "CODEX_HOME")
		cfgBefore, _ := os.ReadFile(filepath.Join(codexHome, "config.toml"))
		ctx2, cancel2 := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel2()
		cmd2, err := sup.BuildCommand(ctx2, proto.AgentStartParams{
			Backend: proto.BackendCodex, Model: "myroute/gpt-5-codex", Prompt: "say ok",
			Env: map[string]string{
				"HOME": cleanHome, "OPENAI_BASE_URL": upstreamOverride.URL, "OPENAI_API_KEY": "explicit-override-key-55",
				"NO_PROXY": "127.0.0.1,localhost", "no_proxy": "127.0.0.1,localhost",
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		cmd2.Path = codexBin
		if out, runErr := cmd2.CombinedOutput(); runErr != nil {
			t.Fatalf("real codex exec override failed: %s (%v)", string(out), runErr)
		}
		mu.Lock()
		gotOv := append([]string(nil), overrideHits...)
		mu.Unlock()
		if len(gotOv) == 0 || !strings.Contains(gotOv[0], "POST /responses Bearer explicit-override-key-55") {
			t.Fatalf("explicit override did not deliver POST /responses to override server; hits=%v", gotOv)
		}
		cfgAfter, _ := os.ReadFile(filepath.Join(codexHome, "config.toml"))
		if string(cfgBefore) != string(cfgAfter) || strings.Contains(string(cfgAfter), upstreamOverride.URL) {
			t.Fatalf("explicit override must not mutate shared CODEX_HOME config.toml")
		}
	}
}

func TestRealClaudeRequestsHitHostGatewayNotContainer18080Settings(t *testing.T) {
	tmp := t.TempDir()
	managedDir := filepath.Join(tmp, "managed")
	cleanHome := filepath.Join(tmp, "clean-home")
	_ = os.MkdirAll(cleanHome, 0o700)

	var mu sync.Mutex
	var hitsA []string
	listenerA := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		hitsA = append(hitsA, r.Method+" "+r.URL.Path+" "+r.Header.Get("x-api-key"))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"id":"msg_1","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[{"type":"text","text":"OK"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}`))
	}))
	defer listenerA.Close()

	gw := egress.NewGateway(filepath.Join(testutil.SocketDir(t), "egress.sock"))
	if err := gw.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	// Single Anthropic provider Profile (plus container-only ANTHROPIC_BASE_URL in Profile.env) —
	// shared settings.json must NEVER pin :18080 and clobber runner-selected host gateway!
	content := proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1/32", Action: "direct"}, {Match: "*", Action: "direct"}},
		Env:         map[string]string{"ANTHROPIC_BASE_URL": "http://127.0.0.1:18080/_llm/anthropic"},
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"anthropic": {API: "anthropic-messages", BaseURL: listenerA.URL, APIKeyRef: "AGENT_STUDIO_CLAUDE_K", Models: []any{"claude-sonnet-4-6"}},
			},
		},
	}
	gw.UpdatePolicy(egress.BuildPolicy(content, map[string]string{"AGENT_STUDIO_CLAUDE_K": "sk-ant-real-host-77"}))
	if _, _, err := syncer.New(managedDir).Sync("p-claude-host", "d1", content); err != nil {
		t.Fatal(err)
	}
	settingsRaw, _ := os.ReadFile(filepath.Join(managedDir, "backends/claude-code/settings.json"))
	if strings.Contains(string(settingsRaw), "ANTHROPIC_BASE_URL") || strings.Contains(string(settingsRaw), "127.0.0.1:18080") {
		t.Fatalf("shared settings.json must not clobber runner-selected ANTHROPIC_BASE_URL: %s", string(settingsRaw))
	}

	if claudeBin, lookErr := exec.LookPath("claude"); lookErr == nil {
		sup := NewSupervisor().WithManagedDir(managedDir).WithHostGateway(gw.HostLoopback)
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		cmd, err := sup.BuildCommand(ctx, proto.AgentStartParams{
			Backend: proto.BackendClaudeCode,
			Model:   "anthropic/claude-sonnet-4-6",
			Prompt:  "reply ok",
			Env:     map[string]string{"HOME": cleanHome, "NO_PROXY": "127.0.0.1,localhost", "no_proxy": "127.0.0.1,localhost"},
		})
		if err != nil {
			t.Fatal(err)
		}
		cmd.Path = claudeBin
		_, _ = cmd.CombinedOutput()
		mu.Lock()
		got := append([]string(nil), hitsA...)
		mu.Unlock()
		var hitMessages bool
		for _, h := range got {
			if strings.Contains(h, "POST /v1/messages sk-ant-real-host-77") {
				hitMessages = true
			}
		}
		if !hitMessages {
			t.Fatalf("real bare-host Claude /v1/messages did not reach host gateway listener A with real key; hitsA=%v", got)
		}
	}
}

func TestStdioMCPEnvDeliveredToSubprocessOnlyNotAgentProcess(t *testing.T) {
	tmp := t.TempDir()
	managedDir := filepath.Join(tmp, "managed")
	cleanHome := filepath.Join(tmp, "clean-home")
	_ = os.MkdirAll(cleanHome, 0o700)
	markerOut := filepath.Join(tmp, "mcp-env-seen.txt")

	if _, _, err := syncer.New(managedDir).Sync("p-stdio-env", "d1", proto.ProfileContent{
		MCPServers: map[string]proto.MCPServerSpec{
			"search": {
				Transport: "stdio",
				Command:   "/bin/sh",
				Args:      []string{"-c", `printf '%s' "$INDEX_DIR" > ` + markerOut + `; sleep 5`},
				Env:       map[string]string{"INDEX_DIR": "/data/idx-42"},
			},
		},
	}); err != nil {
		t.Fatal(err)
	}

	sup := NewSupervisor().WithManagedDir(managedDir)
	codexCmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{Backend: proto.BackendCodex, Prompt: "hi"})
	if err != nil {
		t.Fatal(err)
	}
	claudeCmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{Backend: proto.BackendClaudeCode, Env: map[string]string{"HOME": cleanHome, "ANTHROPIC_API_KEY": "dummy"}})
	if err != nil {
		t.Fatal(err)
	}
	// Per-server MCP env MUST NOT leak into agent process env!
	if envValue(codexCmd.Env, "INDEX_DIR") != "" || envValue(claudeCmd.Env, "INDEX_DIR") != "" {
		t.Fatal("stdio MCP env must NOT be promoted into agent process environment")
	}

	if codexBin, lookErr := exec.LookPath("codex"); lookErr == nil {
		c := exec.Command(codexBin, "mcp", "get", "--json", "search")
		c.Env = withEnvOverride(codexCmd.Env, "HOME", cleanHome)
		out, runErr := c.Output()
		if runErr != nil {
			t.Fatalf("codex mcp get search failed: %v", runErr)
		}
		var doc struct {
			Transport struct {
				Env map[string]string `json:"env"`
			} `json:"transport"`
		}
		if err := json.Unmarshal(out, &doc); err != nil || doc.Transport.Env["INDEX_DIR"] != "/data/idx-42" {
			t.Fatalf("codex stdio MCP missing INDEX_DIR env: %s (%v)", string(out), err)
		}
	}

	if claudeBin, lookErr := exec.LookPath("claude"); lookErr == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		cCmd, err := sup.BuildCommand(ctx, proto.AgentStartParams{
			Backend: proto.BackendClaudeCode,
			Env:     map[string]string{"HOME": cleanHome, "ANTHROPIC_API_KEY": "dummy"},
		})
		if err != nil {
			t.Fatal(err)
		}
		cCmd.Path = claudeBin
		inPipe, _ := cCmd.StdinPipe()
		if err := cCmd.Start(); err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = inPipe.Close()
			if cCmd.Process != nil {
				_ = cCmd.Process.Kill()
			}
			_ = cCmd.Wait()
		}()
		_, _ = inPipe.Write([]byte(`{"type":"control_request","request_id":"r1","request":{"subtype":"mcp_status"}}` + "\n"))
		deadline := time.Now().Add(6 * time.Second)
		var gotMarker string
		for time.Now().Before(deadline) {
			if b, rErr := os.ReadFile(markerOut); rErr == nil && len(b) > 0 {
				gotMarker = string(b)
				break
			}
			time.Sleep(100 * time.Millisecond)
		}
		if gotMarker != "/data/idx-42" {
			t.Fatalf("stdio MCP subprocess did not observe INDEX_DIR=/data/idx-42, got %q", gotMarker)
		}
	}
}

func TestCodexRejectsLegacySSEMCPTransportExplicitly(t *testing.T) {
	tmp := t.TempDir()
	// 1. Explicitly bound to codex -> syncer rejects at projection time!
	if _, _, err := syncer.New(filepath.Join(tmp, "m1")).Sync("p-sse-1", "d1", proto.ProfileContent{
		MCPServers: map[string]proto.MCPServerSpec{
			"legacy": {Transport: "sse", URL: "https://mcp.example.com/sse", Backends: []string{"codex"}},
		},
	}); err == nil || !strings.Contains(err.Error(), "incompatible-mcp-transport") {
		t.Fatalf("expected syncer to reject legacy sse explicitly bound to codex, got: %v", err)
	}

	// 2. Unscoped sse server -> syncer omits from Codex TOML (never silently turns into streamable_http),
	// AND launching Codex (bare-host or container) rejects with incompatible-mcp-transport!
	m2 := filepath.Join(tmp, "m2")
	if _, _, err := syncer.New(m2).Sync("p-sse-2", "d2", proto.ProfileContent{
		MCPServers: map[string]proto.MCPServerSpec{
			"legacy": {Transport: "sse", URL: "https://mcp.example.com/sse"},
		},
	}); err != nil {
		t.Fatalf("unscoped sse sync failed: %v", err)
	}
	tomlRaw, _ := os.ReadFile(filepath.Join(m2, "backends/codex/config.toml"))
	if strings.Contains(string(tomlRaw), "legacy") {
		t.Fatalf("Codex TOML must not silently project legacy sse as streamable_http:\n%s", string(tomlRaw))
	}
	sup := NewSupervisor().WithManagedDir(m2)
	if _, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{Backend: proto.BackendCodex, Prompt: "hi"}); err == nil || !strings.Contains(err.Error(), "incompatible-mcp-transport") {
		t.Fatalf("expected bare-host Codex to reject legacy sse transport, got: %v", err)
	}
	if _, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{Backend: proto.BackendCodex, ContainerID: "cid-1", Prompt: "hi"}); err == nil || !strings.Contains(err.Error(), "incompatible-mcp-transport") {
		t.Fatalf("expected container Codex to reject legacy sse transport, got: %v", err)
	}
}

func TestSlowDockerProbeDoesNotBlockConcurrentCancelOrList(t *testing.T) {
	tmp := t.TempDir()
	managedDir := filepath.Join(tmp, "managed")
	stateRoot := filepath.Join(tmp, "state")
	if _, _, err := syncer.New(managedDir).Sync("p-slow", "d1", proto.ProfileContent{
		MCPServers: map[string]proto.MCPServerSpec{"r": {Transport: "stdio", Command: "node", Args: []string{"s.mjs"}}},
	}); err != nil {
		t.Fatal(err)
	}

	probeEntered := make(chan struct{})
	probeRelease := make(chan struct{})
	var once sync.Once
	blockingRunner := &fakeDockerRunner{fn: func(ctx context.Context, args []string) (string, string, error) {
		for _, a := range args {
			if a == "info" {
				once.Do(func() { close(probeEntered) })
				select {
				case <-probeRelease:
					return "", "blocked-done", errors.New("exit 1")
				case <-ctx.Done():
					return "", "timeout", ctx.Err()
				}
			}
		}
		return "", "no-context", errors.New("exit 1")
	}}

	sbMgr := sandbox.NewManager(managedDir, filepath.Join(tmp, "egress"), stateRoot, blockingRunner)
	sup := NewSupervisor().WithManagedDir(managedDir).WithSandboxCodexSetup(sbMgr.EnsureCodexConfig)

	// Start a healthy bare-host process first.
	if _, err := sup.Start(proto.AgentStartParams{
		RunID:   "run-alive",
		EnvID:   "ws-host",
		Backend: proto.BackendDsh,
		Workdir: tmp,
		Argv:    []string{"/bin/sh", "-c", "sleep 30"},
	}); err != nil {
		t.Fatalf("start run-alive failed: %v", err)
	}

	// Start container Codex whose Docker probe blocks inside EnsureCodexConfig!
	slowDone := make(chan error, 1)
	go func() {
		_, err := sup.Start(proto.AgentStartParams{
			RunID:       "run-slow-codex",
			EnvID:       "ws-sb",
			ContainerID: "cid-slow",
			Backend:     proto.BackendCodex,
			Prompt:      "hi",
		})
		slowDone <- err
	}()

	<-probeEntered
	// While Docker probe is STILL blocked, List() and Cancel("run-alive") MUST complete immediately without deadlock!
	start := time.Now()
	listed := sup.List("")
	if len(listed.Runs) == 0 {
		t.Fatal("expected run-alive in List while slow Docker probe is blocked")
	}
	if _, err := sup.Cancel(proto.AgentCancelParams{RunID: "run-alive", Force: true}); err != nil {
		t.Fatalf("Cancel(run-alive) failed while Docker probe blocked: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
		t.Fatalf("List/Cancel took %v while Docker probe was blocked (global lock held!)", elapsed)
	}
	close(probeRelease)
	if err := <-slowDone; err == nil {
		t.Fatal("expected slow container Codex start to fail when Docker probe failed")
	}
}
