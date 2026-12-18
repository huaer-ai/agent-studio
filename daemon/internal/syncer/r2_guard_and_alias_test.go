package syncer

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestR2SyncerSSRFGuardCoversInetAtonCGNATAndGitHubGitLab(t *testing.T) {
	managedDir := filepath.Join(t.TempDir(), "managed")
	s := New(managedDir)

	rejected := []proto.PluginSpec{
		// git: inet_aton + CGNAT + RFC1918 + loopback + metadata
		{Name: "g-hex", SourceKind: "git", Source: "https://0xa9fea9fe/org/repo.git"},
		{Name: "g-dec", SourceKind: "git", Source: "https://2130706433/org/repo.git"},
		{Name: "g-short", SourceKind: "git", Source: "https://127.1/org/repo.git"},
		{Name: "g-octal", SourceKind: "git", Source: "https://0177.0.0.1/org/repo.git"},
		{Name: "g-cgnat", SourceKind: "git", Source: "https://100.64.0.1/org/repo.git"},
		{Name: "g-zero", SourceKind: "git", Source: "https://0/org/repo.git"},
		// github: loopback, metadata, RFC1918, CGNAT, inet_aton
		{Name: "gh-loop", SourceKind: "github", Host: "127.0.0.1", Repo: "org/repo"},
		{Name: "gh-localhost", SourceKind: "github", Host: "localhost", Repo: "org/repo"},
		{Name: "gh-meta", SourceKind: "github", Host: "169.254.169.254", Repo: "org/repo"},
		{Name: "gh-rfc1918", SourceKind: "github", Host: "10.0.0.5", Repo: "org/repo"},
		{Name: "gh-hex", SourceKind: "github", Source: "https://0xa9fea9fe/org/repo.git"},
		// gitlab: loopback, metadata, inet_aton blocked
		{Name: "gl-loop", SourceKind: "gitlab", Host: "127.0.0.1", Repo: "org/repo"},
		{Name: "gl-localhost", SourceKind: "gitlab", Host: "sub.localhost", Repo: "org/repo"},
		{Name: "gl-meta", SourceKind: "gitlab", Host: "169.254.169.254", Repo: "org/repo"},
		{Name: "gl-hex", SourceKind: "gitlab", Source: "https://0x7f000001/org/repo.git"},
	}
	for _, pl := range rejected {
		if _, err := s.SyncDetailed(context.Background(), "p-ssrf", "d-1", proto.ProfileContent{Plugins: []proto.PluginSpec{pl}}, nil); err == nil {
			t.Fatalf("expected SSRF rejection for plugin %+v", pl)
		}
	}

	// Self-hosted corporate GitLab on RFC1918 IP or internal hostname MUST still be permitted.
	for _, allowed := range []proto.PluginSpec{
		{Name: "gl-corp-ip", SourceKind: "gitlab", Host: "10.20.30.40:8443", Repo: "team/plugin"},
		{Name: "gl-corp-dns", SourceKind: "gitlab", Host: "gitlab.corp.internal", Repo: "team/plugin"},
	} {
		if _, err := s.SyncDetailed(context.Background(), "p-ok", "d-2", proto.ProfileContent{Plugins: []proto.PluginSpec{allowed}}, nil); err != nil {
			t.Fatalf("expected self-hosted gitlab %+v to succeed, got: %v", allowed, err)
		}
	}
}

func TestR2ProjectorsNormalizeClaudeAliasForMCPAndPlugins(t *testing.T) {
	managedDir := filepath.Join(t.TempDir(), "managed")
	s := New(managedDir)
	_, _, err := s.Sync("p-alias", "d-1", proto.ProfileContent{
		MCPServers: map[string]proto.MCPServerSpec{
			"docs": {Transport: "http", URL: "https://mcp.example.com/docs", Backends: []string{"claude"}},
		},
		Plugins: []proto.PluginSpec{
			{Name: "claude-helper", Backend: "claude", SourceKind: "marketplace", Marketplace: "corp"},
		},
	})
	if err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	rawSettings, err := os.ReadFile(filepath.Join(managedDir, "backends/claude-code/settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	var settings struct {
		MCPServers     map[string]any  `json:"mcpServers"`
		EnabledPlugins map[string]bool `json:"enabledPlugins"`
	}
	if err := json.Unmarshal(rawSettings, &settings); err != nil {
		t.Fatal(err)
	}
	if _, ok := settings.MCPServers["docs"]; !ok {
		t.Fatalf("expected MCP server with backend alias 'claude' in settings.json, got: %s", string(rawSettings))
	}
	if !settings.EnabledPlugins["claude-helper@corp"] {
		t.Fatalf("expected plugin with backend alias 'claude' in enabledPlugins, got: %s", string(rawSettings))
	}
}
