package runner

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

const (
	containerManagedRoot = "/etc/agent-studio/managed"
	containerCodexHome   = "/var/lib/agent-studio/state/.codex"
	hostGatewayTokenEnv  = "AGENT_STUDIO_HOST_GATEWAY_TOKEN"
)

// SandboxCodexSetupFunc verifies or migrates <agentStateDir>/.codex/config.toml for a sandbox envID
// using symlink-safe FD operations without rebuilding the container or losing session state.
type SandboxCodexSetupFunc func(ctx context.Context, envID string) error

func loadFullManagedManifest(managedDir string) (syncer.Manifest, bool) {
	var mf syncer.Manifest
	if managedDir == "" {
		return mf, false
	}
	raw, err := os.ReadFile(filepath.Join(managedDir, "manifest.json"))
	if err != nil {
		return mf, false
	}
	if json.Unmarshal(raw, &mf) != nil {
		return syncer.Manifest{}, false
	}
	return mf, true
}

func writeFileAtomicMode(path string, data []byte, mode os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err = tmp.Write(data); err == nil {
		err = tmp.Chmod(mode)
	}
	closeErr := tmp.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

func sortedMapKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func validateCodexMCPTransports(mf syncer.Manifest, hasMF bool) error {
	if !hasMF {
		return nil
	}
	for _, name := range sortedMapKeys(mf.MCPServers) {
		srv := mf.MCPServers[name]
		if len(srv.Backends) > 0 && !slices.Contains(srv.Backends, "codex") {
			continue
		}
		if srv.Transport == "sse" {
			return fmt.Errorf("incompatible-mcp-transport: codex does not support legacy sse MCP transport for server %q (use http or restrict backends)", name)
		}
	}
	return nil
}

// codexOverrideProviderID uses a prefix strictly disjoint from syncer.CodexProviderID ("agent_studio_<route>")
// so a Profile route literally named "override" can never collide with or leak env_key into explicit overrides.
const codexOverrideProviderID = "as_explicit_override"

func manifestBackendsInclude(allowed []string, target proto.BackendName) bool {
	if len(allowed) == 0 {
		return true
	}
	want := proto.NormalizeBackend(target)
	for _, b := range allowed {
		if proto.NormalizeBackend(proto.BackendName(b)) == want {
			return true
		}
	}
	return false
}

// codexProviderFlags selects the mapped Profile provider per-run via `-c model_provider=...`
// (without mutating shared CODEX_HOME defaults) and honors explicit OPENAI_BASE_URL overrides.
func codexProviderFlags(managedDir, selectedRoute string, inContainer bool, hostGW HostGatewayFunc, explicitEnv map[string]string) []string {
	models := loadManagedModels(managedDir)
	hasManagedOpenAI := false
	for _, m := range models {
		if m.API == "openai-responses" || m.API == "openai-completions" {
			hasManagedOpenAI = true
			break
		}
	}
	if !inContainer || !hasManagedOpenAI {
		if explicitURL, explicitKey := explicitProtocolEndpoint(explicitEnv, "openai-responses"); explicitURL != "" {
			flags := []string{
				"-c", "model_provider=" + syncer.QuoteTOMLString(codexOverrideProviderID),
				"-c", "model_providers." + codexOverrideProviderID + `.name="override"`,
				"-c", "model_providers." + codexOverrideProviderID + ".base_url=" + syncer.QuoteTOMLString(explicitURL),
				"-c", "model_providers." + codexOverrideProviderID + `.wire_api="responses"`,
			}
			hasKey := explicitKey != ""
			if !hasKey {
				if _, explicitlyCleared := explicitEnv["OPENAI_API_KEY"]; !explicitlyCleared {
					if inContainer {
						hasKey = hasManagedOpenAI
					} else {
						hasKey = strings.TrimSpace(os.Getenv("OPENAI_API_KEY")) != ""
					}
				}
			}
			if hasKey {
				flags = append(flags, "-c", "model_providers."+codexOverrideProviderID+`.env_key="OPENAI_API_KEY"`)
			}
			return flags
		}
	}
	if managedDir == "" {
		return nil
	}
	if !inContainer {
		if _, customHome := explicitEnv["CODEX_HOME"]; customHome {
			return nil
		}
	}
	if _, err := os.Stat(filepath.Join(managedDir, "backends", "codex", "config.toml")); err != nil {
		return nil
	}
	if !inContainer {
		if hostGW == nil {
			return nil
		}
		if baseURL, _ := hostGW(); strings.TrimSpace(baseURL) == "" {
			return nil
		}
	}
	route := selectedRoute
	if route == "" {
		route = defaultProtocolRoute(models, proto.BackendCodex)
	}
	entry, ok := models[route]
	if route == "" || !ok || entry.API != "openai-responses" {
		return nil
	}
	return []string{"-c", "model_provider=" + syncer.QuoteTOMLString(syncer.CodexProviderID(route))}
}

// prepareManagedCodexHome configures a writable CODEX_HOME for Codex without mutating ~/.codex.
//   - Container mode: verifies/migrates /var/lib/agent-studio/state/.codex/config.toml symlink via sandboxSetup.
//   - Bare-host mode: renders <parent>/runtime/codex-home/config.toml targeting the authenticated host
//     loopback gateway (never container-only 127.0.0.1:18080) and injects the bearer token via env var only.
func prepareManagedCodexHome(
	ctx context.Context,
	managedDir string,
	inContainer bool,
	envID string,
	hostGW HostGatewayFunc,
	sandboxSetup SandboxCodexSetupFunc,
) (codexHome string, gatewayToken string, err error) {
	if managedDir == "" {
		return "", "", nil
	}
	mf, hasMF := loadFullManagedManifest(managedDir)
	if err := validateCodexMCPTransports(mf, hasMF); err != nil {
		return "", "", err
	}
	hostCfg := filepath.Join(managedDir, "backends", "codex", "config.toml")
	if _, statErr := os.Stat(hostCfg); statErr != nil {
		return "", "", nil
	}
	if inContainer {
		if sandboxSetup != nil && strings.TrimSpace(envID) != "" {
			if setupErr := sandboxSetup(ctx, envID); setupErr != nil {
				return "", "", setupErr
			}
		}
		return containerCodexHome, "", nil
	}

	var baseURL, token string
	if hostGW != nil {
		baseURL, token = hostGW()
		baseURL = strings.TrimRight(baseURL, "/")
	}

	var b strings.Builder
	b.WriteString("# Generated by agent-studio-daemon for bare-host Codex (authenticated loopback gateway)\n")
	usedLoopback := false
	if hasMF {
		if baseURL != "" {
			for _, name := range sortedMapKeys(mf.Models) {
				route := mf.Models[name]
				if route.API != "openai-responses" {
					continue
				}
				usedLoopback = true
				fmt.Fprintf(&b, "\n[model_providers.%s]\n", syncer.FormatTOMLKey(syncer.CodexProviderID(name)))
				fmt.Fprintf(&b, "name = %s\n", syncer.QuoteTOMLString(name))
				fmt.Fprintf(&b, "base_url = %s\n", syncer.QuoteTOMLString(baseURL+"/_llm/"+url.PathEscape(name)))
				fmt.Fprintf(&b, "env_key = %s\n", syncer.QuoteTOMLString(hostGatewayTokenEnv))
				b.WriteString("wire_api = \"responses\"\n")
			}
		}
		for _, name := range sortedMapKeys(mf.MCPServers) {
			srv := mf.MCPServers[name]
			if len(srv.Backends) > 0 && !slices.Contains(srv.Backends, "codex") {
				continue
			}
			key := syncer.FormatTOMLKey(name)
			if srv.Transport != "stdio" {
				if baseURL == "" || token == "" {
					return "", "", fmt.Errorf("host-mcp-route-unavailable: bare-host codex cannot reach remote MCP server %q without an active host loopback gateway", name)
				}
				usedLoopback = true
				fmt.Fprintf(&b, "\n[mcp_servers.%s]\n", key)
				fmt.Fprintf(&b, "url = %s\n", syncer.QuoteTOMLString(baseURL+"/_mcp/"+url.PathEscape(name)))
				fmt.Fprintf(&b, "bearer_token_env_var = %s\n", syncer.QuoteTOMLString(hostGatewayTokenEnv))
				continue
			}
			fmt.Fprintf(&b, "\n[mcp_servers.%s]\n", key)
			fmt.Fprintf(&b, "command = %s\n", syncer.QuoteTOMLString(srv.Command))
			if len(srv.Args) > 0 {
				quoted := make([]string, len(srv.Args))
				for i, a := range srv.Args {
					quoted[i] = syncer.QuoteTOMLString(a)
				}
				fmt.Fprintf(&b, "args = [%s]\n", strings.Join(quoted, ", "))
			}
			if len(srv.Env) > 0 {
				fmt.Fprintf(&b, "\n[mcp_servers.%s.env]\n", key)
				for _, ek := range sortedMapKeys(srv.Env) {
					fmt.Fprintf(&b, "%s = %s\n", syncer.FormatTOMLKey(ek), syncer.QuoteTOMLString(srv.Env[ek]))
				}
			}
		}
	}

	codexHome = filepath.Join(filepath.Dir(filepath.Clean(managedDir)), "runtime", "codex-home")
	if err := os.MkdirAll(codexHome, 0o700); err != nil {
		return "", "", err
	}
	if err := os.Chmod(codexHome, 0o700); err != nil {
		return "", "", err
	}
	if err := writeFileAtomicMode(filepath.Join(codexHome, "config.toml"), []byte(b.String()), 0o600); err != nil {
		return "", "", err
	}
	if usedLoopback {
		return codexHome, token, nil
	}
	return codexHome, "", nil
}

func managedClaudeSettingsPath(managedDir string, inContainer bool) string {
	if managedDir == "" {
		return ""
	}
	hostPath := filepath.Join(managedDir, "backends", "claude-code", "settings.json")
	if _, err := os.Stat(hostPath); err != nil {
		return ""
	}
	if inContainer {
		return containerManagedRoot + "/backends/claude-code/settings.json"
	}
	return hostPath
}

func claudeNeedsHostMCPGateway(managedDir string) bool {
	mf, hasMF := loadFullManagedManifest(managedDir)
	if !hasMF {
		return false
	}
	for _, srv := range mf.MCPServers {
		if !manifestBackendsInclude(srv.Backends, proto.BackendClaudeCode) {
			continue
		}
		if srv.Transport != "stdio" {
			return true
		}
	}
	return false
}

func buildClaudeMCPConfigArg(managedDir string, inContainer bool, hostGW HostGatewayFunc, mf syncer.Manifest, hasMF bool, allowedMCP []string) (string, bool, error) {
	restrictMCP := len(allowedMCP) > 0
	var allowSet map[string]struct{}
	if restrictMCP {
		allowSet = make(map[string]struct{}, len(allowedMCP))
		for _, name := range allowedMCP {
			allowSet[name] = struct{}{}
		}
	}
	if !hasMF {
		if restrictMCP {
			return `{"mcpServers":{}}`, false, nil
		}
		return "", false, nil
	}
	servers := make(map[string]any)
	hasRemote := false
	var baseURL, token string
	if !inContainer && hostGW != nil {
		baseURL, token = hostGW()
		baseURL = strings.TrimRight(baseURL, "/")
	}
	for _, name := range sortedMapKeys(mf.MCPServers) {
		if restrictMCP {
			if _, ok := allowSet[name]; !ok {
				continue
			}
		}
		srv := mf.MCPServers[name]
		if !manifestBackendsInclude(srv.Backends, proto.BackendClaudeCode) {
			continue
		}
		if srv.Transport == "stdio" {
			args := srv.Args
			if args == nil {
				args = []string{}
			}
			entry := map[string]any{"command": srv.Command, "args": args}
			if len(srv.Env) > 0 {
				entry["env"] = srv.Env
			}
			servers[name] = entry
			continue
		}
		hasRemote = true
		if inContainer {
			servers[name] = map[string]any{"type": srv.Transport, "url": srv.URL}
			continue
		}
		if baseURL == "" || token == "" {
			return "", false, fmt.Errorf("host-mcp-route-unavailable: bare-host claude-code cannot reach remote MCP server %q without an active host loopback gateway", name)
		}
		// Use ${ENV_VAR} expansion so the host gateway bearer token NEVER appears in process argv (cmd.Args).
		servers[name] = map[string]any{
			"type":    srv.Transport,
			"url":     baseURL + "/_mcp/" + url.PathEscape(name),
			"headers": map[string]string{"Authorization": "Bearer ${" + hostGatewayTokenEnv + "}"},
		}
	}
	if restrictMCP {
		raw, err := json.Marshal(map[string]any{"mcpServers": servers})
		if err != nil {
			return "", false, err
		}
		return string(raw), hasRemote, nil
	}
	if len(servers) == 0 {
		return "", false, nil
	}
	hostMCPPath := filepath.Join(managedDir, "backends", "claude-code", "mcp-servers.json")
	if inContainer {
		if _, err := os.Stat(hostMCPPath); err == nil {
			return containerManagedRoot + "/backends/claude-code/mcp-servers.json", false, nil
		}
		return containerManagedRoot + "/backends/claude-code/settings.json", false, nil
	}
	if !hasRemote {
		if _, err := os.Stat(hostMCPPath); err == nil {
			return hostMCPPath, false, nil
		}
	}
	raw, err := json.Marshal(map[string]any{"mcpServers": servers})
	if err != nil {
		return "", false, err
	}
	return string(raw), hasRemote, nil
}

// claudeManagedFlags returns the native Claude Code CLI flags (--mcp-config, --settings, repeatable --plugin-dir)
// required for Claude 2.1.x to load Profile MCP servers, honor enabledPlugins switches, and discover local Git plugins.
// Note: --mcp-config is emitted BEFORE --settings so commander's variadic --mcp-config never swallows positional prompt.
func claudeManagedFlags(managedDir string, inContainer bool, hostGW HostGatewayFunc, allowedMCP []string) (flags []string, hasMCP bool, hasTrailingFlag bool, err error) {
	if managedDir == "" {
		if len(allowedMCP) > 0 {
			return []string{"--mcp-config", `{"mcpServers":{}}`, "--strict-mcp-config"}, true, true, nil
		}
		return nil, false, false, nil
	}
	mf, hasMF := loadFullManagedManifest(managedDir)
	mcpArg, _, mcpErr := buildClaudeMCPConfigArg(managedDir, inContainer, hostGW, mf, hasMF, allowedMCP)
	if mcpErr != nil {
		return nil, false, false, mcpErr
	}
	if mcpArg != "" {
		flags = append(flags, "--mcp-config", mcpArg)
		if len(allowedMCP) > 0 {
			flags = append(flags, "--strict-mcp-config")
			hasTrailingFlag = true
		}
		hasMCP = true
	}
	if settingsPath := managedClaudeSettingsPath(managedDir, inContainer); settingsPath != "" {
		flags = append(flags, "--settings", settingsPath)
		hasTrailingFlag = true
	}
	seen := make(map[string]struct{})
	const prefix = containerManagedRoot + "/"
	for _, pl := range mf.Plugins {
		if !pl.Enabled || pl.LocalPath == "" {
			continue
		}
		if pl.Backend != "" && proto.NormalizeBackend(proto.BackendName(pl.Backend)) != proto.BackendClaudeCode {
			continue
		}
		if !strings.HasPrefix(pl.LocalPath, prefix) {
			continue
		}
		rel := strings.TrimPrefix(pl.LocalPath, prefix)
		hostPluginDir := filepath.Join(managedDir, filepath.FromSlash(rel))
		if st, stErr := os.Stat(hostPluginDir); stErr != nil || !st.IsDir() {
			continue
		}
		effective := hostPluginDir
		if inContainer {
			effective = pl.LocalPath
		}
		if _, dup := seen[effective]; dup {
			continue
		}
		seen[effective] = struct{}{}
		flags = append(flags, "--plugin-dir", effective)
		hasTrailingFlag = true
	}
	return flags, hasMCP, hasTrailingFlag, nil
}
