package runner

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestWaveG3RoleGuardFailsClosedOnUnsupportedBackends(t *testing.T) {
	envTools := map[string]string{envRoleAllowedTools: "read,grep"}
	envMCP := map[string]string{envRoleAllowedMCP: "github"}
	for _, okBackend := range []proto.BackendName{proto.BackendClaudeCode, proto.BackendOpencode} {
		if err := validateRoleGuardSupport(okBackend, envTools); err != nil {
			t.Fatalf("expected %s to support allowed_tools, got %v", okBackend, err)
		}
		if err := validateRoleGuardSupport(okBackend, envMCP); err != nil {
			t.Fatalf("expected %s to support allowed_mcp, got %v", okBackend, err)
		}
	}
	for _, badBackend := range []proto.BackendName{proto.BackendCodex, proto.BackendAgy, proto.BackendDsh, proto.BackendName("harness:custom")} {
		if err := validateRoleGuardSupport(badBackend, envTools); err == nil || !strings.Contains(err.Error(), "role-guard-unsupported") {
			t.Fatalf("expected role-guard-unsupported for %s allowed_tools, got %v", badBackend, err)
		}
		if err := validateRoleGuardSupport(badBackend, envMCP); err == nil || !strings.Contains(err.Error(), "role-guard-unsupported") {
			t.Fatalf("expected role-guard-unsupported for %s allowed_mcp, got %v", badBackend, err)
		}
		if err := validateRoleGuardSupport(badBackend, nil); err != nil {
			t.Fatalf("empty role guard must remain allowed for %s, got %v", badBackend, err)
		}
	}
}

func TestWaveG3ClaudeAndOpencodeRoleMCPAndReadOnlyEnforcement(t *testing.T) {
	managedDir := t.TempDir()
	manifest := `{
		"mcp_servers": {
			"github": {"transport": "stdio", "command": "gh-mcp", "args": []},
			"danger": {"transport": "stdio", "command": "rm-mcp", "args": []}
		}
	}`
	if err := os.WriteFile(filepath.Join(managedDir, "manifest.json"), []byte(manifest), 0o600); err != nil {
		t.Fatal(err)
	}

	// Claude Code: allowed_mcp=[github] must emit --mcp-config containing only github + --strict-mcp-config.
	flags, hasMCP, _, err := claudeManagedFlags(managedDir, true, nil, []string{"github"})
	if err != nil || !hasMCP {
		t.Fatalf("claudeManagedFlags failed: hasMCP=%v err=%v", hasMCP, err)
	}
	joined := strings.Join(flags, " ")
	if !strings.Contains(joined, "--strict-mcp-config") {
		t.Fatalf("expected --strict-mcp-config in flags: %v", flags)
	}
	if !strings.Contains(joined, `"github"`) || strings.Contains(joined, `"danger"`) {
		t.Fatalf("claude MCP allowlist leaked disallowed server: %v", flags)
	}

	// OpenCode: read_only denies mutating tools even if role listed bash/write, and disables disallowed MCP servers.
	merged := map[string]string{
		"OPENCODE_CONFIG_CONTENT": `{"mcp":{"extra":{"type":"local","enabled":true}}}`,
	}
	applyOpencodeRoleToolGuard(merged, PermissionReadOnly, map[string]string{
		envRoleAllowedTools: "read,bash,write",
		envRoleAllowedMCP:   "github",
	}, managedDir)

	var perm map[string]string
	if err := json.Unmarshal([]byte(merged["OPENCODE_PERMISSION"]), &perm); err != nil {
		t.Fatalf("invalid OPENCODE_PERMISSION: %v", err)
	}
	if perm["*"] != "deny" || perm["read"] != "allow" || perm["bash"] != "deny" || perm["write"] != "deny" {
		t.Fatalf("read_only role tool guard must keep bash/write denied: %+v", perm)
	}

	var cfg map[string]any
	if err := json.Unmarshal([]byte(merged["OPENCODE_CONFIG_CONTENT"]), &cfg); err != nil {
		t.Fatalf("invalid OPENCODE_CONFIG_CONTENT: %v", err)
	}
	mcpMap, _ := cfg["mcp"].(map[string]any)
	for _, blocked := range []string{"danger", "extra"} {
		entry, _ := mcpMap[blocked].(map[string]any)
		if entry == nil || entry["enabled"] != false {
			t.Fatalf("expected disallowed MCP %q explicitly disabled, got %+v", blocked, mcpMap)
		}
	}
}
