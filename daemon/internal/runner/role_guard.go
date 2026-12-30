package runner

import (
	"encoding/json"
	"regexp"
	"strings"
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

// claudeRoleToolFlags appends --allowedTools when a workflow role declares a subtractive tool allowlist (Wave C5).
func claudeRoleToolFlags(env map[string]string) []string {
	tools := parseRoleAllowlist(env, envRoleAllowedTools)
	if len(tools) == 0 {
		return nil
	}
	return []string{"--allowedTools", strings.Join(tools, ",")}
}

// applyOpencodeRoleToolGuard tightens OpenCode's OPENCODE_PERMISSION to a subtractive role tool allowlist
// without ever relaxing read_only denies on mutating tools (edit/write/patch/bash/webfetch).
func applyOpencodeRoleToolGuard(merged map[string]string, permissionMode string, rawEnv map[string]string) {
	tools := parseRoleAllowlist(rawEnv, envRoleAllowedTools)
	if len(tools) == 0 {
		return
	}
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
