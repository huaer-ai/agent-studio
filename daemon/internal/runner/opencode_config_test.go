package runner

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

func TestBareHostOpenCodeProjectsAllProvidersMCPAndPlugins(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	content := proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"anth": {API: "anthropic-messages", BaseURL: "https://anth.example/v1", Models: []any{"claude-sonnet-4-6"}},
				"oai":  {API: "openai-responses", BaseURL: "https://oai.example/v1", Models: []any{"gpt-5-codex"}},
			},
		},
		MCPServers: map[string]proto.MCPServerSpec{
			"docs":  {Transport: "http", URL: "https://mcp.example/docs", Backends: []string{"opencode"}},
			"local": {Transport: "stdio", Command: "/bin/echo", Args: []string{"hi"}, Env: map[string]string{"FOO": "bar"}},
			"other": {Transport: "http", URL: "https://mcp.example/other", Backends: []string{"claude-code"}},
		},
		Plugins: []proto.PluginSpec{
			{Name: "npm-helper", Backend: "opencode", SourceKind: "npm"},
		},
	}
	if _, _, err := syncer.New(managed).Sync("p-oc", "d-oc", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	// Inject a materialized git plugin directory + LocalPath AFTER Sync so prune doesn't delete it.
	pluginDir := filepath.Join(managed, "plugins", "my_oc_plugin")
	if err := os.MkdirAll(pluginDir, 0o755); err != nil {
		t.Fatalf("mkdir plugin: %v", err)
	}
	// Inject a materialized git plugin LocalPath into manifest.json to verify host path rewriting.
	mfPath := filepath.Join(managed, "manifest.json")
	rawMF, err := os.ReadFile(mfPath)
	if err != nil {
		t.Fatalf("read manifest: %v", err)
	}
	var mf syncer.Manifest
	if err := json.Unmarshal(rawMF, &mf); err != nil {
		t.Fatalf("unmarshal manifest: %v", err)
	}
	mf.Plugins = append(mf.Plugins, syncer.MaterializedPlugin{
		Name:       "my-oc-plugin",
		Backend:    "opencode",
		SourceKind: "github",
		LocalPath:  "/etc/agent-studio/managed/plugins/my_oc_plugin",
		Enabled:    true,
	})
	rewritten, _ := json.Marshal(mf)
	if err := os.WriteFile(mfPath, rewritten, 0o600); err != nil {
		t.Fatalf("write manifest: %v", err)
	}

	hostGW := func() (string, string) { return "http://127.0.0.1:41234", "gw-tok-1" }
	env, err := managedEnvForBackend(managed, proto.BackendOpencode, false, "anth", "anth/claude-sonnet-4-6", hostGW, nil)
	if err != nil {
		t.Fatalf("managedEnvForBackend failed: %v", err)
	}
	rawCfg := env["OPENCODE_CONFIG_CONTENT"]
	if rawCfg == "" {
		t.Fatalf("expected OPENCODE_CONFIG_CONTENT to be set")
	}
	var cfg map[string]any
	if err := json.Unmarshal([]byte(rawCfg), &cfg); err != nil {
		t.Fatalf("invalid OPENCODE_CONFIG_CONTENT JSON: %v", err)
	}
	providers := cfg["provider"].(map[string]any)
	if _, ok := providers["anth"]; !ok {
		t.Fatalf("missing primary provider anth: %+v", providers)
	}
	if _, ok := providers["oai"]; !ok {
		t.Fatalf("missing secondary provider oai: %+v", providers)
	}
	mcpMap := cfg["mcp"].(map[string]any)
	docs := mcpMap["docs"].(map[string]any)
	if docs["url"] != "http://127.0.0.1:41234/_mcp/docs" {
		t.Fatalf("unexpected bare-host MCP url: %+v", docs)
	}
	hdrs := docs["headers"].(map[string]any)
	if hdrs["Authorization"] != "Bearer gw-tok-1" {
		t.Fatalf("missing loopback gateway auth header: %+v", hdrs)
	}
	if _, ok := mcpMap["local"]; !ok {
		t.Fatalf("missing stdio local MCP server: %+v", mcpMap)
	}
	if _, ok := mcpMap["other"]; ok {
		t.Fatalf("claude-code-only MCP server must not leak into opencode: %+v", mcpMap)
	}
	plugins := cfg["plugin"].([]any)
	foundHostPlugin := false
	foundNPM := false
	for _, p := range plugins {
		if p == pluginDir {
			foundHostPlugin = true
		}
		if p == "npm-helper" {
			foundNPM = true
		}
	}
	if !foundHostPlugin || !foundNPM {
		t.Fatalf("expected host plugin path %q and npm-helper in %+v", pluginDir, plugins)
	}

	// Verify Agy & DSH receive explicit managed config path env vars (#59).
	agyEnv, err := managedEnvForBackend(managed, proto.BackendAgy, false, "", "", hostGW, nil)
	if err != nil || agyEnv["AGENT_STUDIO_AGY_CONFIG"] != filepath.Join(managed, "backends", "agy", "config.json") {
		t.Fatalf("expected AGENT_STUDIO_AGY_CONFIG on bare host, got env=%+v err=%v", agyEnv, err)
	}
	dshEnv, err := managedEnvForBackend(managed, proto.BackendDsh, true, "", "", nil, nil)
	if err != nil || dshEnv["AGENT_STUDIO_DSH_CONFIG"] != "/etc/agent-studio/managed/backends/dsh/config.json" {
		t.Fatalf("expected AGENT_STUDIO_DSH_CONFIG in container, got env=%+v err=%v", dshEnv, err)
	}
}
