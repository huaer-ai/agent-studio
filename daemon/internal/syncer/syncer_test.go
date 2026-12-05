package syncer

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestSyncerMaterializesSanitizedAssetsWithoutSecrets(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "managed")
	s := New(dir)

	content := proto.ProfileContent{
		Env:    map[string]string{"NODE_ENV": "development"},
		Skills: []string{"github:team/skills/review", "gitlab:gitlab.corp.internal/platform/skills"},
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"anthropic": {API: "anthropic-messages", BaseURL: "https://llm.corp.internal/v1", APIKeyRef: "AGENT_STUDIO_ANTHROPIC"},
			},
		},
		MCPServers: map[string]proto.MCPServerSpec{
			"docs": {Transport: "http", URL: "https://mcp.corp.internal/docs", Credentials: map[string]string{"AUTHORIZATION": "AGENT_STUDIO_MCP"}},
		},
		Plugins: []proto.PluginSpec{
			{Name: "gh-ops", Backend: "claude-code", SourceKind: "github", Repo: "org/claude-gh", Ref: "v1.0", CredentialRef: "AGENT_STUDIO_GH"},
			{Name: "gl-self", Backend: "opencode", SourceKind: "gitlab", Host: "gitlab.corp.internal:8443", Repo: "group/sub/gl-plugin", Ref: "main", CredentialRef: "AGENT_STUDIO_GL"},
		},
	}

	count, _, err := s.Sync("prof-1", "deadbeef", content)
	if err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	if count != 2 {
		t.Fatalf("expected 2 plugins synced, got %d", count)
	}

	raw, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		t.Fatalf("read manifest failed: %v", err)
	}
	text := string(raw)
	// Real upstream URLs and credential refs must NOT appear inside sanitized managed files.
	if strings.Contains(text, "AGENT_STUDIO_") || strings.Contains(text, "https://llm.corp.internal") || strings.Contains(text, "https://mcp.corp.internal") {
		t.Fatalf("sensitive upstream or credential ref leaked into managed manifest: %s", text)
	}

	var m Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("unmarshal manifest failed: %v", err)
	}
	if m.Models["anthropic"].BaseURL != "http://127.0.0.1:18080/_llm/anthropic" {
		t.Fatalf("unexpected model gateway URL: %+v", m.Models["anthropic"])
	}
	if m.MCPServers["docs"].URL != "http://127.0.0.1:18080/_mcp/docs" {
		t.Fatalf("unexpected mcp gateway URL: %+v", m.MCPServers["docs"])
	}
	if m.Plugins[0].GitGateway != "http://127.0.0.1:18080/_git/github.com/org/claude-gh.git" {
		t.Fatalf("unexpected GitHub plugin gateway: %+v", m.Plugins[0])
	}
	if m.Plugins[1].GitGateway != "http://127.0.0.1:18080/_git/gitlab.corp.internal:8443/group/sub/gl-plugin.git" {
		t.Fatalf("unexpected self-hosted GitLab plugin gateway: %+v", m.Plugins[1])
	}

	// Verify explicit Chmod guarantees deterministic permissions regardless of process umask.
	wantDir := os.FileMode(0o700)
	if os.Geteuid() == 0 {
		wantDir = 0o750
	}
	if st, err := os.Stat(dir); err != nil || st.Mode().Perm() != wantDir {
		t.Fatalf("expected managedDir mode %o, got %v (%v)", wantDir, st, err)
	}
	if st, err := os.Stat(filepath.Join(dir, "manifest.json")); err != nil || st.Mode().Perm() != 0o640 {
		t.Fatalf("expected manifest.json mode 640, got %v (%v)", st, err)
	}
}
