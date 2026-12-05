package runner

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

func TestBareHostCodexAndClaudeRemoteMCPUseAuthenticatedLoopbackGateway(t *testing.T) {
	tmp := t.TempDir()
	managedDir := filepath.Join(tmp, "managed")
	cleanHome := filepath.Join(tmp, "clean-home")
	_ = os.MkdirAll(cleanHome, 0o700)

	var sawAuth string
	upstreamMCP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sawAuth = r.Header.Get("Authorization")
		_, _ = w.Write([]byte("MCP_UPSTREAM_OK"))
	}))
	defer upstreamMCP.Close()

	gw := egress.NewGateway(filepath.Join(tmp, "egress.sock"))
	if err := gw.Start(); err != nil {
		t.Fatalf("start gateway: %v", err)
	}
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = gw.Close(shutCtx)
	}()

	content := proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "*", Action: "direct"}},
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"openai": {API: "openai-responses", BaseURL: "https://models.example.com/openai", Models: []any{"gpt-5-codex"}},
			},
		},
		MCPServers: map[string]proto.MCPServerSpec{
			"docs": {
				Transport:   "http",
				URL:         upstreamMCP.URL + "/docs",
				Credentials: map[string]string{"AUTHORIZATION": "AGENT_STUDIO_MCP_TOK"},
			},
		},
	}
	secrets := map[string]string{"AGENT_STUDIO_MCP_TOK": "Bearer real-upstream-mcp-secret-99"}
	gw.UpdatePolicy(egress.BuildPolicy(content, secrets))
	if _, warnings, err := syncer.New(managedDir).Sync("p-remote-mcp", "d-1", content); err != nil || len(warnings) != 0 {
		t.Fatalf("syncer failed: warnings=%v err=%v", warnings, err)
	}

	// 1. Without an active host loopback gateway, bare-host Codex & Claude MUST fail cleanly rather than pointing to 127.0.0.1:18080!
	supNoGW := NewSupervisor().WithManagedDir(managedDir)
	if _, err := supNoGW.BuildCommand(context.Background(), proto.AgentStartParams{Backend: proto.BackendCodex, Prompt: "hi"}); err == nil || !strings.Contains(err.Error(), "host-mcp-route-unavailable") {
		t.Fatalf("bare-host codex without hostGW must fail with host-mcp-route-unavailable, got: %v", err)
	}
	if _, err := supNoGW.BuildCommand(context.Background(), proto.AgentStartParams{Backend: proto.BackendClaudeCode, Prompt: "hi"}); err == nil || !strings.Contains(err.Error(), "host-mcp-route-unavailable") {
		t.Fatalf("bare-host claude without hostGW must fail with host-mcp-route-unavailable, got: %v", err)
	}

	// 2. With active host loopback gateway: bare-host Codex targets authenticated dynamic loopback URL, zero token written to disk!
	sup := NewSupervisor().WithManagedDir(managedDir).WithHostGateway(gw.HostLoopback)
	codexCmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{Backend: proto.BackendCodex, Prompt: "hi"})
	if err != nil {
		t.Fatalf("bare-host codex BuildCommand failed: %v", err)
	}
	codexHome := envValue(codexCmd.Env, "CODEX_HOME")
	gwTok := envValue(codexCmd.Env, hostGatewayTokenEnv)
	if codexHome == "" || gwTok == "" {
		t.Fatalf("expected CODEX_HOME and %s in env, got codexHome=%q tok=%q", hostGatewayTokenEnv, codexHome, gwTok)
	}
	hostCfgRaw, err := os.ReadFile(filepath.Join(codexHome, "config.toml"))
	if err != nil {
		t.Fatalf("read bare-host codex config.toml: %v", err)
	}
	if strings.Contains(string(hostCfgRaw), "127.0.0.1:18080") || strings.Contains(string(hostCfgRaw), gwTok) {
		t.Fatalf("bare-host config.toml must not contain container port 18080 or raw gateway token:\n%s", string(hostCfgRaw))
	}

	// Verify with native codex CLI and exercise the EXACT projected URL against the live authenticated loopback gateway.
	var mcpURL string
	if codexBin, lookErr := exec.LookPath("codex"); lookErr == nil {
		c := exec.Command(codexBin, "mcp", "get", "--json", "docs")
		c.Env = withEnvOverride(codexCmd.Env, "HOME", cleanHome)
		out, runErr := c.Output()
		if runErr != nil {
			t.Fatalf("codex mcp get --json docs failed under bare-host production env: %v", runErr)
		}
		var doc struct {
			Transport struct {
				URL               string `json:"url"`
				BearerTokenEnvVar string `json:"bearer_token_env_var"`
			} `json:"transport"`
		}
		if err := json.Unmarshal(out, &doc); err != nil {
			t.Fatalf("unmarshal codex mcp get: %v", err)
		}
		if doc.Transport.BearerTokenEnvVar != hostGatewayTokenEnv || !strings.HasSuffix(doc.Transport.URL, "/_mcp/docs") || strings.Contains(doc.Transport.URL, ":18080") {
			t.Fatalf("unexpected bare-host codex MCP transport: %+v", doc.Transport)
		}
		mcpURL = doc.Transport.URL
	} else {
		baseURL, _ := gw.HostLoopback()
		mcpURL = baseURL + "/_mcp/docs"
	}

	client := &http.Client{Transport: &http.Transport{Proxy: nil}}
	unauthResp, err := client.Get(mcpURL)
	if err != nil {
		t.Fatalf("unauth GET %s failed: %v", mcpURL, err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without loopback bearer token, got %d", unauthResp.StatusCode)
	}

	req, _ := http.NewRequest(http.MethodGet, mcpURL, nil)
	req.Header.Set("Authorization", "Bearer "+gwTok)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("authenticated GET %s failed: %v", mcpURL, err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "MCP_UPSTREAM_OK" || sawAuth != "Bearer real-upstream-mcp-secret-99" {
		t.Fatalf("expected 200 MCP_UPSTREAM_OK with injected upstream auth, got status=%d body=%q upstreamAuth=%q", resp.StatusCode, string(body), sawAuth)
	}

	// 3. Bare-host Claude Code remote MCP uses in-RAM --mcp-config JSON targeting the authenticated loopback URL (never :18080).
	claudeCmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{Backend: proto.BackendClaudeCode, Prompt: "hi"})
	if err != nil {
		t.Fatalf("bare-host claude BuildCommand failed: %v", err)
	}
	var mcpArg string
	for i := 0; i < len(claudeCmd.Args)-1; i++ {
		if claudeCmd.Args[i] == "--mcp-config" {
			mcpArg = claudeCmd.Args[i+1]
			break
		}
	}
	if !strings.Contains(mcpArg, mcpURL) || !strings.Contains(mcpArg, "Bearer "+gwTok) {
		t.Fatalf("expected bare-host claude --mcp-config JSON to point at authenticated %s, got %q", mcpURL, mcpArg)
	}
}

func TestUpgradedSandboxMigratesCodexConfigWithoutLosingSessions(t *testing.T) {
	tmp := t.TempDir()
	managedDir := filepath.Join(tmp, "managed")
	stateRoot := filepath.Join(tmp, "state")
	if _, _, err := syncer.New(managedDir).Sync("p-up", "d-1", proto.ProfileContent{
		MCPServers: map[string]proto.MCPServerSpec{
			"review": {Transport: "stdio", Command: "node", Args: []string{"s.mjs"}, Backends: []string{"codex"}},
		},
	}); err != nil {
		t.Fatal(err)
	}

	// Simulate a pre-upgrade sandbox state directory with existing sessions and NO config.toml symlink yet.
	agentStateDir := filepath.Join(stateRoot, "sandboxes", "ws-upgraded", "agent-state")
	sessionsDir := filepath.Join(agentStateDir, ".codex", "sessions")
	if err := os.MkdirAll(sessionsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	existingSession := filepath.Join(sessionsDir, "sess-1.jsonl")
	if err := os.WriteFile(existingSession, []byte(`{"id":"sess-1"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	sbMgr := sandbox.NewManager(managedDir, filepath.Join(tmp, "egress"), stateRoot, nil)
	sup := NewSupervisor().WithManagedDir(managedDir).WithSandboxCodexSetup(sbMgr.EnsureCodexConfig)
	cmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		EnvID:       "ws-upgraded",
		ContainerID: "cid-existing-1",
		Backend:     proto.BackendCodex,
		Prompt:      "hi",
	})
	if err != nil {
		t.Fatalf("BuildCommand on upgraded sandbox failed: %v", err)
	}
	if got, err := os.Readlink(filepath.Join(agentStateDir, ".codex", "config.toml")); err != nil || got != "/etc/agent-studio/managed/backends/codex/config.toml" {
		t.Fatalf("expected upgraded sandbox .codex/config.toml symlink, got %q (%v)", got, err)
	}
	if got, _ := os.ReadFile(existingSession); strings.TrimSpace(string(got)) != `{"id":"sess-1"}` {
		t.Fatalf("existing Codex session was lost during migration: %q", string(got))
	}
	if !strings.Contains(strings.Join(cmd.Args, " "), "CODEX_HOME="+containerCodexHome) {
		t.Fatalf("expected CODEX_HOME in container exec args, got %v", cmd.Args)
	}
}
