package runner

import (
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
		MCPServers: map[string]proto.MCPServerSpec{
			"review": {Transport: "stdio", Command: "node", Args: []string{"server.mjs", "--stdio"}, Backends: []string{"codex"}},
			"a.b":    {Transport: "stdio", Command: "node", Args: []string{"ab.mjs"}, Backends: []string{"codex"}},
			"a_b":    {Transport: "stdio", Command: "node", Args: []string{"a_b.mjs"}, Backends: []string{"codex"}},
		},
	}); err != nil || len(warnings) != 0 {
		t.Fatalf("syncer.Sync failed: warnings=%v err=%v", warnings, err)
	}

	sup := NewSupervisor().WithManagedDir(managedDir)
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

	s := syncer.New(managedDir).WithCacheDir(cacheDir).WithFetcher(syncer.GitFetcher{Timeout: 10 * time.Second})
	if _, warnings, err := s.SyncWithSecrets(context.Background(), "p-claude", "d-1", proto.ProfileContent{
		Plugins: []proto.PluginSpec{
			{Name: "preinstalled-demo", Backend: "claude-code", SourceKind: "marketplace", Marketplace: "corp-market"},
			{Name: "check-demo", Backend: "claude-code", SourceKind: "git", Source: "file://" + claudeRepo, Ref: "main"},
			{Name: "oc-only", Backend: "opencode", SourceKind: "git", Source: "file://" + ocRepo, Ref: "main"},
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
	if !slices.Equal(flags, []string{"--settings", wantSettings, "--plugin-dir", wantPluginDir}) {
		t.Fatalf("unexpected production Claude flags: got %v (full args=%v)", flags, cmd.Args)
	}

	// Container mode maps both --settings and --plugin-dir into /etc/agent-studio/managed/... and excludes opencode-only plugins.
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
	}) {
		t.Fatalf("unexpected container Claude flags: %v", ctrFlags)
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
		withProdFlags := runPluginList(preHome, flags)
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
		cleanList := runPluginList(cleanHome, flags)
		if p, ok := findPlug(cleanList, "check-demo@inline"); !ok || !p.Enabled {
			t.Fatalf("clean HOME with production --plugin-dir must discover check-demo@inline enabled=true, got %+v", cleanList)
		}
	}
}

func jsonString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
