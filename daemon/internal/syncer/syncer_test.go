package syncer

import (
	"context"
	"encoding/json"
	"io/fs"
	"os"
	"os/exec"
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
	if !strings.HasPrefix(ff.calls[0].auth, "Authorization: Basic ") || !strings.HasPrefix(ff.calls[1].auth, "Authorization: Basic ") || strings.Contains(ff.calls[1].auth, "PRIVATE-TOKEN") {
		t.Fatalf("expected Git HTTPS Basic auth headers for both GitHub and GitLab, got: %+v", ff.calls)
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

func TestSyncerGitConfigOnlyRewritesConfiguredGitRoutes(t *testing.T) {
	// 1. Plugins from GitHub & self-hosted GitLab WITHOUT git.hosts must NOT add any gitconfig insteadOf rules.
	dirNoGit := filepath.Join(t.TempDir(), "managed-no-git")
	s1 := New(dirNoGit)
	_, _, err := s1.Sync("p-plugins-only", "d-1", proto.ProfileContent{
		Plugins: []proto.PluginSpec{
			{Name: "gh-ops", Backend: "claude-code", SourceKind: "github", Repo: "org/claude-gh", Ref: "v1.0"},
			{Name: "gl-self", Backend: "opencode", SourceKind: "gitlab", Host: "gitlab.corp.internal", Repo: "group/gl-plugin", Ref: "main"},
		},
	})
	if err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	gc1, err := os.ReadFile(filepath.Join(dirNoGit, "gitconfig"))
	if err != nil {
		t.Fatalf("read gitconfig: %v", err)
	}
	if strings.Contains(string(gc1), "insteadOf") || strings.Contains(string(gc1), "github.com") || strings.Contains(string(gc1), "gitlab.corp.internal") {
		t.Fatalf("plugins without git.hosts must NOT emit gitconfig rewrites, got:\n%s", string(gc1))
	}

	// 2. When git.hosts configures only gitlab.corp.internal, a GitHub plugin must NOT rewrite github.com.
	dirPartial := filepath.Join(t.TempDir(), "managed-partial")
	s2 := New(dirPartial)
	_, _, err = s2.Sync("p-partial", "d-2", proto.ProfileContent{
		Git: &proto.GitConfig{Hosts: []string{"gitlab.corp.internal"}, Credentials: map[string]string{"token": "AGENT_STUDIO_GIT"}},
		Plugins: []proto.PluginSpec{
			{Name: "gh-ops", Backend: "claude-code", SourceKind: "github", Repo: "org/claude-gh", Ref: "v1.0"},
		},
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"a": {API: "anthropic-messages", BaseURL: "https://a.example/v1"},
				"z": {API: "anthropic-messages", BaseURL: "https://z.example/v1"},
			},
		},
	})
	if err != nil {
		t.Fatalf("Sync partial failed: %v", err)
	}
	gc2, _ := os.ReadFile(filepath.Join(dirPartial, "gitconfig"))
	if !strings.Contains(string(gc2), "insteadOf = https://gitlab.corp.internal/") {
		t.Fatalf("expected configured git.hosts rewrite for gitlab.corp.internal, got:\n%s", string(gc2))
	}
	if strings.Contains(string(gc2), "github.com") {
		t.Fatalf("must NOT emit gitconfig rewrite for unconfigured plugin host github.com, got:\n%s", string(gc2))
	}
	claudeSettings, _ := os.ReadFile(filepath.Join(dirPartial, "backends/claude-code/settings.json"))
	if strings.Contains(string(claudeSettings), "ANTHROPIC_BASE_URL") {
		t.Fatalf("multi-provider settings.json must not pin alphabetically first ANTHROPIC_BASE_URL, got:\n%s", string(claudeSettings))
	}
}

func TestSyncerOpencodeProjectionWithCustomModelAndStdioRemoteMCP(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "managed")
	_, _, err := New(dir).Sync("p-oc-mcp", "d-oc-mcp", proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"mycorp": {
					API:     "anthropic-messages",
					BaseURL: "https://llm.mycorp.internal/v1",
					Models:  []any{map[string]any{"id": "corp-sonnet-1", "name": "Corp Sonnet 1", "contextWindow": 200000, "reasoningEfforts": []any{"low", "high"}}},
				},
				"oaic": {
					API:     "openai-completions",
					BaseURL: "https://llm.oaic.internal/v1",
					Models:  []any{map[string]any{"id": "qwen-r1", "name": "Qwen R1", "reasoningEfforts": []any{"high"}}},
				},
				"unknownapi": {
					API:     "custom-unmapped",
					BaseURL: "https://llm.unknown.internal/v1",
					Models:  []any{map[string]any{"id": "u1", "name": "U1", "reasoningEfforts": []any{"high"}}},
				},
			},
			BackendBindings: map[string]json.RawMessage{
				"opencode": json.RawMessage(`{"provider":"mycorp","model":"corp-sonnet-1"}`),
			},
		},
		MCPServers: map[string]proto.MCPServerSpec{
			"docs":        {Transport: "stdio", Command: "true", Args: []string{"--flag"}},
			"remote_docs": {Transport: "http", URL: "https://mcp.corp.internal/docs"},
		},
	})
	if err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	ocPath := filepath.Join(dir, "backends/opencode/opencode.json")
	raw, err := os.ReadFile(ocPath)
	if err != nil {
		t.Fatalf("read opencode.json: %v", err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal opencode.json: %v", err)
	}
	mcpMap, _ := doc["mcp"].(map[string]any)
	localSrv, _ := mcpMap["docs"].(map[string]any)
	if localSrv["type"] != "local" {
		t.Fatalf("opencode stdio MCP must project type=local, got: %s", string(raw))
	}
	cmdArr, _ := localSrv["command"].([]any)
	if len(cmdArr) != 2 || cmdArr[0] != "true" || cmdArr[1] != "--flag" {
		t.Fatalf("opencode stdio MCP must combine command+args into array, got: %v", cmdArr)
	}
	remoteSrv, _ := mcpMap["remote_docs"].(map[string]any)
	if remoteSrv["type"] != "remote" || remoteSrv["url"] != "http://127.0.0.1:18080/_mcp/remote_docs" {
		t.Fatalf("opencode http MCP must project type=remote, got: %+v", remoteSrv)
	}
	provs, _ := doc["provider"].(map[string]any)
	mycorpProv, _ := provs["mycorp"].(map[string]any)
	mycorpModels, _ := mycorpProv["models"].(map[string]any)
	sonnet, _ := mycorpModels["corp-sonnet-1"].(map[string]any)
	anthVariants, _ := sonnet["variants"].(map[string]any)
	highAnth, _ := anthVariants["high"].(map[string]any)
	if highThinking, _ := highAnth["thinking"].(map[string]any); highThinking["type"] != "enabled" || highThinking["budgetTokens"] != float64(16000) {
		t.Fatalf("anthropic high variant must map to real thinking budgetTokens, got: %+v", highAnth)
	}
	oaicProv, _ := provs["oaic"].(map[string]any)
	oaicModels, _ := oaicProv["models"].(map[string]any)
	qwen, _ := oaicModels["qwen-r1"].(map[string]any)
	oaicVariants, _ := qwen["variants"].(map[string]any)
	highOaic, _ := oaicVariants["high"].(map[string]any)
	if highOaic["reasoningEffort"] != "high" {
		t.Fatalf("openai-completions high variant must map to reasoningEffort=high (never empty {}), got: %+v", highOaic)
	}
	unkProv, _ := provs["unknownapi"].(map[string]any)
	unkModels, _ := unkProv["models"].(map[string]any)
	u1, _ := unkModels["u1"].(map[string]any)
	if _, hasEmptyVariants := u1["variants"]; hasEmptyVariants {
		t.Fatalf("unmapped provider API must NOT emit empty variants: %+v", u1)
	}

	// Opt-in real OpenCode binary smoke verification (hermetic by default; Q-P1-1).
	if os.Getenv("AGENT_STUDIO_TEST_REAL_OPENCODE") == "1" {
	if home, herr := os.UserHomeDir(); herr == nil {
		realBin := filepath.Join(home, ".opencode", "bin", "opencode")
		if fi, serr := os.Stat(realBin); serr == nil && !fi.IsDir() {
			clean := t.TempDir()
			cmd := exec.Command(realBin, "models", "mycorp")
			cmd.Env = append(os.Environ(),
				"XDG_CONFIG_HOME="+filepath.Join(clean, "cfg"),
				"XDG_DATA_HOME="+filepath.Join(clean, "data"),
				"XDG_CACHE_HOME="+filepath.Join(clean, "cache"),
				"OPENCODE_CONFIG="+ocPath,
			)
			out, runErr := cmd.CombinedOutput()
			if runErr != nil || !strings.Contains(string(out), "mycorp/corp-sonnet-1") {
				t.Fatalf("real opencode rejected projected opencode.json with stdio+remote MCP: err=%v out=%s\nconfig=%s", runErr, string(out), string(raw))
			}
		}
	}
	}
}
