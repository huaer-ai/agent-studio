package runner

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

const (
	PermissionReadOnly   = "read_only"
	PermissionAutoEdit   = "auto_edit"
	PermissionFullAccess = "full_access"

	subscriptionRoutePrefix     = "__sub_"
	subscriptionPlaceholderKey  = "agent-studio-subscription-managed"
	codexSubscriptionProviderID = "as_sub_codex"
)

var validSubRouteRe = regexp.MustCompile(`^__sub_(claude-code|codex|agy)(?:__[a-z0-9][a-z0-9_-]{0,31})?$`)

// ValidatePermissionMode enforces the closed permission_mode enum on agent.start (fail-closed).
func ValidatePermissionMode(mode string) error {
	switch strings.TrimSpace(mode) {
	case "", PermissionReadOnly, PermissionAutoEdit, PermissionFullAccess:
		return nil
	default:
		return fmt.Errorf("invalid-permission-mode: unsupported permission_mode %q", mode)
	}
}

func permissionFlagsForBackend(backend proto.BackendName, mode string, inContainer, oneShot bool) []string {
	m := strings.TrimSpace(mode)
	if m == "" {
		return nil
	}
	switch backend {
	case proto.BackendClaudeCode:
		switch m {
		case PermissionReadOnly:
			return []string{"--permission-mode", "plan"}
		case PermissionAutoEdit:
			return []string{"--permission-mode", "acceptEdits"}
		case PermissionFullAccess:
			return []string{"--permission-mode", "bypassPermissions"}
		}
	case proto.BackendCodex:
		switch m {
		case PermissionReadOnly:
			if oneShot {
				return []string{"-c", `approval_policy="never"`, "-c", `sandbox_mode="read-only"`}
			}
			return []string{"-c", `approval_policy="on-request"`, "-c", `sandbox_mode="read-only"`}
		case PermissionAutoEdit:
			if inContainer || oneShot {
				return []string{"-c", `approval_policy="never"`, "-c", `sandbox_mode="workspace-write"`}
			}
			return []string{"-c", `approval_policy="on-request"`, "-c", `sandbox_mode="workspace-write"`}
		case PermissionFullAccess:
			return []string{"-c", `approval_policy="never"`, "-c", `sandbox_mode="danger-full-access"`}
		}
	case proto.BackendAgy:
		switch m {
		case PermissionReadOnly:
			return []string{"--mode", "plan"}
		case PermissionAutoEdit:
			return []string{"--mode", "accept-edits"}
		case PermissionFullAccess:
			return []string{"--mode", "auto", "--dangerously-skip-permissions"}
		}
	}
	return nil
}

func opencodePermissionEnv(mode string, oneShot bool) (string, bool) {
	switch strings.TrimSpace(mode) {
	case PermissionReadOnly:
		return `{"edit":"deny","bash":"deny","webfetch":"deny"}`, true
	case PermissionAutoEdit:
		if oneShot {
			return `{"edit":"allow","bash":"allow"}`, true
		}
		return `{"edit":"allow","bash":"ask"}`, true
	case PermissionFullAccess:
		return `{"*":"allow"}`, true
	default:
		return "", false
	}
}

func isSubscriptionRoute(route string) bool {
	return validSubRouteRe.MatchString(route)
}

func parseSubscriptionRouteParts(route string) (backend, instance string, ok bool) {
	if !isSubscriptionRoute(route) {
		return "", "", false
	}
	rest := strings.TrimPrefix(route, subscriptionRoutePrefix)
	if idx := strings.Index(rest, "__"); idx >= 0 {
		return rest[:idx], rest[idx+2:], true
	}
	return rest, "default", true
}

// applyBareHostSubscriptionAuthEnv directs bare-host subscription runs to <stateDir>/auth/<backend>/<instance>
// when present, and suppresses managed API-key/CODEX_HOME overrides so ambient logins remain usable.
func applyBareHostSubscriptionAuthEnv(out map[string]string, managedDir string, backend proto.BackendName, selectedRoute string, explicitEnv map[string]string) bool {
	subBackend, instance, ok := parseSubscriptionRouteParts(selectedRoute)
	if !ok {
		return false
	}
	if managedDir == "" {
		return true
	}
	authDir := filepath.Join(filepath.Dir(filepath.Clean(managedDir)), "auth", subBackend, instance)
	if st, err := os.Stat(authDir); err != nil || !st.IsDir() {
		return true
	}
	if backend == proto.BackendClaudeCode {
		if _, overridden := explicitEnv["CLAUDE_CONFIG_DIR"]; !overridden {
			out["CLAUDE_CONFIG_DIR"] = authDir
		}
	} else if backend == proto.BackendCodex {
		if _, overridden := explicitEnv["CODEX_HOME"]; !overridden {
			out["CODEX_HOME"] = authDir
		}
	}
	return true
}

func subscriptionRouteForBackend(route string, backend proto.BackendName) (string, error) {
	if route == "subscription" {
		switch backend {
		case proto.BackendClaudeCode:
			return subscriptionRoutePrefix + "claude-code", nil
		case proto.BackendCodex:
			return subscriptionRoutePrefix + "codex", nil
		case proto.BackendAgy:
			return subscriptionRoutePrefix + "agy", nil
		default:
			return "", fmt.Errorf("subscription-sandbox-unsupported: backend %s does not support egress subscription proxy", backend)
		}
	}
	if !isSubscriptionRoute(route) {
		return "", fmt.Errorf("invalid-subscription-route: %q", route)
	}
	if strings.HasPrefix(route, "__sub_claude-code") && backend != proto.BackendClaudeCode {
		return "", fmt.Errorf("subscription route %q is incompatible with backend %s", route, backend)
	}
	if strings.HasPrefix(route, "__sub_codex") && backend != proto.BackendCodex {
		return "", fmt.Errorf("subscription route %q is incompatible with backend %s", route, backend)
	}
	if strings.HasPrefix(route, "__sub_agy") && backend != proto.BackendAgy {
		return "", fmt.Errorf("subscription route %q is incompatible with backend %s", route, backend)
	}
	return route, nil
}

func subscriptionManagedEntry(route string) (managedModelEntry, bool) {
	if !isSubscriptionRoute(route) || strings.HasPrefix(route, "__sub_agy") {
		return managedModelEntry{}, false
	}
	api := "anthropic-messages"
	if strings.HasPrefix(route, "__sub_codex") {
		api = "openai-responses"
	}
	return managedModelEntry{
		API:               api,
		BaseURL:           "http://127.0.0.1:18080/_llm/" + route,
		PlaceholderAPIKey: subscriptionPlaceholderKey,
	}, true
}

func codexSubscriptionFlags(route string) []string {
	entry, ok := subscriptionManagedEntry(route)
	if !ok || entry.API != "openai-responses" {
		return nil
	}
	return []string{
		"-c", "model_provider=" + syncer.QuoteTOMLString(codexSubscriptionProviderID),
		"-c", "model_providers." + codexSubscriptionProviderID + `.name="subscription"`,
		"-c", "model_providers." + codexSubscriptionProviderID + ".base_url=" + syncer.QuoteTOMLString(entry.BaseURL),
		"-c", "model_providers." + codexSubscriptionProviderID + `.wire_api="responses"`,
		"-c", "model_providers." + codexSubscriptionProviderID + `.env_key="OPENAI_API_KEY"`,
	}
}
