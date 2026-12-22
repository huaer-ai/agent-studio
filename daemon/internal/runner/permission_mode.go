package runner

import (
	"fmt"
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

var validSubRouteRe = regexp.MustCompile(`^__sub_(claude-code|codex)(?:__[a-z0-9][a-z0-9_-]{0,31})?$`)

// ValidatePermissionMode enforces the closed permission_mode enum on agent.start (fail-closed).
func ValidatePermissionMode(mode string) error {
	switch strings.TrimSpace(mode) {
	case "", PermissionReadOnly, PermissionAutoEdit, PermissionFullAccess:
		return nil
	default:
		return fmt.Errorf("invalid-permission-mode: unsupported permission_mode %q", mode)
	}
}

func permissionFlagsForBackend(backend proto.BackendName, mode string) []string {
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
			return []string{"-c", `approval_policy="on-request"`, "-c", `sandbox_mode="read-only"`}
		case PermissionAutoEdit:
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

func opencodePermissionEnv(mode string) (string, bool) {
	switch strings.TrimSpace(mode) {
	case PermissionReadOnly:
		return `{"edit":"deny","bash":"deny","webfetch":"deny"}`, true
	case PermissionAutoEdit:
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

func subscriptionRouteForBackend(route string, backend proto.BackendName) (string, error) {
	if route == "subscription" {
		switch backend {
		case proto.BackendClaudeCode:
			return subscriptionRoutePrefix + "claude-code", nil
		case proto.BackendCodex:
			return subscriptionRoutePrefix + "codex", nil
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
	return route, nil
}

func subscriptionManagedEntry(route string) (managedModelEntry, bool) {
	if !isSubscriptionRoute(route) {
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
