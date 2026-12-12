package rpc

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/runner"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

func TestWhitelistedBusinessSecretsExcludeGatewayRefsAndInjectRAMOnly_59(t *testing.T) {
	content := proto.ProfileContent{
		Secrets: []string{"AGENT_STUDIO_BIZ_SECRET", "AGENT_STUDIO_MODEL_KEY", "AGENT_STUDIO_GIT_TOK", "AGENT_STUDIO_REG_TOK", "AGENT_STUDIO_LEGACY_KEY", "PATH"},
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"anth": {API: "anthropic-messages", BaseURL: "https://api.anthropic.com", APIKeyRef: "AGENT_STUDIO_MODEL_KEY"},
			},
		},
		Git: &proto.GitConfig{
			Hosts:       []string{"github.com"},
			Credentials: map[string]string{"token": "AGENT_STUDIO_GIT_TOK"},
		},
		SandboxSpec: &proto.ProfileSandboxSpec{RegistryCredentialRef: "AGENT_STUDIO_REG_TOK"},
		Backends: map[string]json.RawMessage{
			"claude": json.RawMessage(`{"credentials":{"ANTHROPIC_API_KEY":"AGENT_STUDIO_LEGACY_KEY"}}`),
		},
	}
	resolved := map[string]string{
		"AGENT_STUDIO_BIZ_SECRET": "biz-ram-only-99",
		"AGENT_STUDIO_MODEL_KEY":  "sk-ant-never-in-container",
		"AGENT_STUDIO_GIT_TOK":    "ghp_never_in_container",
		"AGENT_STUDIO_REG_TOK":    "reg_never_in_container",
		"AGENT_STUDIO_LEGACY_KEY": "legacy_never_in_container",
		"PATH":                    "/evil/bin",
	}
	allowed := extractWhitelistedBusinessSecrets(content, resolved)
	if len(allowed) != 1 || allowed["AGENT_STUDIO_BIZ_SECRET"] != "biz-ram-only-99" {
		t.Fatalf("expected only non-gateway business secret, got %+v", allowed)
	}

	sup := runner.NewSupervisor()
	sup.SetWhitelistedSecrets(allowed)

	// Container run: passes `-e AGENT_STUDIO_BIZ_SECRET` (NO `=value` in docker argv!) and puts value in cmd.Env.
	cCmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		ContainerID: "cid-biz-59",
		Workdir:     "/workspace",
		Backend:     proto.BackendClaudeCode,
		Prompt:      "hi",
	})
	if err != nil {
		t.Fatalf("BuildCommand container: %v", err)
	}
	joinedArgs := strings.Join(cCmd.Args, " ")
	if strings.Contains(joinedArgs, "biz-ram-only-99") || strings.Contains(joinedArgs, "sk-ant-") {
		t.Fatalf("secret value must NEVER appear in docker exec argv: %s", joinedArgs)
	}
	if !slices.Contains(cCmd.Args, "AGENT_STUDIO_BIZ_SECRET") {
		t.Fatalf("expected `-e AGENT_STUDIO_BIZ_SECRET` pass-through flag in docker exec args: %v", cCmd.Args)
	}
	if !slices.Contains(cCmd.Env, "AGENT_STUDIO_BIZ_SECRET=biz-ram-only-99") {
		t.Fatalf("expected AGENT_STUDIO_BIZ_SECRET in docker CLI cmd.Env")
	}

	// Bare host run: injected via cmd.Env (RAM only).
	bCmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		Workdir: t.TempDir(),
		Backend: proto.BackendClaudeCode,
		Prompt:  "hi",
	})
	if err != nil {
		t.Fatalf("BuildCommand bare: %v", err)
	}
	if !slices.Contains(bCmd.Env, "AGENT_STUDIO_BIZ_SECRET=biz-ram-only-99") {
		t.Fatalf("expected AGENT_STUDIO_BIZ_SECRET in bare-host cmd.Env")
	}

	// Clearing secrets on unbind removes them from subsequent runs.
	sup.SetWhitelistedSecrets(nil)
	clearedCmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		Workdir: t.TempDir(),
		Backend: proto.BackendClaudeCode,
		Prompt:  "hi",
	})
	if err != nil {
		t.Fatal(err)
	}
	if slices.Contains(clearedCmd.Env, "AGENT_STUDIO_BIZ_SECRET=biz-ram-only-99") {
		t.Fatalf("cleared secret leaked into subsequent run")
	}
}

func TestSyncerMirrorsLiveCodexConfigInPlacePreservingInode_58(t *testing.T) {
	managed := t.TempDir()
	s := syncer.New(managed)
	p1 := proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"p1": {API: "openai-responses", BaseURL: "https://api1.example/v1"},
			},
		},
	}
	if _, _, err := s.Sync("prof-1", "dig-1", p1); err != nil {
		t.Fatalf("Sync v1: %v", err)
	}
	livePath := filepath.Join(managed, "backends", "codex", ".live-config.toml")
	st1, err := os.Stat(livePath)
	if err != nil {
		t.Fatalf("stat .live-config.toml v1: %v", err)
	}
	raw1, _ := os.ReadFile(livePath)
	if !strings.Contains(string(raw1), "agent_studio_p1") {
		t.Fatalf("expected p1 in .live-config.toml v1, got:\n%s", string(raw1))
	}

	p2 := proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"p2": {API: "openai-responses", BaseURL: "https://api2.example/v1"},
			},
		},
	}
	if _, _, err := s.Sync("prof-1", "dig-2", p2); err != nil {
		t.Fatalf("Sync v2: %v", err)
	}
	st2, err := os.Stat(livePath)
	if err != nil {
		t.Fatalf("stat .live-config.toml v2: %v", err)
	}
	if !os.SameFile(st1, st2) {
		t.Fatalf(".live-config.toml changed inode across Sync (would freeze container RO bind-mount)")
	}
	raw2, _ := os.ReadFile(livePath)
	if !strings.Contains(string(raw2), "agent_studio_p2") || strings.Contains(string(raw2), "agent_studio_p1") {
		t.Fatalf("expected updated p2 content in .live-config.toml v2, got:\n%s", string(raw2))
	}
}
