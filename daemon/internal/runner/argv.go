package runner

import (
	"fmt"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func resolveArgv(p proto.AgentStartParams, backend proto.BackendName) []string {
	argv, _ := resolveArgvForManaged(p, backend, "", "", nil)
	return argv
}

func promptExceedsArgvLimit(p proto.AgentStartParams) bool {
	return len(p.Prompt) > maxArgvPromptBytes
}

func resolveArgvForManaged(p proto.AgentStartParams, backend proto.BackendName, managedDir, selectedRoute string, hostGW HostGatewayFunc) ([]string, error) {
	return resolveArgvWithSub(p, backend, managedDir, selectedRoute, hostGW, nil)
}

func resolveArgvWithSub(p proto.AgentStartParams, backend proto.BackendName, managedDir, selectedRoute string, hostGW HostGatewayFunc, hasSubToken HasSubTokenFunc) ([]string, error) {
	if err := ValidatePermissionMode(p.PermissionMode); err != nil {
		return nil, err
	}
	if len(p.Argv) > 0 {
		if strings.TrimSpace(p.PermissionMode) == PermissionReadOnly {
			return nil, fmt.Errorf("permission-mode-unsupported: read_only cannot be enforced on custom argv")
		}
		return p.Argv, nil
	}
	if err := validateStartArgValues(p); err != nil {
		return nil, err
	}
	if err := validateRoleGuardSupport(backend, p.Env); err != nil {
		return nil, err
	}
	if proto.IsHarnessBackend(backend) || p.Harness != nil {
		return resolveHarnessArgv(p, backend)
	}
	largePrompt := promptExceedsArgvLimit(p)
	switch backend {
	case proto.BackendClaudeCode:
		// Verified against real claude 2.1.x: --output-format stream-json requires --print (-p) + --verbose.
		args := []string{"claude", "-p", "--output-format", "stream-json", "--verbose"}
		managedFlags, _, _, err := claudeManagedFlags(managedDir, p.ContainerID != "", hostGW, parseRoleAllowlist(p.Env, envRoleAllowedMCP))
		if err != nil {
			return nil, err
		}
		args = append(args, managedFlags...)
		args = append(args, permissionFlagsForBackend(backend, p.PermissionMode, p.ContainerID != "", p.Prompt != "")...)
		args = append(args, claudeRoleToolFlags(p.Env)...)
		if p.Prompt == "" {
			args = append(args, "--input-format", "stream-json")
		}
		if p.Model != "" {
			args = append(args, "--model", p.Model)
		}
		if p.ReasoningEffort != "" {
			args = append(args, "--effort", p.ReasoningEffort)
		}
		if p.NativeSessionID != "" {
			args = append(args, "--resume", p.NativeSessionID)
		}
		if p.Prompt != "" && !largePrompt {
			args = append(args, "--", p.Prompt)
		}
		return args, nil

	case proto.BackendCodex:
		var providerFlags []string
		if p.ContainerID != "" && isSubscriptionRoute(selectedRoute) {
			providerFlags = codexSubscriptionFlags(selectedRoute)
		} else if p.ContainerID == "" && isSubscriptionRoute(selectedRoute) && hasSubToken != nil && hasSubToken(selectedRoute) && hostGW != nil {
			if baseURL, _ := hostGW(); strings.TrimSpace(baseURL) != "" {
				providerFlags = codexHostLoopbackSubscriptionFlags(selectedRoute, baseURL)
			}
		} else if !isSubscriptionRoute(selectedRoute) {
			providerFlags = codexProviderFlags(managedDir, selectedRoute, p.ContainerID != "", hostGW, p.Env)
		}
		permFlags := permissionFlagsForBackend(backend, p.PermissionMode, p.ContainerID != "", p.Prompt != "")
		if p.Prompt == "" {
			args := append(append([]string{"codex", "app-server"}, providerFlags...), permFlags...)
			if p.Model != "" {
				args = append(args, "-c", fmt.Sprintf("model=%q", p.Model))
			}
			if p.ReasoningEffort != "" {
				args = append(args, "-c", fmt.Sprintf("model_reasoning_effort=%q", p.ReasoningEffort))
			}
			return args, nil
		}
		args := []string{"codex", "exec"}
		if p.NativeSessionID != "" {
			args = append(args, "resume")
		}
		args = append(append(append(args, "--skip-git-repo-check", "--json"), providerFlags...), permFlags...)
		if p.Model != "" {
			args = append(args, "-m", p.Model)
		}
		if p.ReasoningEffort != "" {
			args = append(args, "-c", "model_reasoning_effort="+p.ReasoningEffort)
		}
		if largePrompt {
			if p.NativeSessionID != "" {
				args = append(args, "--", p.NativeSessionID, "-")
			} else {
				args = append(args, "-")
			}
			return args, nil
		}
		args = append(args, "--")
		if p.NativeSessionID != "" {
			args = append(args, p.NativeSessionID)
		}
		args = append(args, p.Prompt)
		return args, nil

	case proto.BackendAgy:
		// Verified against real agy 1.5/1.6: --print requires an attached value (--print=<prompt> / --print= / --print=-)
		// and must follow --output-format / --input-format so it never swallows the next flag as its prompt.
		permFlags := permissionFlagsForBackend(backend, p.PermissionMode, p.ContainerID != "", p.Prompt != "")
		if p.Prompt == "" {
			if p.Model == "" && p.ReasoningEffort == "" && p.NativeSessionID == "" && len(permFlags) == 0 {
				return []string{"agy", "acp"}, nil
			}
			args := append([]string{"agy", "--output-format", "stream-json", "--input-format", "stream-json"}, permFlags...)
			if p.Model != "" {
				args = append(args, "--model", p.Model)
			}
			if p.ReasoningEffort != "" {
				args = append(args, "--effort", p.ReasoningEffort)
			}
			if p.NativeSessionID != "" {
				args = append(args, "--conversation", p.NativeSessionID)
			}
			args = append(args, "--print=")
			return args, nil
		}
		args := append([]string{"agy", "--output-format", "stream-json"}, permFlags...)
		if p.Model != "" {
			args = append(args, "--model", p.Model)
		}
		if p.ReasoningEffort != "" {
			args = append(args, "--effort", p.ReasoningEffort)
		}
		if p.NativeSessionID != "" {
			args = append(args, "--conversation", p.NativeSessionID)
		}
		if largePrompt {
			args = append(args, "--print=-")
		} else {
			args = append(args, "--print="+p.Prompt)
		}
		return args, nil

	case proto.BackendOpencode:
		// Verified against real opencode 1.18.x / 2.0: non-interactive uses `opencode run --format json [-m] [--variant] [-s]`, stdio ACP uses `opencode acp`.
		if p.Prompt == "" {
			return []string{"opencode", "acp"}, nil
		}
		args := []string{"opencode", "run", "--format", "json"}
		if p.Model != "" {
			args = append(args, "-m", p.Model)
		}
		if p.ReasoningEffort != "" {
			args = append(args, "--variant", p.ReasoningEffort)
		}
		if p.NativeSessionID != "" {
			args = append(args, "-s", p.NativeSessionID)
		}
		if !largePrompt {
			args = append(args, "--", p.Prompt)
		}
		return args, nil

	default:
		if strings.TrimSpace(p.PermissionMode) == PermissionReadOnly {
			return nil, fmt.Errorf("permission-mode-unsupported: read_only cannot be enforced on backend %s", backend)
		}
		return []string{"dsh"}, nil
	}
}

func validCLIArgValue(s string) bool {
	if s == "" || len(s) > 256 || s[0] == '-' {
		return false
	}
	for _, r := range s {
		if r <= 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func validReasoningEffortValue(s string) bool {
	if !validCLIArgValue(s) || len(s) > 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.'
		if !ok {
			return false
		}
	}
	return true
}

func validateStartArgValues(p proto.AgentStartParams) error {
	if p.NativeSessionID != "" && !validCLIArgValue(p.NativeSessionID) {
		return fmt.Errorf("invalid-session-id: unsafe native_session_id")
	}
	if p.Model != "" && !validCLIArgValue(p.Model) {
		return fmt.Errorf("invalid-model: unsafe model value")
	}
	if p.ReasoningEffort != "" && !validReasoningEffortValue(p.ReasoningEffort) {
		return fmt.Errorf("invalid-reasoning-effort: unsafe reasoning_effort value")
	}
	return nil
}
