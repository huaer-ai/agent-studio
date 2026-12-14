package runner

import (
	"bufio"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

func envValue(env []string, key string) string {
	prefix := key + "="
	for i := len(env) - 1; i >= 0; i-- {
		if strings.HasPrefix(env[i], prefix) {
			return strings.TrimPrefix(env[i], prefix)
		}
	}
	return ""
}

func withEnvOverride(env []string, key, val string) []string {
	prefix := key + "="
	out := make([]string, 0, len(env)+1)
	for _, kv := range env {
		if !strings.HasPrefix(kv, prefix) {
			out = append(out, kv)
		}
	}
	return append(out, prefix+val)
}

func initLocalClaudePluginRepo(t *testing.T, dir, pluginName string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(dir, ".claude-plugin"), 0o755); err != nil {
		t.Fatal(err)
	}
	manifest := `{"name":"` + pluginName + `","version":"1.0.0","description":"local git test plugin"}`
	if err := os.WriteFile(filepath.Join(dir, ".claude-plugin", "plugin.json"), []byte(manifest+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "commands"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "commands", "studio-check.md"), []byte("Local fixture only.\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"init", "-b", "main"},
		{"config", "user.email", "test@agent-studio.local"},
		{"config", "user.name", "Agent Studio Test"},
		{"add", "."},
		{"commit", "-m", "init"},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %s (%v)", args, string(out), err)
		}
	}
}

func TestCodexDefaultLaunchReadsManagedMCPWithWritableStateAndUntouchedUserHome(t *testing.T) {
	tmp := t.TempDir()
	managedDir := filepath.Join(tmp, "managed")
	cleanHome := filepath.Join(tmp, "clean-home")
	userCodexDir := filepath.Join(cleanHome, ".codex")
	if err := os.MkdirAll(userCodexDir, 0o700); err != nil {
		t.Fatal(err)
	}
	const userSentinel = "# USER_ORIGINAL_CODEX_CONFIG_DO_NOT_TOUCH\n"
	userCodexCfg := filepath.Join(userCodexDir, "config.toml")
	if err := os.WriteFile(userCodexCfg, []byte(userSentinel), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, warnings, err := syncer.New(managedDir).Sync("p-codex", "d-1", proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"openai":      {API: "openai-responses", BaseURL: "https://models.example.com/openai", Models: []any{"gpt-5-codex"}},
				"legacy-chat": {API: "openai-completions", BaseURL: "https://models.example.com/chat", Models: []any{"gpt-4o"}},
			},
		},
		MCPServers: map[string]proto.MCPServerSpec{
			"review": {Transport: "stdio", Command: "node", Args: []string{"server.mjs", "--stdio"}, Backends: []string{"codex"}},
			"a.b":    {Transport: "stdio", Command: "node", Args: []string{"ab.mjs"}, Backends: []string{"codex"}},
			"a_b":    {Transport: "stdio", Command: "node", Args: []string{"a_b.mjs"}, Backends: []string{"codex"}},
		},
	}); err != nil || len(warnings) != 0 {
		t.Fatalf("syncer.Sync failed: warnings=%v err=%v", warnings, err)
	}

	sup := NewSupervisor().WithManagedDir(managedDir)
	// Explicit selection of incompatible openai-completions route must be cleanly rejected for Codex.
	if _, badErr := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		Backend: proto.BackendCodex,
		Model:   "legacy-chat/gpt-4o",
		Prompt:  "verify reject",
	}); badErr == nil || !strings.Contains(badErr.Error(), "incompatible") {
		t.Fatalf("expected Codex to reject openai-completions route explicitly, got: %v", badErr)
	}
	cmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		Backend: proto.BackendCodex,
		Prompt:  "verify mcp",
	})
	if err != nil {
		t.Fatalf("BuildCommand(codex) failed: %v", err)
	}
	codexHome := envValue(cmd.Env, "CODEX_HOME")
	if codexHome == "" {
		t.Fatalf("expected production Codex launch env to set CODEX_HOME, env=%v", cmd.Env)
	}
	if strings.HasPrefix(codexHome, managedDir) || strings.HasPrefix(codexHome, cleanHome) {
		t.Fatalf("CODEX_HOME must be writable outside managedDir and user HOME, got %q", codexHome)
	}
	// Verify CODEX_HOME is writable for session state while user's ~/.codex/config.toml stays untouched.
	probeState := filepath.Join(codexHome, "session-state.probe")
	if err := os.WriteFile(probeState, []byte("ok"), 0o600); err != nil {
		t.Fatalf("CODEX_HOME must be writable for session state: %v", err)
	}
	_ = os.Remove(probeState)

	if codexBin, lookErr := exec.LookPath("codex"); lookErr == nil {
		prodEnv := withEnvOverride(cmd.Env, "HOME", cleanHome)
		for name, wantArgs := range map[string][]string{
			"review": {"server.mjs", "--stdio"},
			"a.b":    {"ab.mjs"},
			"a_b":    {"a_b.mjs"},
		} {
			c := exec.Command(codexBin, "mcp", "get", "--json", name)
			c.Env = prodEnv
			out, runErr := c.Output()
			if runErr != nil {
				t.Fatalf("native codex mcp get --json %q failed under production env: %v", name, runErr)
			}
			var doc struct {
				Transport struct {
					Command string   `json:"command"`
					Args    []string `json:"args"`
				} `json:"transport"`
			}
			if err := json.Unmarshal(out, &doc); err != nil {
				t.Fatalf("unmarshal codex output for %q: %v", name, err)
			}
			if doc.Transport.Command != "node" || !slices.Equal(doc.Transport.Args, wantArgs) {
				t.Fatalf("codex mcp get %q = %+v, want command=node args=%v", name, doc.Transport, wantArgs)
			}
		}
	}

	if got, _ := os.ReadFile(userCodexCfg); string(got) != userSentinel {
		t.Fatalf("user ~/.codex/config.toml was modified: %q", string(got))
	}

	// Container mode wires CODEX_HOME to the writable sandbox state dir mount.
	ctrCmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		Backend:     proto.BackendCodex,
		ContainerID: "cid-codex-1",
		Prompt:      "verify container",
	})
	if err != nil {
		t.Fatalf("BuildCommand(codex container) failed: %v", err)
	}
	if !slices.Contains(ctrCmd.Args, "CODEX_HOME="+containerCodexHome) {
		t.Fatalf("expected container docker exec to pass CODEX_HOME=%s, got args=%v", containerCodexHome, ctrCmd.Args)
	}
}

func extractClaudeGlobalFlags(args []string) []string {
	var flags []string
	for i := 0; i < len(args)-1; i++ {
		if args[i] == "--settings" || args[i] == "--plugin-dir" {
			flags = append(flags, args[i], args[i+1])
			i++
		}
	}
	return flags
}

func TestClaudeDefaultLaunchAppliesSettingsAndDiscoversLocalGitPlugins(t *testing.T) {
	tmp := t.TempDir()
	managedDir := filepath.Join(tmp, "managed")
	cacheDir := filepath.Join(tmp, "plugin-cache")
	claudeRepo := filepath.Join(tmp, "check-demo-repo")
	ocRepo := filepath.Join(tmp, "oc-only-repo")
	initLocalClaudePluginRepo(t, claudeRepo, "check-demo")
	initLocalClaudePluginRepo(t, ocRepo, "oc-only")

	gitCfg := filepath.Join(tmp, "test.gitconfig")
	cfgBody := "[url \"file://" + claudeRepo + "\"]\n\tinsteadOf = https://git.corp.internal/org/check-demo.git\n" +
		"[url \"file://" + ocRepo + "\"]\n\tinsteadOf = https://git.corp.internal/org/oc-only.git\n"
	if err := os.WriteFile(gitCfg, []byte(cfgBody), 0o600); err != nil {
		t.Fatalf("write test gitconfig: %v", err)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", gitCfg)

	s := syncer.New(managedDir).WithCacheDir(cacheDir).WithFetcher(syncer.GitFetcher{Timeout: 10 * time.Second, AllowFileProtocol: true})
	if _, warnings, err := s.SyncWithSecrets(context.Background(), "p-claude", "d-1", proto.ProfileContent{
		MCPServers: map[string]proto.MCPServerSpec{
			"review": {Transport: "stdio", Command: "/bin/sh", Args: []string{"-c", "sleep 5"}, Backends: []string{"claude-code"}},
		},
		Plugins: []proto.PluginSpec{
			{Name: "preinstalled-demo", Backend: "claude-code", SourceKind: "marketplace", Marketplace: "corp-market"},
			{Name: "check-demo", Backend: "claude-code", SourceKind: "git", Source: "https://git.corp.internal/org/check-demo", Ref: "main"},
			{Name: "oc-only", Backend: "opencode", SourceKind: "git", Source: "https://git.corp.internal/org/oc-only", Ref: "main"},
		},
	}, nil); err != nil || len(warnings) != 0 {
		t.Fatalf("syncer failed: warnings=%v err=%v", warnings, err)
	}

	sup := NewSupervisor().WithManagedDir(managedDir)
	cmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		Backend: proto.BackendClaudeCode,
		Prompt:  "hello",
	})
	if err != nil {
		t.Fatalf("BuildCommand(claude) failed: %v", err)
	}
	flags := extractClaudeGlobalFlags(cmd.Args)
	wantSettings := filepath.Join(managedDir, "backends", "claude-code", "settings.json")
	wantPluginDir := filepath.Join(managedDir, "plugins", "check-demo")
	wantMCPCfg := filepath.Join(managedDir, "backends", "claude-code", "mcp-servers.json")
	if !slices.Equal(flags, []string{"--settings", wantSettings, "--plugin-dir", wantPluginDir}) {
		t.Fatalf("unexpected production Claude settings/plugin flags: got %v (full args=%v)", flags, cmd.Args)
	}
	if !slices.Contains(cmd.Args, "--mcp-config") || !slices.Contains(cmd.Args, wantMCPCfg) {
		t.Fatalf("expected production Claude argv to include --mcp-config %s, got %v", wantMCPCfg, cmd.Args)
	}

	// Container mode maps --mcp-config, --settings, and --plugin-dir into /etc/agent-studio/managed/... and excludes opencode-only plugins.
	ctrCmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		Backend:     proto.BackendClaudeCode,
		ContainerID: "cid-claude-1",
		Prompt:      "hello",
	})
	if err != nil {
		t.Fatalf("BuildCommand(claude container) failed: %v", err)
	}
	ctrFlags := extractClaudeGlobalFlags(ctrCmd.Args)
	if !slices.Equal(ctrFlags, []string{
		"--settings", containerManagedRoot + "/backends/claude-code/settings.json",
		"--plugin-dir", containerManagedRoot + "/plugins/check-demo",
	}) || !slices.Contains(ctrCmd.Args, containerManagedRoot+"/backends/claude-code/mcp-servers.json") {
		t.Fatalf("unexpected container Claude args: %v", ctrCmd.Args)
	}

	if claudeBin, lookErr := exec.LookPath("claude"); lookErr == nil {
		type claudePluginEntry struct {
			ID      string `json:"id"`
			Enabled bool   `json:"enabled"`
		}
		runPluginList := func(homeDir string, extraFlags []string) []claudePluginEntry {
			t.Helper()
			args := append(append([]string{}, extraFlags...), "plugin", "list", "--json")
			c := exec.Command(claudeBin, args...)
			c.Env = withEnvOverride(cmd.Env, "HOME", homeDir)
			out, runErr := c.Output()
			if runErr != nil {
				t.Fatalf("claude %v failed: %v", args, runErr)
			}
			var list []claudePluginEntry
			if err := json.Unmarshal(out, &list); err != nil {
				t.Fatalf("unmarshal claude plugin list (%s): %v", string(out), err)
			}
			return list
		}

		// 1. Pre-installed disabled plugin in isolated HOME flips to enabled:true via production --settings flag.
		preHome := filepath.Join(tmp, "preinstalled-home")
		prePlugDir := filepath.Join(tmp, "preinstalled-plug")
		initLocalClaudePluginRepo(t, prePlugDir, "preinstalled-demo")
		if err := os.MkdirAll(filepath.Join(preHome, ".claude", "plugins"), 0o700); err != nil {
			t.Fatal(err)
		}
		installedJSON := `{"version":2,"plugins":{"preinstalled-demo@corp-market":[{"scope":"user","installPath":` + jsonString(prePlugDir) + `,"version":"1.0.0","installedAt":"2026-01-01T00:00:00.000Z","lastUpdated":"2026-01-01T00:00:00.000Z"}]}}`
		if err := os.WriteFile(filepath.Join(preHome, ".claude", "plugins", "installed_plugins.json"), []byte(installedJSON), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(preHome, ".claude", "settings.json"), []byte(`{"enabledPlugins":{"preinstalled-demo@corp-market":false}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		withoutFlags := runPluginList(preHome, nil)
		// #158: 2.1.71 parses --plugin-dir <paths...> greedily, including
		// "plugin list". Bind just this probe's value, not the real launch argv.
		listFlags := []string{"--settings", wantSettings, "--plugin-dir=" + wantPluginDir}
		withProdFlags := runPluginList(preHome, listFlags)
		findPlug := func(list []claudePluginEntry, id string) (claudePluginEntry, bool) {
			for _, item := range list {
				if item.ID == id {
					return item, true
				}
			}
			return claudePluginEntry{}, false
		}
		if p, ok := findPlug(withoutFlags, "preinstalled-demo@corp-market"); !ok || p.Enabled {
			t.Fatalf("baseline without --settings must show enabled=false, got ok=%v entry=%+v", ok, p)
		}
		if p, ok := findPlug(withProdFlags, "preinstalled-demo@corp-market"); !ok || !p.Enabled {
			t.Fatalf("production --settings flag must flip preinstalled-demo@corp-market to enabled=true, got ok=%v entry=%+v", ok, p)
		}

		// 2. Clean HOME with zero pre-installed plugins discovers local synced Git plugin as check-demo@inline.
		cleanHome := filepath.Join(tmp, "clean-claude-home")
		if err := os.MkdirAll(cleanHome, 0o700); err != nil {
			t.Fatal(err)
		}
		cleanList := runPluginList(cleanHome, listFlags)
		// Older CLIs list installed plugins only. Check inline metadata when
		// exposed, and always require the live command from this Git plugin below.
		if _, listsInline := findPlug(withProdFlags, "check-demo@inline"); listsInline || len(cleanList) != 0 {
			if p, ok := findPlug(cleanList, "check-demo@inline"); !ok || !p.Enabled {
				t.Fatalf("clean HOME with production --plugin-dir must discover check-demo@inline enabled=true, got %+v", cleanList)
			}
		}

		// 3. Real Claude control channel (`mcp_status`) using exact production interactive argv MUST register Profile MCP server ("review", scope="dynamic").
		interactiveCtx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		streamCmd, err := sup.BuildCommand(interactiveCtx, proto.AgentStartParams{
			Backend: proto.BackendClaudeCode,
			Env:     map[string]string{"HOME": cleanHome, "ANTHROPIC_API_KEY": "dummy"},
		})
		if err != nil {
			t.Fatalf("BuildCommand(claude interactive) failed: %v", err)
		}
		streamCmd.Path = claudeBin
		stdinPipe, err := streamCmd.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		stdoutPipe, err := streamCmd.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := streamCmd.Start(); err != nil {
			t.Fatalf("start real claude stream-json failed: %v", err)
		}
		defer func() {
			_ = stdinPipe.Close()
			if streamCmd.Process != nil {
				_ = streamCmd.Process.Kill()
			}
			_ = streamCmd.Wait()
		}()
		const probes = `{"type":"control_request","request_id":"req-init","request":{"subtype":"initialize"}}
{"type":"control_request","request_id":"req-mcp-1","request":{"subtype":"mcp_status"}}
`
		if _, err := stdinPipe.Write([]byte(probes)); err != nil {
			t.Fatal(err)
		}
		sc := bufio.NewScanner(stdoutPipe)
		sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
		var sawPlugin, sawReview bool
		for sc.Scan() {
			line := sc.Bytes()
			var resp struct {
				Type     string `json:"type"`
				Response struct {
					RequestID string `json:"request_id"`
					Response  struct {
						Commands []struct {
							Name string `json:"name"`
						} `json:"commands"`
						MCPServers []struct {
							Name  string `json:"name"`
							Scope string `json:"scope"`
						} `json:"mcpServers"`
					} `json:"response"`
				} `json:"response"`
			}
			if json.Unmarshal(line, &resp) != nil || resp.Type != "control_response" {
				continue
			}
			switch resp.Response.RequestID {
			case "req-init":
				for _, command := range resp.Response.Response.Commands {
					switch command.Name {
					case "check-demo:studio-check":
						sawPlugin = true
					case "oc-only:studio-check":
						t.Fatal("Claude registered the OpenCode-only plugin")
					}
				}
				if !sawPlugin {
					t.Fatal("Claude did not load the synced check-demo command in a clean HOME")
				}
			case "req-mcp-1":
				for _, srv := range resp.Response.Response.MCPServers {
					if srv.Name == "review" && srv.Scope == "dynamic" {
						sawReview = true
					}
				}
			}
			if sawPlugin && sawReview {
				break
			}
		}
		if err := sc.Err(); err != nil {
			t.Fatal(err)
		}
		if !sawPlugin {
			t.Fatal("missing Claude initialize response for the plugin probe")
		}
		if !sawReview {
			t.Fatalf("real claude mcp_status control channel did not report Profile MCP server 'review' (scope=dynamic); argv=%v", streamCmd.Args)
		}
	}
}

func jsonString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
