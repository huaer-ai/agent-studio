package runner

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

// HostGatewayFunc returns a reachable daemon-private loopback base URL and auth token for bare-host runs.
type HostGatewayFunc func() (baseURL, token string)

// DockerHostFunc returns the pinned Docker engine endpoint shared with sandbox.Manager.
type DockerHostFunc func(context.Context) (string, error)

type managedBackendBinding struct {
	Provider        string `json:"provider"`
	Model           string `json:"model"`
	ReasoningEffort string `json:"reasoningEffort,omitempty"`
}

type managedManifestEnv struct {
	Env             map[string]string                `json:"env"`
	BackendBindings map[string]managedBackendBinding `json:"backend_bindings,omitempty"`
}

type managedModelEntry struct {
	API               string `json:"api"`
	BaseURL           string `json:"baseURL"`
	PlaceholderAPIKey string `json:"placeholderApiKey"`
	Models            []any  `json:"models,omitempty"`
}

func loadManagedManifest(managedDir string) managedManifestEnv {
	var mf managedManifestEnv
	if managedDir == "" {
		return mf
	}
	if raw, err := os.ReadFile(filepath.Join(managedDir, "manifest.json")); err == nil {
		_ = json.Unmarshal(raw, &mf)
	}
	return mf
}

func loadManagedModels(managedDir string) map[string]managedModelEntry {
	if managedDir == "" {
		return nil
	}
	raw, err := os.ReadFile(filepath.Join(managedDir, "models.json"))
	if err != nil {
		return nil
	}
	var models map[string]managedModelEntry
	if json.Unmarshal(raw, &models) != nil {
		return nil
	}
	return models
}

func bindingForBackend(bindings map[string]managedBackendBinding, backend proto.BackendName) (managedBackendBinding, bool) {
	if b, ok := bindings[string(backend)]; ok && b.Provider != "" && b.Model != "" {
		return b, true
	}
	if backend == proto.BackendClaudeCode {
		if b, ok := bindings["claude"]; ok && b.Provider != "" && b.Model != "" {
			return b, true
		}
	}
	return managedBackendBinding{}, false
}

func defaultProtocolRoute(models map[string]managedModelEntry, backend proto.BackendName) string {
	names := make([]string, 0, len(models))
	for k := range models {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, k := range names {
		if backendCompatibleAPI(backend, models[k].API) {
			return k
		}
	}
	return ""
}

func modelEntryHasID(models []any, want string) bool {
	for _, item := range models {
		switch v := item.(type) {
		case string:
			if v == want {
				return true
			}
		case map[string]any:
			if id, ok := v["id"].(string); ok && id == want {
				return true
			}
		}
	}
	return false
}

func backendCompatibleAPI(backend proto.BackendName, api string) bool {
	switch backend {
	case proto.BackendClaudeCode:
		return api == "anthropic-messages"
	case proto.BackendCodex:
		// Real codex-cli 0.173+ dropped wire_api="chat" and only supports openai-responses.
		return api == "openai-responses"
	default:
		return true
	}
}

func explicitProtocolEndpoint(env map[string]string, api string) (baseURL, apiKey string) {
	switch api {
	case "anthropic-messages":
		return env["ANTHROPIC_BASE_URL"], env["ANTHROPIC_API_KEY"]
	case "openai-responses", "openai-completions":
		return env["OPENAI_BASE_URL"], env["OPENAI_API_KEY"]
	case "google-generative-ai":
		return env["GEMINI_API_BASE_URL"], env["GEMINI_API_KEY"]
	default:
		return "", ""
	}
}

// selectModelRoute maps a selected "<route>/<model>", bare "<model>", or Profile backend_bindings
// against managedDir/models.json + manifest.json so requests target the exact provider route and model ID.
func selectModelRoute(managedDir string, backend proto.BackendName, rawModel, rawEffort string) (selectedRoute, upstreamModel, effectiveModel, effectiveEffort string, err error) {
	effectiveEffort = rawEffort
	models := loadManagedModels(managedDir)
	if rawModel == "" {
		mf := loadManagedManifest(managedDir)
		if b, ok := bindingForBackend(mf.BackendBindings, backend); ok {
			if strings.HasPrefix(b.Model, b.Provider+"/") {
				rawModel = b.Model
			} else {
				rawModel = b.Provider + "/" + b.Model
			}
			if effectiveEffort == "" && b.ReasoningEffort != "" {
				effectiveEffort = b.ReasoningEffort
			}
		} else {
			return "", "", "", effectiveEffort, nil
		}
	}
	if route, bare, hasSlash := strings.Cut(rawModel, "/"); hasSlash && (route == "subscription" || strings.HasPrefix(route, subscriptionRoutePrefix)) {
		if strings.TrimSpace(bare) == "" {
			return "", "", "", "", fmt.Errorf("empty model id for subscription route %q", route)
		}
		subRoute, subErr := subscriptionRouteForBackend(route, backend)
		if subErr != nil {
			return "", "", "", "", subErr
		}
		eff := "subscription/" + bare
		if route != "subscription" {
			eff = subRoute + "/" + bare
		}
		return subRoute, bare, eff, effectiveEffort, nil
	}
	if len(models) == 0 {
		return "", rawModel, rawModel, effectiveEffort, nil
	}
	if route, bare, hasSlash := strings.Cut(rawModel, "/"); hasSlash && route != "" {
		if entry, ok := models[route]; ok {
			if bare == "" {
				return "", "", "", "", fmt.Errorf("empty model id for provider route %q", route)
			}
			if !backendCompatibleAPI(backend, entry.API) {
				return "", "", "", "", fmt.Errorf("provider %q (%s) is incompatible with backend %s", route, entry.API, backend)
			}
			if backend == proto.BackendOpencode {
				return route, rawModel, rawModel, effectiveEffort, nil
			}
			return route, bare, route + "/" + bare, effectiveEffort, nil
		}
	}
	names := make([]string, 0, len(models))
	for k := range models {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, k := range names {
		if backendCompatibleAPI(backend, models[k].API) && modelEntryHasID(models[k].Models, rawModel) {
			if backend == proto.BackendOpencode {
				return k, k + "/" + rawModel, k + "/" + rawModel, effectiveEffort, nil
			}
			return k, rawModel, rawModel, effectiveEffort, nil
		}
	}
	if backend == proto.BackendOpencode {
		if route, bare, hasSlash := strings.Cut(rawModel, "/"); hasSlash && route == "opencode" && strings.TrimSpace(bare) != "" {
			return "", rawModel, rawModel, effectiveEffort, nil
		}
	}
	if route, _, hasSlash := strings.Cut(rawModel, "/"); hasSlash && route != "" {
		return "", "", "", "", fmt.Errorf("unknown model provider route %q", route)
	}
	return "", rawModel, rawModel, effectiveEffort, nil
}

// resolveConfirmedACPModel compares confirmed against effectiveModel, upstreamModel, and route+"/"+upstreamModel.
// On match, preserves selected route (never misparsing "/" inside upstream IDs like "org/third" as a provider).
func resolveConfirmedACPModel(confirmed, route, upstreamModel, effectiveModel string) (string, string, bool) {
	if confirmed == "" {
		return "", "", false
	}
	qualified := ""
	if route != "" && upstreamModel != "" {
		qualified = route + "/" + upstreamModel
		if strings.HasPrefix(upstreamModel, route+"/") {
			qualified = upstreamModel
		}
	}
	if confirmed == effectiveModel || (upstreamModel != "" && confirmed == upstreamModel) || (qualified != "" && confirmed == qualified) {
		if effectiveModel != "" {
			return effectiveModel, route, false
		}
		return confirmed, route, false
	}
	confirmedRoute := ""
	if idx := strings.IndexByte(confirmed, '/'); idx > 0 {
		confirmedRoute = confirmed[:idx]
	}
	return confirmed, confirmedRoute, true
}

// resolveEffectiveBoundRoute derives a run's bound provider route strictly from the actual final env
// built for the subprocess (single source of truth for both container and bare-host runs).
func resolveEffectiveBoundRoute(managedDir string, backend proto.BackendName, inContainer bool, selectedRoute string, merged map[string]string, hostGW HostGatewayFunc) string {
	if isSubscriptionRoute(selectedRoute) {
		return selectedRoute
	}
	if managedDir == "" {
		return selectedRoute
	}
	models := loadManagedModels(managedDir)
	if len(models) == 0 {
		return selectedRoute
	}
	if backend == proto.BackendOpencode {
		if selectedRoute != "" {
			if _, ok := models[selectedRoute]; ok {
				return selectedRoute
			}
		}
		// Unbound OpenCode selects its provider from workspace config & ACP handshake, never generic protocol env vars.
		return ""
	}
	effectiveEnv := func(key string) string {
		if v, ok := merged[key]; ok {
			return strings.TrimSpace(v)
		}
		if !inContainer {
			return strings.TrimSpace(os.Getenv(key))
		}
		return ""
	}
	gwBase := ""
	if !inContainer && hostGW != nil {
		base, _ := hostGW()
		gwBase = strings.TrimRight(strings.TrimSpace(base), "/")
	}
	urlKeyForAPI := func(api string) string {
		switch api {
		case "anthropic-messages":
			return "ANTHROPIC_BASE_URL"
		case "openai-responses", "openai-completions":
			return "OPENAI_BASE_URL"
		case "google-generative-ai":
			return "GEMINI_API_BASE_URL"
		default:
			return ""
		}
	}
	routeMatchesURL := func(route string, entry managedModelEntry, url string) bool {
		if url == "" {
			return false
		}
		norm := strings.TrimRight(url, "/")
		if inContainer {
			return entry.BaseURL != "" && norm == strings.TrimRight(entry.BaseURL, "/")
		}
		return gwBase != "" && norm == gwBase+"/_llm/"+route
	}
	if selectedRoute != "" {
		if entry, ok := models[selectedRoute]; ok && backendCompatibleAPI(backend, entry.API) {
			if key := urlKeyForAPI(entry.API); key == "" || routeMatchesURL(selectedRoute, entry, effectiveEnv(key)) {
				return selectedRoute
			}
		}
	}
	var matches []string
	names := make([]string, 0, len(models))
	for k := range models {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, k := range names {
		entry := models[k]
		if !backendCompatibleAPI(backend, entry.API) {
			continue
		}
		if key := urlKeyForAPI(entry.API); key != "" && routeMatchesURL(k, entry, effectiveEnv(key)) {
			matches = append(matches, k)
		}
	}
	if len(matches) == 1 {
		return matches[0]
	}
	return ""
}

func applyModelRouteEnv(out map[string]string, entry managedModelEntry, overwrite bool) {
	key := entry.PlaceholderAPIKey
	if key == "" {
		key = "agent-studio-egress-managed"
	}
	switch entry.API {
	case "anthropic-messages":
		if _, ok := out["ANTHROPIC_BASE_URL"]; overwrite || !ok {
			out["ANTHROPIC_BASE_URL"] = entry.BaseURL
			out["ANTHROPIC_API_KEY"] = key
		}
	case "openai-responses", "openai-completions":
		if _, ok := out["OPENAI_BASE_URL"]; overwrite || !ok {
			out["OPENAI_BASE_URL"] = entry.BaseURL
			out["OPENAI_API_KEY"] = key
		}
	case "google-generative-ai":
		if _, ok := out["GEMINI_API_BASE_URL"]; overwrite || !ok {
			out["GEMINI_API_BASE_URL"] = entry.BaseURL
			out["GEMINI_API_KEY"] = key
		}
	}
}
