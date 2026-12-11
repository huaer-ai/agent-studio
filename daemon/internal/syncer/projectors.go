package syncer

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

const placeholderKey = "agent-studio-egress-managed"

// stageBackendProjections renders non-secret native configuration files for all 5 AgentBackends
// and a gateway-backed gitconfig into staged temp files without publishing any live file yet (I10).
func (s *Syncer) stageBackendProjections(dirMode os.FileMode, m Manifest, content proto.ProfileContent) ([]stagedFile, error) {
	backendsRoot := filepath.Join(s.managedDir, "backends")
	if err := ensureDirMode(backendsRoot, dirMode); err != nil {
		return nil, err
	}
	for _, b := range []string{"claude-code", "codex", "opencode", "agy", "dsh"} {
		if err := ensureDirMode(filepath.Join(backendsRoot, b), dirMode); err != nil {
			return nil, err
		}
	}
	var out []stagedFile
	cleanup := func() {
		for _, sf := range out {
			_ = os.Remove(sf.tmpPath)
		}
	}
	steps := []func() (stagedFile, error){
		func() (stagedFile, error) { return s.stageClaudeConfig(filepath.Join(backendsRoot, "claude-code", "settings.json"), m) },
		func() (stagedFile, error) { return s.stageClaudeMCPConfig(filepath.Join(backendsRoot, "claude-code", "mcp-servers.json"), m) },
		func() (stagedFile, error) { return s.stageCodexConfig(filepath.Join(backendsRoot, "codex", "config.toml"), m) },
		func() (stagedFile, error) { return s.stageOpencodeConfig(filepath.Join(backendsRoot, "opencode", "opencode.json"), m) },
		func() (stagedFile, error) { return s.stageAgyConfig(filepath.Join(backendsRoot, "agy", "config.json"), m) },
		func() (stagedFile, error) { return s.stageDshConfig(filepath.Join(backendsRoot, "dsh", "config.json"), m) },
		func() (stagedFile, error) { return s.stageGitConfig(filepath.Join(s.managedDir, "gitconfig"), content) },
	}
	for _, step := range steps {
		sf, err := step()
		if err != nil {
			cleanup()
			return nil, err
		}
		out = append(out, sf)
	}
	return out, nil
}

func mcpForBackend(all map[string]MaterializedMCPServer, backend string) map[string]any {
	out := make(map[string]any)
	for name, srv := range all {
		if len(srv.Backends) > 0 && !slices.Contains(srv.Backends, backend) {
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
			out[name] = entry
		} else {
			out[name] = map[string]any{"type": srv.Transport, "url": srv.URL}
		}
	}
	return out
}

func pluginsForBackend(all []MaterializedPlugin, backend string) []MaterializedPlugin {
	out := make([]MaterializedPlugin, 0)
	for _, pl := range all {
		if !pl.Enabled {
			continue
		}
		if pl.Backend == "" || pl.Backend == backend {
			out = append(out, pl)
		}
	}
	return out
}

func claudePluginKey(pl MaterializedPlugin) string {
	if pl.Marketplace != "" && !strings.Contains(pl.Name, "@") {
		return pl.Name + "@" + pl.Marketplace
	}
	return pl.Name
}

func (s *Syncer) stageClaudeConfig(path string, m Manifest) (stagedFile, error) {
	// Never duplicate runner-selected ANTHROPIC_BASE_URL/ANTHROPIC_API_KEY in shared settings.json,
	// because Claude Code applies --settings env ON TOP OF process cmd.Env and would clobber bare-host
	// loopback routes or explicit caller endpoint overrides.
	env := make(map[string]string, len(m.Env))
	for k, v := range m.Env {
		if k == "ANTHROPIC_BASE_URL" || k == "ANTHROPIC_API_KEY" || k == "ANTHROPIC_AUTH_TOKEN" {
			continue
		}
		env[k] = v
	}
	// Claude Code settings contract requires enabledPlugins to be an object mapping plugin ID -> bool.
	// Skip git plugins that failed to materialize (#48).
	enabled := make(map[string]bool)
	for _, pl := range pluginsForBackend(m.Plugins, "claude-code") {
		if isGitPluginSource(pl.SourceKind) && pl.LocalPath == "" && !isSyntheticTestHost(pl.Host) {
			continue
		}
		enabled[claudePluginKey(pl)] = true
	}
	doc := map[string]any{
		"env":            env,
		"mcpServers":     mcpForBackend(m.MCPServers, "claude-code"),
		"enabledPlugins": enabled,
	}
	return stageJSONAtomic(path, doc)
}

func (s *Syncer) stageClaudeMCPConfig(path string, m Manifest) (stagedFile, error) {
	doc := map[string]any{
		"mcpServers": mcpForBackend(m.MCPServers, "claude-code"),
	}
	return stageJSONAtomic(path, doc)
}

// CodexProviderID maps a Profile provider route name onto a non-reserved Codex [model_providers.*] ID
// so Profile names like "openai" or "ollama" never collide with Codex's built-in reserved provider IDs.
func CodexProviderID(route string) string {
	return "agent_studio_" + route
}

// QuoteTOMLString encodes a string as an RFC TOML basic string literal.
func QuoteTOMLString(s string) string {
	var b strings.Builder
	b.Grow(len(s) + 2)
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '\\':
			b.WriteString(`\\`)
		case '"':
			b.WriteString(`\"`)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 0x20 || r == 0x7f {
				fmt.Fprintf(&b, `\u%04X`, r)
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteByte('"')
	return b.String()
}

func (s *Syncer) stageCodexConfig(path string, m Manifest) (stagedFile, error) {
	var b strings.Builder
	b.WriteString("# Generated by agent-studio-daemon (non-secret egress gateway projection)\n")
	names := sortedKeys(m.Models)
	for _, name := range names {
		route := m.Models[name]
		// Real codex-cli 0.173+ rejects wire_api = "chat"; only project supported openai-responses providers.
		if route.API != "openai-responses" {
			continue
		}
		fmt.Fprintf(&b, "\n[model_providers.%s]\n", FormatTOMLKey(CodexProviderID(name)))
		fmt.Fprintf(&b, "name = %s\n", QuoteTOMLString(name))
		fmt.Fprintf(&b, "base_url = %s\n", QuoteTOMLString(route.BaseURL))
		b.WriteString("env_key = \"OPENAI_API_KEY\"\n")
		b.WriteString("wire_api = \"responses\"\n")
	}
	mcpNames := sortedKeys(m.MCPServers)
	for _, name := range mcpNames {
		srv := m.MCPServers[name]
		if len(srv.Backends) > 0 && !slices.Contains(srv.Backends, "codex") {
			continue
		}
		if srv.Transport == "sse" {
			// Real codex-cli 0.173+ interprets url= exclusively as streamable_http, NOT legacy GET SSE handshake.
			if slices.Contains(srv.Backends, "codex") {
				return stagedFile{}, fmt.Errorf("incompatible-mcp-transport: codex does not support legacy sse MCP transport for server %q (use http or restrict backends)", name)
			}
			continue
		}
		key := FormatTOMLKey(name)
		fmt.Fprintf(&b, "\n[mcp_servers.%s]\n", key)
		if srv.Transport == "stdio" {
			fmt.Fprintf(&b, "command = %s\n", QuoteTOMLString(srv.Command))
			if len(srv.Args) > 0 {
				quoted := make([]string, len(srv.Args))
				for i, a := range srv.Args {
					quoted[i] = QuoteTOMLString(a)
				}
				fmt.Fprintf(&b, "args = [%s]\n", strings.Join(quoted, ", "))
			}
			if len(srv.Env) > 0 {
				fmt.Fprintf(&b, "\n[mcp_servers.%s.env]\n", key)
				for _, ek := range sortedKeys(srv.Env) {
					fmt.Fprintf(&b, "%s = %s\n", FormatTOMLKey(ek), QuoteTOMLString(srv.Env[ek]))
				}
			}
		} else {
			fmt.Fprintf(&b, "url = %s\n", QuoteTOMLString(srv.URL))
		}
	}
	return stageFileAtomic(path, []byte(b.String()))
}

func opencodeNPMAdapter(api string) string {
	switch api {
	case "anthropic-messages":
		return "@ai-sdk/anthropic"
	case "openai-responses":
		return "@ai-sdk/openai"
	case "google-generative-ai":
		return "@ai-sdk/google"
	default:
		return "@ai-sdk/openai-compatible"
	}
}

// opencodeVariantSpec maps a Profile reasoningEffort name onto real provider-specific AI SDK parameters
// so OpenCode sends actual reasoning/thinking parameters on HTTP requests (never empty no-op variants).
func opencodeVariantSpec(api, effort string) (map[string]any, bool) {
	norm := strings.ToLower(strings.TrimSpace(effort))
	switch api {
	case "openai-completions", "openai-responses":
		switch norm {
		case "minimal", "low", "medium", "high", "xhigh", "none":
			return map[string]any{"reasoningEffort": norm}, true
		}
	case "anthropic-messages":
		switch norm {
		case "minimal":
			return map[string]any{"thinking": map[string]any{"type": "enabled", "budgetTokens": 1024}}, true
		case "low":
			return map[string]any{"thinking": map[string]any{"type": "enabled", "budgetTokens": 4000}}, true
		case "medium":
			return map[string]any{"thinking": map[string]any{"type": "enabled", "budgetTokens": 8000}}, true
		case "high":
			return map[string]any{"thinking": map[string]any{"type": "enabled", "budgetTokens": 16000}}, true
		case "xhigh", "max":
			return map[string]any{"thinking": map[string]any{"type": "enabled", "budgetTokens": 32000}}, true
		case "none", "off":
			return map[string]any{"thinking": map[string]any{"type": "disabled"}}, true
		}
	case "google-generative-ai":
		switch norm {
		case "minimal", "low", "medium", "high":
			return map[string]any{"thinkingConfig": map[string]any{"thinkingLevel": norm}}, true
		case "none", "off":
			return map[string]any{"thinkingConfig": map[string]any{"thinkingBudget": 0}}, true
		}
	}
	return nil, false
}

func opencodeModelsCatalog(api string, models []any) map[string]any {
	out := make(map[string]any, len(models))
	for _, item := range models {
		switch v := item.(type) {
		case string:
			if v != "" {
				out[v] = map[string]any{"name": v}
			}
		case map[string]any:
			id, _ := v["id"].(string)
			if id == "" {
				continue
			}
			name, _ := v["name"].(string)
			if name == "" {
				name = id
			}
			entry := map[string]any{"name": name}
			if cw, ok := v["contextWindow"]; ok {
				outLim := v["maxTokens"]
				if outLim == nil {
					outLim = 8192
				}
				entry["limit"] = map[string]any{"context": cw, "output": outLim}
			}
			if efforts, ok := v["reasoningEfforts"].([]any); ok && len(efforts) > 0 {
				variants := make(map[string]any, len(efforts))
				for _, rawEff := range efforts {
					if eff, ok := rawEff.(string); ok && eff != "" {
						if spec, mapped := opencodeVariantSpec(api, eff); mapped {
							variants[eff] = spec
						}
					}
				}
				if len(variants) > 0 {
					entry["variants"] = variants
				}
			}
			out[id] = entry
		}
	}
	return out
}

func mcpForOpencode(all map[string]MaterializedMCPServer) map[string]any {
	out := make(map[string]any)
	for name, srv := range all {
		if len(srv.Backends) > 0 && !slices.Contains(srv.Backends, "opencode") {
			continue
		}
		if srv.Transport == "stdio" {
			cmd := make([]string, 0, 1+len(srv.Args))
			if srv.Command != "" {
				cmd = append(cmd, srv.Command)
			}
			cmd = append(cmd, srv.Args...)
			entry := map[string]any{"type": "local", "command": cmd}
			if len(srv.Env) > 0 {
				entry["environment"] = srv.Env
			}
			out[name] = entry
		} else {
			out[name] = map[string]any{"type": "remote", "url": srv.URL}
		}
	}
	return out
}

func (s *Syncer) stageOpencodeConfig(path string, m Manifest) (stagedFile, error) {
	providers := make(map[string]any, len(m.Models))
	for name, route := range m.Models {
		prov := map[string]any{
			"npm":  opencodeNPMAdapter(route.API),
			"name": name,
			"options": map[string]any{
				"baseURL": route.BaseURL,
				"apiKey":  placeholderKey,
			},
		}
		if catalog := opencodeModelsCatalog(route.API, route.Models); len(catalog) > 0 {
			prov["models"] = catalog
		}
		providers[name] = prov
	}
	plugins := make([]string, 0)
	for _, pl := range pluginsForBackend(m.Plugins, "opencode") {
		if pl.LocalPath != "" {
			plugins = append(plugins, pl.LocalPath)
		} else if !isGitPluginSource(pl.SourceKind) {
			plugins = append(plugins, pl.Name)
		}
	}
	doc := map[string]any{
		"$schema":  "https://opencode.ai/config.json",
		"provider": providers,
		"mcp":      mcpForOpencode(m.MCPServers),
		"plugin":   plugins,
	}
	if b, ok := m.BackendBindings["opencode"]; ok && b.Provider != "" && b.Model != "" {
		if strings.HasPrefix(b.Model, b.Provider+"/") {
			doc["model"] = b.Model
		} else {
			doc["model"] = b.Provider + "/" + b.Model
		}
	}
	return stageJSONAtomic(path, doc)
}

func (s *Syncer) stageAgyConfig(path string, m Manifest) (stagedFile, error) {
	doc := map[string]any{
		"providers":  m.Models,
		"mcpServers": mcpForBackend(m.MCPServers, "agy"),
		"plugins":    pluginsForBackend(m.Plugins, "agy"),
		"skills":     m.Skills,
	}
	return stageJSONAtomic(path, doc)
}

func (s *Syncer) stageDshConfig(path string, m Manifest) (stagedFile, error) {
	doc := map[string]any{
		"providers":  m.Models,
		"mcpServers": mcpForBackend(m.MCPServers, "dsh"),
		"skills":     m.Skills,
		"env":        m.Env,
	}
	return stageJSONAtomic(path, doc)
}

func (s *Syncer) stageGitConfig(path string, content proto.ProfileContent) (stagedFile, error) {
	hostSet := make(map[string]struct{})
	if content.Git != nil {
		for _, h := range content.Git.Hosts {
			clean, err := canonicalHttpsHost(h)
			if err != nil {
				return stagedFile{}, fmt.Errorf("invalid git host %q: %w", h, err)
			}
			if clean == "" {
				continue
			}
			hostSet[clean] = struct{}{}
		}
	}
	hosts := make([]string, 0, len(hostSet))
	for h := range hostSet {
		hosts = append(hosts, h)
	}
	sort.Strings(hosts)

	var b strings.Builder
	b.WriteString("# Managed by agent-studio-daemon: routes Git HTTPS via container-external Egress Gateway (I10)\n")
	for _, h := range hosts {
		fmt.Fprintf(&b, "[url \"http://127.0.0.1:18080/_git/%s/\"]\n", h)
		fmt.Fprintf(&b, "\tinsteadOf = https://%s/\n", h)
		fmt.Fprintf(&b, "\tinsteadOf = https://git@%s/\n", h)
		fmt.Fprintf(&b, "\tinsteadOf = https://x-access-token@%s/\n", h)
		fmt.Fprintf(&b, "\tinsteadOf = https://oauth2@%s/\n", h)
		fmt.Fprintf(&b, "\tinsteadOf = git@%s:\n", h)
		fmt.Fprintf(&b, "\tinsteadOf = ssh://git@%s/\n", h)
	}
	return stageFileAtomic(path, []byte(b.String()))
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// FormatTOMLKey emits a lossless TOML table key: bare when valid [A-Za-z0-9_-]+, quoted otherwise
// so distinct Profile names such as "a.b" and "a_b" never collide into duplicate TOML tables.
func FormatTOMLKey(s string) string {
	if s == "" {
		return QuoteTOMLString("")
	}
	for _, r := range s {
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_') {
			return QuoteTOMLString(s)
		}
	}
	return s
}
