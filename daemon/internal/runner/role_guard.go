package runner

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

const (
	envRoleAllowedTools = "AGENT_STUDIO_ROLE_ALLOWED_TOOLS"
	envRoleAllowedMCP   = "AGENT_STUDIO_ROLE_ALLOWED_MCP"
)

var roleToolTokenRe = regexp.MustCompile(`^[A-Za-z0-9_.:/*-]{1,64}$`)

func isInternalRoleGuardKey(k string) bool {
	return k == envRoleAllowedTools || k == envRoleAllowedMCP
}

func parseRoleAllowlist(env map[string]string, key string) []string {
	if len(env) == 0 {
		return nil
	}
	raw := strings.TrimSpace(env[key])
	if raw == "" {
		return nil
	}
	seen := make(map[string]struct{}, 8)
	out := make([]string, 0, 8)
	for _, part := range strings.Split(raw, ",") {
		tok := strings.TrimSpace(part)
		if tok == "" || !roleToolTokenRe.MatchString(tok) {
			continue
		}
		if _, dup := seen[tok]; dup {
			continue
		}
		seen[tok] = struct{}{}
		out = append(out, tok)
		if len(out) >= 32 {
			break
		}
	}
	return out
}

// validateRoleGuardSupport fails closed when a workflow role declares subtractive allowed_tools or
// allowed_mcp on a backend that cannot mechanically enforce them (F5, I20).
func validateRoleGuardSupport(backend proto.BackendName, env map[string]string) error {
	hasTools := len(parseRoleAllowlist(env, envRoleAllowedTools)) > 0
	hasMCP := len(parseRoleAllowlist(env, envRoleAllowedMCP)) > 0
	if !hasTools && !hasMCP {
		return nil
	}
	if backend == proto.BackendClaudeCode || backend == proto.BackendOpencode {
		return nil
	}
	return fmt.Errorf("role-guard-unsupported: backend %q cannot mechanically enforce role allowed_tools/allowed_mcp (I20); use claude-code or opencode", backend)
}

// claudeRoleToolFlags appends --allowedTools when a workflow role declares a subtractive tool allowlist (Wave C5).
func claudeRoleToolFlags(env map[string]string) []string {
	tools := parseRoleAllowlist(env, envRoleAllowedTools)
	if len(tools) == 0 {
		return nil
	}
	return []string{"--allowedTools", strings.Join(tools, ",")}
}

// applyOpencodeRoleToolGuard tightens OpenCode's OPENCODE_PERMISSION to a subtractive role tool allowlist
// without ever relaxing read_only denies on mutating tools (edit/write/patch/bash/webfetch), and enforces
// subtractive role allowed_mcp by disabling disallowed MCP servers in OPENCODE_CONFIG_CONTENT (F5, I20).
func applyOpencodeRoleToolGuard(merged map[string]string, permissionMode string, rawEnv map[string]string, managedDir string) {
	if tools := parseRoleAllowlist(rawEnv, envRoleAllowedTools); len(tools) > 0 {
		readOnly := strings.TrimSpace(permissionMode) == PermissionReadOnly
		blockedInReadOnly := map[string]bool{
			"edit": true, "write": true, "patch": true, "bash": true, "webfetch": true,
		}
		rules := map[string]string{"*": "deny"}
		for _, tok := range tools {
			lower := strings.ToLower(tok)
			if readOnly && blockedInReadOnly[lower] {
				continue
			}
			rules[lower] = "allow"
		}
		if readOnly {
			for k := range blockedInReadOnly {
				rules[k] = "deny"
			}
		}
		if b, err := json.Marshal(rules); err == nil {
			merged["OPENCODE_PERMISSION"] = string(b)
		}
	}
	allowedMCP := parseRoleAllowlist(rawEnv, envRoleAllowedMCP)
	if len(allowedMCP) == 0 {
		return
	}
	allowSet := make(map[string]struct{}, len(allowedMCP))
	for _, name := range allowedMCP {
		allowSet[name] = struct{}{}
	}
	cfg := make(map[string]any)
	if raw := strings.TrimSpace(merged["OPENCODE_CONFIG_CONTENT"]); raw != "" {
		_ = json.Unmarshal([]byte(raw), &cfg)
	}
	mcpObj, _ := cfg["mcp"].(map[string]any)
	if mcpObj == nil {
		mcpObj = make(map[string]any)
	}
	for name := range mcpObj {
		if _, ok := allowSet[name]; !ok {
			mcpObj[name] = map[string]any{"enabled": false}
		}
	}
	if managedDir != "" {
		if mf, ok := loadFullManagedManifest(managedDir); ok {
			for name := range mf.MCPServers {
				if _, allowed := allowSet[name]; !allowed {
					mcpObj[name] = map[string]any{"enabled": false}
				}
			}
		}
	}
	cfg["mcp"] = mcpObj
	if b, err := json.Marshal(cfg); err == nil {
		merged["OPENCODE_CONFIG_CONTENT"] = string(b)
	}
}
