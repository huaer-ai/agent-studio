package preview

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestManagerClosePreservesTempDirInodeAndBridgeAutoReconnects(t *testing.T) {
	// Force PreviewDirFor to use os.TempDir() (/tmp/as-pv-<hash>) by making stateRoot exceed the 100-byte sun_path threshold.
	stateRoot := filepath.Join(t.TempDir(), strings.Repeat("a", 90))
	const envID = "env-restart-reconnect"

	dirPath, usesTmp := PreviewDirFor(stateRoot, envID)
	if !usesTmp {
		t.Fatalf("expected PreviewDirFor to use temp dir for long stateRoot, got %q", dirPath)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dirPath) })

	appSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "reconnect-ok:"+r.URL.Path)
	}))
	defer appSrv.Close()
	appPort := ExtractPort(appSrv.URL)

	bridgeCtx, stopBridge := context.WithCancel(context.Background())
	defer stopBridge()

	// 1) Initial daemon starts per-env preview listener; surviving container PID 1 connects.
	mgr1 := NewManager(context.Background(), ManagerConfig{StateRoot: stateRoot})
	dir1, err := mgr1.EnsureEnvListener(envID)
	if err != nil {
		t.Fatalf("mgr1 EnsureEnvListener: %v", err)
	}
	info1, err := os.Stat(dir1)
	if err != nil {
		t.Fatalf("stat dir1: %v", err)
	}
	sockPath := filepath.Join(dir1, "preview.sock")
	go RunPreviewBridge(bridgeCtx, sockPath)

	deadline := time.Now().Add(3 * time.Second)
	for !mgr1.HasBridge(envID) && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if !mgr1.HasBridge(envID) {
		t.Fatal("initial bridge failed to connect to mgr1")
	}

	// 2) Daemon shutdown: Close() must remove preview.sock but preserve dir1's exact inode.
	mgr1.Close()
	infoAfterClose, err := os.Stat(dir1)
	if err != nil {
		t.Fatalf("dir1 must survive Manager.Close() for bind-mounted containers, got err: %v", err)
	}
	if !os.SameFile(info1, infoAfterClose) {
		t.Fatal("dir1 inode changed during Manager.Close()")
	}
	if _, err := os.Lstat(sockPath); !os.IsNotExist(err) {
		t.Fatalf("expected preview.sock to be removed on Close(), stat err=%v", err)
	}

	// 3) Restarted daemon re-listens in the same dir inode; surviving RunPreviewBridge auto-reconnects.
	mgr2 := NewManager(context.Background(), ManagerConfig{StateRoot: stateRoot})
	defer mgr2.Close()
	dir2, err := mgr2.EnsureEnvListener(envID)
	if err != nil {
		t.Fatalf("mgr2 EnsureEnvListener: %v", err)
	}
	info2, err := os.Stat(dir2)
	if err != nil || !os.SameFile(info1, info2) {
		t.Fatalf("restarted daemon must reuse exact same dir inode (dir1=%q dir2=%q err=%v)", dir1, dir2, err)
	}

	deadline = time.Now().Add(5 * time.Second)
	for !mgr2.HasBridge(envID) && time.Now().Before(deadline) {
		time.Sleep(25 * time.Millisecond)
	}
	if !mgr2.HasBridge(envID) {
		t.Fatal("surviving RunPreviewBridge failed to auto-reconnect after daemon restart")
	}

	st, err := mgr2.OpenStream(context.Background(), envID, "sandbox", appPort)
	if err != nil {
		t.Fatalf("OpenStream after restart failed: %v", err)
	}
	_, _ = io.WriteString(st, "GET /after-restart HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
	body, err := io.ReadAll(st)
	_ = st.Close()
	if err != nil || !strings.Contains(string(body), "reconnect-ok:/after-restart") {
		t.Fatalf("unexpected proxied response after restart: err=%v body=%q", err, string(body))
	}

	// 4) Explicit sandbox removal (CloseEnv) still deletes the temp dir cleanly.
	mgr2.CloseEnv(envID)
	if _, err := os.Stat(dir1); !os.IsNotExist(err) {
		t.Fatalf("expected CloseEnv to remove temp dir, stat err=%v", err)
	}
}
