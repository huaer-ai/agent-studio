package syncer

import (
	"context"
	"encoding/json"
	"io/fs"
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
}

type fakeFetcher struct {
	calls []struct{ dest, url, ref, auth string }
}

func (f *fakeFetcher) SyncGit(_ context.Context, destDir, cloneURL, ref, authHeader string) error {
	f.calls = append(f.calls, struct{ dest, url, ref, auth string }{destDir, cloneURL, ref, authHeader})
	if err := os.MkdirAll(destDir, 0o750); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(destDir, "plugin.json"), []byte(`{"ok":true}`), 0o644)
}

func TestSyncerProjectionsGitConfigAndPluginFetchZeroSecretsOnDisk(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "managed")
	ff := &fakeFetcher{}
	s := New(dir).WithFetcher(ff)

	const ghSecret = "ghp_REAL_GITHUB_SECRET_NEVER_ON_DISK"
	const glSecret = "glpat-REAL-SELFHOSTED-GITLAB-SECRET"
	content := proto.ProfileContent{
		Env:    map[string]string{"NODE_ENV": "test"},
		Skills: []string{"kernel-map"},
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"anthropic": {API: "anthropic-messages", BaseURL: "https://api.anthropic.com", APIKeyRef: "AGENT_STUDIO_ANTHROPIC"},
				"openai":    {API: "openai-responses", BaseURL: "https://api.openai.com/v1", APIKeyRef: "AGENT_STUDIO_OPENAI"},
			},
		},
		MCPServers: map[string]proto.MCPServerSpec{
			"docs": {Transport: "http", URL: "https://mcp.corp.internal/docs", Backends: []string{"claude-code", "codex", "opencode"}},
		},
		Git: &proto.GitConfig{Hosts: []string{"github.com", "gitlab.corp.internal"}, Credentials: map[string]string{"token": "AGENT_STUDIO_GIT"}},
		Plugins: []proto.PluginSpec{
			{Name: "gh-ops", Backend: "claude-code", SourceKind: "github", Repo: "org/claude-gh", Ref: "v1.0", CredentialRef: "AGENT_STUDIO_GH"},
			{Name: "gl-self", Backend: "opencode", SourceKind: "gitlab", Host: "gitlab.corp.internal", Repo: "group/gl-plugin", Ref: "main", CredentialRef: "AGENT_STUDIO_GL"},
		},
	}
	secrets := map[string]string{"AGENT_STUDIO_GH": ghSecret, "AGENT_STUDIO_GL": glSecret}
	count, warnings, err := s.SyncWithSecrets(context.Background(), "p1", "d1", content, func(ref string) string { return secrets[ref] })
	if err != nil || count != 2 || len(warnings) != 0 {
		t.Fatalf("SyncWithSecrets failed: count=%d warnings=%v err=%v", count, warnings, err)
	}
	if len(ff.calls) != 2 {
		t.Fatalf("expected 2 fetched plugin repos, got %+v", ff.calls)
	}
	if !strings.HasPrefix(ff.calls[0].auth, "Authorization: Basic ") || ff.calls[1].auth != "PRIVATE-TOKEN: "+glSecret {
		t.Fatalf("unexpected auth headers passed in memory: %+v", ff.calls)
	}

	// Verify all 5 backend projections + gitconfig exist and contain ZERO secrets!
	required := []string{
		"gitconfig",
		"skills/index.json",
		"backends/claude-code/settings.json",
		"backends/codex/config.toml",
		"backends/opencode/opencode.json",
		"backends/agy/config.json",
		"backends/dsh/config.json",
		"plugins/gh-ops/plugin.json",
		"plugins/gl-self/plugin.json",
	}
	for _, rel := range required {
		if _, err := os.Stat(filepath.Join(dir, rel)); err != nil {
			t.Fatalf("expected projected file %s: %v", rel, err)
		}
	}
	gitconfigRaw, _ := os.ReadFile(filepath.Join(dir, "gitconfig"))
	if !strings.Contains(string(gitconfigRaw), "http://127.0.0.1:18080/_git/gitlab.corp.internal/") {
		t.Fatalf("gitconfig missing self-hosted gitlab gateway insteadOf: %s", string(gitconfigRaw))
	}
	_ = filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, _ := os.ReadFile(p)
		txt := string(b)
		if strings.Contains(txt, ghSecret) || strings.Contains(txt, glSecret) || strings.Contains(txt, "AGENT_STUDIO_") {
			t.Fatalf("I10 violation: secret or ref leaked to %s", p)
		}
		return nil
	})
}
