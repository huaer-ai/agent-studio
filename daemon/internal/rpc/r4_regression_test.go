package rpc

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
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
	"github.com/deepseek-ai/agent-studio-daemon/internal/testutil"
)

type blockingSyncFetcher struct {
	started chan string
	release chan struct{}
}

func (f *blockingSyncFetcher) SyncGit(_ context.Context, destDir, cloneURL, _ string, _ string) error {
	select {
	case f.started <- cloneURL:
	default:
	}
	<-f.release
	if err := os.MkdirAll(destDir, 0o750); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(destDir, "plugin.json"), []byte(`{"ok":true}`), 0o640)
}

func TestR4CanceledProfileSyncDoesNotOverwriteNewerPolicy(t *testing.T) {
	root := testutil.SocketDir(t)
	managedDir := filepath.Join(root, "managed")
	gw := egress.NewGateway(filepath.Join(root, "egress", "egress.sock"))
	if err := gw.Start(); err != nil {
		t.Fatalf("gateway start failed: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	fetcher := &blockingSyncFetcher{
		started: make(chan string, 4),
		release: make(chan struct{}),
	}
	srv := &Server{
		Gateway:    gw,
		Syncer:     syncer.New(managedDir).WithFetcher(fetcher),
		Sandbox:    sandbox.NewManager(managedDir, filepath.Join(root, "egress"), root, nil),
		Supervisor: runner.NewSupervisor(),
	}

	// 1. Connection 1 queues two profile.sync frames: first blocks in fetcher ("v1-slow"),
	//    second ("v1-queued") sits behind it on profileSyncCh. Cancel conn1 BEFORE releasing fetcher!
	conn1Ctx, conn1Cancel := context.WithCancel(context.Background())
	in1R, in1W := io.Pipe()
	var out1 bytes.Buffer
	conn1Done := make(chan error, 1)
	go func() {
		conn1Done <- srv.ServeConn(conn1Ctx, in1R, &out1)
	}()

	slowReq := `{"jsonrpc":"2.0","id":1,"method":"profile.sync","params":{"profile_id":"p-slow","digest":"d-slow","content":{"egress_rules":[{"match":"stale.example","action":"direct"}],"plugins":[{"name":"slow-plug","backend":"claude-code","source_kind":"github","repo":"org/slow-plug","ref":"main"}]}}}` + "\n"
	queuedReq := `{"jsonrpc":"2.0","id":2,"method":"profile.sync","params":{"profile_id":"p-queued","digest":"d-queued","content":{"egress_rules":[{"match":"queued.example","action":"direct"}]}}}` + "\n"
	if _, err := io.WriteString(in1W, slowReq+queuedReq); err != nil {
		t.Fatalf("write conn1 requests: %v", err)
	}

	select {
	case <-fetcher.started:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for slow profile.sync to enter fetcher")
	}

	// Simulate connection 1 disconnecting while a newer connection 2 waits on profileSyncMu,
	// AND also spawn a direct canceled handleProfileSync waiting on profileSyncMu.
	conn1Cancel()
	_ = in1W.Close()

	staleCtx, staleCancel := context.WithCancel(context.Background())
	staleErrCh := make(chan *proto.RPCError, 1)
	staleRaw, _ := json.Marshal(proto.ProfileSyncParams{
		ProfileID: "p-stale-lock",
		Digest:    "d-stale-lock",
		Content: proto.ProfileContent{
			EgressRules: []proto.EgressRule{{Match: "stale-lock.example", Action: "direct"}},
		},
	})
	go func() {
		_, rpcErr := srv.handleProfileSync(staleCtx, staleRaw)
		staleErrCh <- rpcErr
	}()
	// Give the goroutine a moment to block on s.profileSyncMu.Lock(), then cancel its ctx.
	time.Sleep(30 * time.Millisecond)
	staleCancel()

	// Release fetcher so v1-slow hits SyncDetailed's pre-commit ctx.Err() check and aborts cleanly,
	// v1-queued is skipped because connCtx.Err() != nil, and stale-lock aborts right after profileSyncMu.Lock().
	close(fetcher.release)

	select {
	case <-conn1Done:
	case <-time.After(3 * time.Second):
		t.Fatal("conn1 did not exit after cancel")
	}
	select {
	case rpcErr := <-staleErrCh:
		if rpcErr == nil {
			t.Fatal("expected canceled handleProfileSync waiting on profileSyncMu to return error")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("stale handleProfileSync did not finish")
	}

	// Gateway must still have 0 rules (NONE of the canceled syncs committed!).
	if st := gw.Status(); st.RulesCount != 0 {
		t.Fatalf("canceled profile.sync mutated gateway rules: %+v", st)
	}
	if _, err := os.Stat(filepath.Join(managedDir, "manifest.json")); !os.IsNotExist(err) {
		t.Fatalf("canceled profile.sync committed manifest.json to disk: err=%v", err)
	}

	// 2. Now apply newer profile v2 cleanly and verify a canceled sync afterwards cannot overwrite v2.
	v2Raw, _ := json.Marshal(proto.ProfileSyncParams{
		ProfileID: "p-v2",
		Digest:    "d-v2",
		Content: proto.ProfileContent{
			EgressRules: []proto.EgressRule{
				{Match: "v2-a.example", Action: "direct"},
				{Match: "v2-b.example", Action: "direct"},
			},
		},
	})
	if _, rpcErr := srv.handleProfileSync(context.Background(), v2Raw); rpcErr != nil {
		t.Fatalf("v2 handleProfileSync failed: %+v", rpcErr)
	}
	if _, rpcErr := srv.handleProfileSync(staleCtx, staleRaw); rpcErr == nil {
		t.Fatal("expected pre-canceled handleProfileSync to fail without overwriting v2")
	}
	if st := gw.Status(); st.RulesCount != 2 {
		t.Fatalf("expected v2 gateway rules (2) preserved, got %+v", st)
	}
	rawManifest, err := os.ReadFile(filepath.Join(managedDir, "manifest.json"))
	if err != nil || !strings.Contains(string(rawManifest), `"d-v2"`) {
		t.Fatalf("expected v2 manifest preserved on disk, got %q err=%v", string(rawManifest), err)
	}
}
