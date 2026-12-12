package syncer

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io/fs"
	"net/http"
	"net/http/cgi"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestGitLabPrivatePluginColdCloneUsesGitHTTPBasicAuthAndZeroDiskSecrets(t *testing.T) {
	tmp := t.TempDir()
	workRepo := filepath.Join(tmp, "work-repo")
	initLocalPluginRepo(t, workRepo, "main", map[string]struct {
		body string
		mode os.FileMode
	}{"marker.txt": {body: "GITLAB_BASIC_COLD_CLONE_OK\n", mode: 0o644}}, nil)

	// Export as a bare repository served by real `git http-backend` behind strict HTTP Basic auth.
	httpRoot := filepath.Join(tmp, "git-http-root")
	bareRepo := filepath.Join(httpRoot, "group/sub/gl-priv.git")
	if err := os.MkdirAll(filepath.Dir(bareRepo), 0o755); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("git", "clone", "--bare", workRepo, bareRepo).CombinedOutput(); err != nil {
		t.Fatalf("git clone --bare failed: %s (%v)", string(out), err)
	}
	if err := os.WriteFile(filepath.Join(bareRepo, "git-daemon-export-ok"), nil, 0o644); err != nil {
		t.Fatal(err)
	}

	execPathOut, err := exec.Command("git", "--exec-path").Output()
	if err != nil {
		t.Fatalf("git --exec-path failed: %v", err)
	}
	backendBin := filepath.Join(strings.TrimSpace(string(execPathOut)), "git-http-backend")

	const pat = "glpat-PRIVATE_GITLAB_TOKEN_NEVER_ON_DISK_7731"
	wantBasic := "Basic " + base64.StdEncoding.EncodeToString([]byte("oauth2:"+pat))
	var authMu sync.Mutex
	var sawAuth []string
	var sawPrivateToken bool

	cgiHandler := &cgi.Handler{
		Path: backendBin,
		Env: []string{
			"GIT_PROJECT_ROOT=" + httpRoot,
			"GIT_HTTP_EXPORT_ALL=1",
		},
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		authMu.Lock()
		if r.Header.Get("PRIVATE-TOKEN") != "" {
			sawPrivateToken = true
		}
		sawAuth = append(sawAuth, auth)
		authMu.Unlock()
		if auth != wantBasic {
			w.Header().Set("WWW-Authenticate", `Basic realm="GitLab"`)
			http.Error(w, "HTTP Basic: Access denied", http.StatusUnauthorized)
			return
		}
		cgiHandler.ServeHTTP(w, r)
	}))
	defer srv.Close()

	// Route https://gitlab.corp.internal/ to our local Basic-auth Git HTTP server.
	gitCfg := filepath.Join(tmp, "gitlab-http.gitconfig")
	cfgBody := "[url \"" + srv.URL + "/\"]\n\tinsteadOf = https://gitlab.corp.internal/\n"
	if err := os.WriteFile(gitCfg, []byte(cfgBody), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", gitCfg)
	t.Setenv("NO_PROXY", "127.0.0.1,localhost")
	t.Setenv("no_proxy", "127.0.0.1,localhost")

	managedDir := filepath.Join(tmp, "managed")
	cacheDir := filepath.Join(tmp, "plugin-cache")
	s := New(managedDir).WithCacheDir(cacheDir).WithFetcher(GitFetcher{Timeout: 10 * time.Second, AllowFileProtocol: true})
	count, warnings, err := s.SyncWithSecrets(context.Background(), "p-gl-http", "d-gl-http", proto.ProfileContent{
		Plugins: []proto.PluginSpec{
			{
				Name:          "gl-priv",
				Backend:       "opencode",
				SourceKind:    "gitlab",
				Host:          "gitlab.corp.internal",
				Repo:          "group/sub/gl-priv",
				Ref:           "main",
				CredentialRef: "AGENT_STUDIO_GL_PAT",
			},
		},
	}, func(ref string) string {
		if ref == "AGENT_STUDIO_GL_PAT" {
			return pat
		}
		return ""
	})
	authMu.Lock()
	gotPrivateToken := sawPrivateToken
	gotAuth := append([]string(nil), sawAuth...)
	authMu.Unlock()
	if err != nil || count != 1 || len(warnings) != 0 {
		t.Fatalf("GitLab cold HTTP clone failed: count=%d warnings=%v err=%v sawAuth=%v", count, warnings, err, gotAuth)
	}
	if gotPrivateToken {
		t.Fatal("GitLab Git HTTPS clone must NOT send REST PRIVATE-TOKEN header")
	}
	if len(gotAuth) == 0 || !slices.Contains(gotAuth, wantBasic) {
		t.Fatalf("expected Basic oauth2:<pat> auth on HTTP git server, saw: %v", gotAuth)
	}
	if got := readOpencodePlugins(t, managedDir); !slices.Equal(got, []string{"/etc/agent-studio/managed/plugins/gl-priv"}) {
		t.Fatalf("unexpected opencode projection: %v", got)
	}
	if got, _ := os.ReadFile(filepath.Join(managedDir, "plugins/gl-priv/marker.txt")); strings.TrimSpace(string(got)) != "GITLAB_BASIC_COLD_CLONE_OK" {
		t.Fatalf("unexpected cloned marker: %q", string(got))
	}

	// I10: ZERO raw PAT or encoded Basic token may exist anywhere in managedDir OR cacheDir.
	encodedCred := base64.StdEncoding.EncodeToString([]byte("oauth2:" + pat))
	for _, root := range []string{managedDir, cacheDir} {
		_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil || d.IsDir() || d.Type()&fs.ModeSymlink != 0 {
				return nil
			}
			b, _ := os.ReadFile(p)
			txt := string(b)
			if strings.Contains(txt, pat) || strings.Contains(txt, encodedCred) {
				t.Fatalf("I10 violation: GitLab PAT leaked onto disk at %s", p)
			}
			return nil
		})
	}
}

func TestCodexStdioMCPProjectionPreservesArgsOrderAndSpacesWithNativeParser(t *testing.T) {
	tmp := t.TempDir()
	managedDir := filepath.Join(tmp, "managed")
	wantArgs := []string{"server.mjs", "--stdio", "--label", "hello world", `quote"and\slash`}
	_, warnings, err := New(managedDir).Sync("p-codex-mcp", "d-codex-mcp", proto.ProfileContent{
		MCPServers: map[string]proto.MCPServerSpec{
			"review": {
				Transport: "stdio",
				Command:   "node",
				Args:      wantArgs,
				Backends:  []string{"codex"},
			},
		},
	})
	if err != nil || len(warnings) != 0 {
		t.Fatalf("Sync failed: warnings=%v err=%v", warnings, err)
	}

	codexHome := filepath.Join(managedDir, "backends/codex")
	tomlPath := filepath.Join(codexHome, "config.toml")
	rawToml, err := os.ReadFile(tomlPath)
	if err != nil {
		t.Fatalf("read config.toml: %v", err)
	}

	// 1. Validate with Python's standard RFC TOML parser (tomllib).
	pyCmd := exec.Command("python3", "-c", `import json, sys, tomllib; print(json.dumps(tomllib.load(open(sys.argv[1], "rb"))["mcp_servers"]["review"]))`, tomlPath)
	pyOut, err := pyCmd.CombinedOutput()
	if err != nil {
		t.Fatalf("tomllib failed parsing config.toml:\n%s\nerr=%s (%v)", string(rawToml), string(pyOut), err)
	}
	var parsed struct {
		Command string   `json:"command"`
		Args    []string `json:"args"`
	}
	if err := json.Unmarshal(pyOut, &parsed); err != nil {
		t.Fatalf("unmarshal tomllib output: %v", err)
	}
	if parsed.Command != "node" || !slices.Equal(parsed.Args, wantArgs) {
		t.Fatalf("tomllib parsed mismatch: command=%q args=%q want=%q", parsed.Command, parsed.Args, wantArgs)
	}

	// 2. When native `codex` CLI is installed, verify `codex mcp get --json review` reads back exact command & args!
	if codexBin, lookErr := exec.LookPath("codex"); lookErr == nil {
		cmd := exec.Command(codexBin, "mcp", "get", "--json", "review")
		cmd.Env = append(os.Environ(), "CODEX_HOME="+codexHome)
		out, runErr := cmd.Output()
		if runErr != nil {
			t.Fatalf("codex mcp get --json review failed: %v", runErr)
		}
		var codexDoc struct {
			Transport struct {
				Command string   `json:"command"`
				Args    []string `json:"args"`
			} `json:"transport"`
		}
		if err := json.Unmarshal(out, &codexDoc); err != nil {
			t.Fatalf("unmarshal codex mcp get JSON (%s): %v", string(out), err)
		}
		if codexDoc.Transport.Command != "node" || !slices.Equal(codexDoc.Transport.Args, wantArgs) {
			t.Fatalf("codex mcp get mismatch: command=%q args=%q want=%q (raw=%s)", codexDoc.Transport.Command, codexDoc.Transport.Args, wantArgs, string(out))
		}
	}
}

func TestClaudeCodeEnabledPluginsEmitsSettingsObjectContract(t *testing.T) {
	tmp := t.TempDir()
	managedDir := filepath.Join(tmp, "managed")
	disabled := false
	_, warnings, err := New(managedDir).Sync("p-claude-plugs", "d-1", proto.ProfileContent{
		Plugins: []proto.PluginSpec{
			{Name: "editor@review-market", Backend: "claude-code", SourceKind: "marketplace"},
			{Name: "lint", Backend: "claude-code", SourceKind: "marketplace", Marketplace: "corp-market"},
			{Name: "off@review-market", Backend: "claude-code", SourceKind: "marketplace", Enabled: &disabled},
			{Name: "other-oc", Backend: "opencode", SourceKind: "npm"},
		},
	})
	if err != nil || len(warnings) != 0 {
		t.Fatalf("Sync failed: warnings=%v err=%v", warnings, err)
	}

	raw, err := os.ReadFile(filepath.Join(managedDir, "backends/claude-code/settings.json"))
	if err != nil {
		t.Fatalf("read claude settings.json: %v", err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal claude settings.json: %v", err)
	}
	ep, ok := doc["enabledPlugins"].(map[string]any)
	if !ok {
		t.Fatalf("Claude Code settings contract requires enabledPlugins to be JSON object (map[string]bool), got %T: %s", doc["enabledPlugins"], string(raw))
	}
	if len(ep) != 2 || ep["editor@review-market"] != true || ep["lint@corp-market"] != true {
		t.Fatalf("unexpected enabledPlugins map: %#v", ep)
	}

	// Empty profile MUST emit empty JSON object {} (never array [] or null).
	if _, _, err := New(managedDir).Sync("p-empty", "d-2", proto.ProfileContent{}); err != nil {
		t.Fatalf("empty sync failed: %v", err)
	}
	rawEmpty, _ := os.ReadFile(filepath.Join(managedDir, "backends/claude-code/settings.json"))
	var emptyDoc map[string]any
	if err := json.Unmarshal(rawEmpty, &emptyDoc); err != nil {
		t.Fatalf("unmarshal empty settings.json: %v", err)
	}
	epEmpty, ok := emptyDoc["enabledPlugins"].(map[string]any)
	if !ok || len(epEmpty) != 0 {
		t.Fatalf("empty profile enabledPlugins must be {}, got %T %#v", emptyDoc["enabledPlugins"], emptyDoc["enabledPlugins"])
	}
}

func TestCodexMCPProjectionQuotesSpecialKeysWithoutCollision(t *testing.T) {
	tmp := t.TempDir()
	managedDir := filepath.Join(tmp, "managed")
	_, warnings, err := New(managedDir).Sync("p-codex-keys", "d-keys", proto.ProfileContent{
		MCPServers: map[string]proto.MCPServerSpec{
			"a.b": {Transport: "stdio", Command: "node", Args: []string{"ab.mjs"}, Backends: []string{"codex"}},
			"a_b": {Transport: "stdio", Command: "node", Args: []string{"a_b.mjs"}, Backends: []string{"codex"}},
		},
	})
	if err != nil || len(warnings) != 0 {
		t.Fatalf("Sync failed: warnings=%v err=%v", warnings, err)
	}

	codexHome := filepath.Join(managedDir, "backends/codex")
	tomlPath := filepath.Join(codexHome, "config.toml")
	rawToml, err := os.ReadFile(tomlPath)
	if err != nil {
		t.Fatalf("read config.toml: %v", err)
	}
	if !strings.Contains(string(rawToml), `[mcp_servers."a.b"]`) || !strings.Contains(string(rawToml), `[mcp_servers.a_b]`) {
		t.Fatalf("expected distinct quoted and bare TOML tables, got:\n%s", string(rawToml))
	}

	pyCmd := exec.Command("python3", "-c", `import json, sys, tomllib; print(json.dumps(tomllib.load(open(sys.argv[1], "rb"))["mcp_servers"]))`, tomlPath)
	pyOut, err := pyCmd.CombinedOutput()
	if err != nil {
		t.Fatalf("tomllib rejected config.toml:\n%s\nerr=%s (%v)", string(rawToml), string(pyOut), err)
	}
	var parsed map[string]struct {
		Command string   `json:"command"`
		Args    []string `json:"args"`
	}
	if err := json.Unmarshal(pyOut, &parsed); err != nil {
		t.Fatalf("unmarshal tomllib output: %v", err)
	}
	if !slices.Equal(parsed["a.b"].Args, []string{"ab.mjs"}) || !slices.Equal(parsed["a_b"].Args, []string{"a_b.mjs"}) {
		t.Fatalf("tomllib key mismatch: %#v", parsed)
	}

	if codexBin, lookErr := exec.LookPath("codex"); lookErr == nil {
		for name, wantArg := range map[string]string{"a.b": "ab.mjs", "a_b": "a_b.mjs"} {
			cmd := exec.Command(codexBin, "mcp", "get", "--json", name)
			cmd.Env = append(os.Environ(), "CODEX_HOME="+codexHome)
			out, runErr := cmd.Output()
			if runErr != nil {
				t.Fatalf("codex mcp get --json %q failed: %v", name, runErr)
			}
			var doc struct {
				Transport struct {
					Args []string `json:"args"`
				} `json:"transport"`
			}
			if err := json.Unmarshal(out, &doc); err != nil {
				t.Fatalf("unmarshal codex output for %q (%s): %v", name, string(out), err)
			}
			if !slices.Equal(doc.Transport.Args, []string{wantArg}) {
				t.Fatalf("codex mcp get %q args = %v, want [%s]", name, doc.Transport.Args, wantArg)
			}
		}
	}
}

func TestCodexProjectionFiltersCompletionsAndAvoidsReservedBuiltInProviderIDs(t *testing.T) {
	tmp := t.TempDir()
	managedDir := filepath.Join(tmp, "managed")
	// Matches Web UI profiles-tab.mjs enterprise example ("openai" route) PLUS an openai-completions route for other backends.
	_, warnings, err := New(managedDir).Sync("p-enterprise", "d-ent", proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"anthropic":     {API: "anthropic-messages", BaseURL: "https://models.example.com/anthropic", APIKeyRef: "AGENT_STUDIO_CLAUDE_TOKEN", Models: []any{"claude-sonnet-4-6"}},
				"openai":        {API: "openai-responses", BaseURL: "https://models.example.com/openai", APIKeyRef: "AGENT_STUDIO_CODEX_KEY", Models: []any{"gpt-5-codex"}},
				"deepseek-chat": {API: "openai-completions", BaseURL: "https://api.deepseek.com/v1", APIKeyRef: "AGENT_STUDIO_DS_KEY", Models: []any{"deepseek-chat"}},
			},
		},
		MCPServers: map[string]proto.MCPServerSpec{
			"docs": {Transport: "http", URL: "https://mcp.example.com/docs"},
		},
	})
	if err != nil || len(warnings) != 0 {
		t.Fatalf("Sync failed: warnings=%v err=%v", warnings, err)
	}

	codexHome := filepath.Join(managedDir, "backends/codex")
	rawToml, err := os.ReadFile(filepath.Join(codexHome, "config.toml"))
	if err != nil {
		t.Fatalf("read config.toml: %v", err)
	}
	txt := string(rawToml)
	if strings.Contains(txt, `[model_providers.openai]`) {
		t.Fatalf("Codex projection must NOT emit reserved built-in provider ID [model_providers.openai]:\n%s", txt)
	}
	if strings.Contains(txt, `wire_api = "chat"`) || strings.Contains(txt, "deepseek-chat") {
		t.Fatalf("Codex projection must filter out unsupported openai-completions routes:\n%s", txt)
	}
	if !strings.Contains(txt, `[model_providers.agent_studio_openai]`) {
		t.Fatalf("expected mapped provider table [model_providers.agent_studio_openai], got:\n%s", txt)
	}

	if codexBin, lookErr := exec.LookPath("codex"); lookErr == nil {
		cleanHome := filepath.Join(tmp, "clean-home")
		_ = os.MkdirAll(cleanHome, 0o700)
		listCmd := exec.Command(codexBin, "mcp", "list")
		listCmd.Env = append(os.Environ(), "HOME="+cleanHome, "CODEX_HOME="+codexHome)
		if out, runErr := listCmd.CombinedOutput(); runErr != nil {
			t.Fatalf("native codex mcp list rejected projected enterprise config:\n%s\noutput=%s (%v)", txt, string(out), runErr)
		}
		getCmd := exec.Command(codexBin, "mcp", "get", "--json", "docs")
		getCmd.Env = append(os.Environ(), "HOME="+cleanHome, "CODEX_HOME="+codexHome)
		out, runErr := getCmd.Output()
		if runErr != nil {
			t.Fatalf("native codex mcp get --json docs failed: %v", runErr)
		}
		if !strings.Contains(string(out), `"http://127.0.0.1:18080/_mcp/docs"`) {
			t.Fatalf("unexpected codex mcp get docs output: %s", string(out))
		}
	}
}
