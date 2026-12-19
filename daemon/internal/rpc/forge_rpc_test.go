package rpc

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestForgeTokenRefExcludedFromContainerBusinessSecrets(t *testing.T) {
	content := proto.ProfileContent{
		Secrets: []string{"AGENT_STUDIO_GH_RO", "AGENT_STUDIO_BIZ_KEY"},
		Forge: &proto.ForgeConfig{
			Hosts: map[string]proto.ForgeHostSpec{
				"github.com": {Provider: "github", TokenRef: "AGENT_STUDIO_GH_RO"},
			},
		},
	}
	got := extractWhitelistedBusinessSecrets(content, map[string]string{
		"AGENT_STUDIO_GH_RO":   "ghp_never_in_container",
		"AGENT_STUDIO_BIZ_KEY": "biz_allowed",
	})
	if _, leaked := got["AGENT_STUDIO_GH_RO"]; leaked {
		t.Fatalf("SECURITY FAILURE: forge token_ref leaked into container whitelisted business secrets")
	}
	if got["AGENT_STUDIO_BIZ_KEY"] != "biz_allowed" {
		t.Fatalf("expected non-forge business secret preserved, got %+v", got)
	}
}

func TestDispatchForgeMapsStructuredForgeCodeErrors(t *testing.T) {
	gw := egress.NewGateway(filepath.Join(t.TempDir(), "egress.sock"))
	srv := &Server{Gateway: gw}

	params, _ := json.Marshal(proto.ForgeRequestParams{
		Provider: "github",
		Host:     "github.com",
		Method:   "DELETE",
		Path:     "/repos/org/repo/pulls/1",
	})
	handled, _, rpcErr := srv.dispatchForge(context.Background(), proto.Request{Method: "forge.request", Params: params})
	if !handled || rpcErr == nil {
		t.Fatalf("expected handled RPC error, got handled=%v err=%v", handled, rpcErr)
	}
	data, _ := rpcErr.Data.(map[string]any)
	if data["forge_code"] != "forge-method-not-allowed" {
		t.Fatalf("expected forge_code=forge-method-not-allowed, got %+v", rpcErr)
	}

	params2, _ := json.Marshal(proto.ForgeRequestParams{
		Provider: "github",
		Host:     "unlisted.example.com",
		Path:     "/repos/org/repo/pulls/1",
	})
	_, _, rpcErr2 := srv.dispatchForge(context.Background(), proto.Request{Method: "forge.request", Params: params2})
	data2, _ := rpcErr2.Data.(map[string]any)
	if data2["forge_code"] != "forge-host-not-allowed" {
		t.Fatalf("expected forge_code=forge-host-not-allowed, got %+v", rpcErr2)
	}
}
