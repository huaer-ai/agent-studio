package rpc

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/runner"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

func TestDaemonInfoAgySupportAndProfileSyncSubTokens(t *testing.T) {
	dir := t.TempDir()
	managedDir := filepath.Join(dir, "managed")
	egressSock := filepath.Join(dir, "egress.sock")
	gw := egress.NewGateway(egressSock)
	srv := &Server{
		Gateway:    gw,
		Syncer:     syncer.New(managedDir),
		Sandbox:    sandbox.NewManager(managedDir, dir, dir, nil),
		Supervisor: runner.NewSupervisor().WithManagedDir(managedDir).WithSubTokenCheck(gw.HasSubscriptionToken),
	}

	// 1. daemon.info advertises agy_sandbox_token_support: true.
	infoRes, rpcErr := srv.dispatch(context.Background(), "c1", proto.Request{Method: "daemon.info"}, nil, nil, nil, nil, nil)
	if rpcErr != nil {
		t.Fatalf("daemon.info error: %+v", rpcErr)
	}
	info := infoRes.(proto.DaemonInfoResult)
	if !info.AgySandboxTokenSupport || !info.SubscriptionProxySupport {
		t.Fatalf("expected agy & subscription support true, got %+v", info)
	}

	// 2. profile.sync installs pushed tokens into Gateway RAM and stripped agy file on disk.
	exp := time.Now().Add(time.Hour).Unix()
	rawParams, _ := json.Marshal(proto.ProfileSyncParams{
		ProfileID: "p1",
		Digest:    "d1",
		SubscriptionTokens: map[string]proto.SubscriptionTokenProjection{
			"codex": {AccessToken: "tok-codex", ExpiresAt: exp, AccountID: "acct-1"},
			"agy":   {AccessToken: "ya29.rpc-sync", ExpiresAt: exp, Email: "u@example.com"},
		},
	})
	if _, rpcErr := srv.handleProfileSync(context.Background(), rawParams); rpcErr != nil {
		t.Fatalf("handleProfileSync failed: %+v", rpcErr)
	}
	if !gw.HasSubscriptionToken("__sub_codex") {
		t.Fatal("expected Gateway.HasSubscriptionToken(__sub_codex) true")
	}
	rawAgy, err := os.ReadFile(syncer.AgyProjectedTokenPath(managedDir))
	if err != nil || !strings.Contains(string(rawAgy), "ya29.rpc-sync") || strings.Contains(string(rawAgy), "refresh_token") {
		t.Fatalf("unexpected projected agy file: err=%v body=%s", err, string(rawAgy))
	}
}
