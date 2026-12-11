package runner

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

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

func buildOpencodeProviderEntry(route string, entry managedModelEntry, ensureModel string) map[string]any {
	key := entry.PlaceholderAPIKey
	if key == "" {
		key = "agent-studio-egress-managed"
	}
	modelsMap := make(map[string]any, len(entry.Models)+1)
	for _, item := range entry.Models {
		switch v := item.(type) {
		case string:
			if v != "" {
				modelsMap[v] = map[string]any{"name": v}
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
			mObj := map[string]any{"name": name}
			if cw, ok := v["contextWindow"]; ok {
				outLim := v["maxTokens"]
				if outLim == nil {
					outLim = 8192
				}
				mObj["limit"] = map[string]any{"context": cw, "output": outLim}
			}
			if efforts, ok := v["reasoningEfforts"].([]any); ok && len(efforts) > 0 {
				variants := make(map[string]any, len(efforts))
				for _, rawEff := range efforts {
					if eff, ok := rawEff.(string); ok && eff != "" {
						if spec, mapped := opencodeVariantSpec(entry.API, eff); mapped {
							variants[eff] = spec
						}
					}
				}
				if len(variants) > 0 {
					mObj["variants"] = variants
				}
			}
			modelsMap[id] = mObj
		}
	}
	if ensureModel != "" {
		if _, exists := modelsMap[ensureModel]; !exists {
			modelsMap[ensureModel] = map[string]any{"name": ensureModel}
		}
	}
	return map[string]any{
		"npm":  opencodeNPMAdapter(entry.API),
		"name": route,
		"options": map[string]any{
			"baseURL": entry.BaseURL,
			"apiKey":  key,
		},
		"models": modelsMap,
	}
}

func bareOpencodeModel(route, upstreamModel string) string {
	if route == "" || upstreamModel == "" {
		return ""
	}
	bare := strings.TrimPrefix(upstreamModel, route+"/")
	if bare != "" && bare != upstreamModel {
		return bare
	}
	if bare != "" && !strings.Contains(bare, "/") {
		return bare
	}
	return ""
}

// buildOpencodeConfigJSON builds a self-contained single-provider OpenCode JSON config (used by legacy unit helpers).
func buildOpencodeConfigJSON(route string, entry managedModelEntry, upstreamModel string) string {
	bare := bareOpencodeModel(route, upstreamModel)
	doc := map[string]any{
		"$schema":  "https://opencode.ai/config.json",
		"provider": map[string]any{route: buildOpencodeProviderEntry(route, entry, bare)},
	}
	if bare != "" {
		doc["model"] = route + "/" + bare
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		return ""
	}
	return string(raw)
}

// buildManagedOpencodeConfigJSON merges ALL Profile providers, MCP servers (with bare-host loopback auth),
// and plugins (rewriting container paths to host paths when !inContainer) so neither bare-host nor container
// OpenCode loses MCP servers, plugins, or secondary providers when OPENCODE_CONFIG_CONTENT is set (#59).
func buildManagedOpencodeConfigJSON(
	managedDir string,
	inContainer bool,
	selectedRoute string,
	selectedEntry *managedModelEntry,
	upstreamModel string,
	hostGW HostGatewayFunc,
) (string, error) {
	models := loadManagedModels(managedDir)
	mf, hasMF := loadFullManagedManifest(managedDir)
	var gwBase, gwToken string
	if !inContainer && hostGW != nil {
		gwBase, gwToken = hostGW()
		gwBase = strings.TrimRight(strings.TrimSpace(gwBase), "/")
	}

	providers := make(map[string]any, len(models)+1)
	names := make([]string, 0, len(models))
	for k := range models {
		names = append(names, k)
	}
	sort.Strings(names)
	bare := bareOpencodeModel(selectedRoute, upstreamModel)
	for _, route := range names {
		if route == selectedRoute && selectedEntry != nil {
			providers[route] = buildOpencodeProviderEntry(route, *selectedEntry, bare)
			continue
		}
		entry := models[route]
		if !inContainer {
			if gwBase == "" {
				continue
			}
			entry.BaseURL = gwBase + "/_llm/" + url.PathEscape(route)
			if gwToken != "" {
				entry.PlaceholderAPIKey = gwToken
			}
		}
		providers[route] = buildOpencodeProviderEntry(route, entry, "")
	}
	if selectedRoute != "" && selectedEntry != nil {
		if _, exists := providers[selectedRoute]; !exists {
			providers[selectedRoute] = buildOpencodeProviderEntry(selectedRoute, *selectedEntry, bare)
		}
	}

	mcpMap := make(map[string]any)
	if hasMF {
		for _, name := range sortedMapKeys(mf.MCPServers) {
			srv := mf.MCPServers[name]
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
				mcpMap[name] = entry
				continue
			}
			if inContainer {
				mcpMap[name] = map[string]any{"type": "remote", "url": srv.URL}
				continue
			}
			if gwBase == "" || gwToken == "" {
				return "", fmt.Errorf("host-mcp-route-unavailable: bare-host opencode cannot reach remote MCP server %q without an active host loopback gateway", name)
			}
			mcpMap[name] = map[string]any{
				"type":    "remote",
				"url":     gwBase + "/_mcp/" + url.PathEscape(name),
				"headers": map[string]string{"Authorization": "Bearer " + gwToken},
			}
		}
	}

	plugins := make([]string, 0)
	if hasMF {
		const prefix = containerManagedRoot + "/"
		for _, pl := range mf.Plugins {
			if !pl.Enabled {
				continue
			}
			if pl.Backend != "" && proto.NormalizeBackend(proto.BackendName(pl.Backend)) != proto.BackendOpencode {
				continue
			}
			if pl.LocalPath != "" {
				if inContainer {
					plugins = append(plugins, pl.LocalPath)
				} else if strings.HasPrefix(pl.LocalPath, prefix) {
					hostPlugin := filepath.Join(managedDir, filepath.FromSlash(strings.TrimPrefix(pl.LocalPath, prefix)))
					if _, statErr := os.Stat(hostPlugin); statErr == nil {
						plugins = append(plugins, hostPlugin)
					}
				} else {
					plugins = append(plugins, pl.LocalPath)
				}
			} else if pl.SourceKind != "github" && pl.SourceKind != "gitlab" && pl.SourceKind != "git" {
				plugins = append(plugins, pl.Name)
			}
		}
	}

	if len(providers) == 0 && len(mcpMap) == 0 && len(plugins) == 0 {
		return "", nil
	}
	doc := map[string]any{
		"$schema": "https://opencode.ai/config.json",
	}
	if len(providers) > 0 {
		doc["provider"] = providers
	}
	if len(mcpMap) > 0 {
		doc["mcp"] = mcpMap
	}
	if len(plugins) > 0 {
		doc["plugin"] = plugins
	}
	if selectedRoute != "" && bare != "" {
		doc["model"] = selectedRoute + "/" + bare
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}
