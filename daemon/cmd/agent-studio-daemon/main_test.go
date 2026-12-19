package main

import (
	"bytes"
	"context"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/rpc"
	"github.com/deepseek-ai/agent-studio-daemon/internal/runner"
	"github.com/deepseek-ai/agent-studio-daemon/internal/testutil"
)

func TestR2BridgeUDSStreamDrainsResponseAfterStdinEOF(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "test.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()

	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		req, _ := io.ReadAll(conn)
		// Simulate server processing time after client stdin EOF / CloseWrite.
		time.Sleep(40 * time.Millisecond)
		_, _ = conn.Write([]byte("RESP:" + string(req)))
	}()

	conn, err := net.DialTimeout("unix", sock, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()

	var out bytes.Buffer
	bridgeUDSStream(conn, strings.NewReader(`{"id":1,"method":"health"}`+"\n"), &out)
	if got := out.String(); got != "RESP:{\"id\":1,\"method\":\"health\"}\n" {
		t.Fatalf("bridgeUDSStream truncated/dropped response after stdin EOF: got %q", got)
	}
}

func TestR3ResolveStateDirNormalizesRelativeAndEmptyHome(t *testing.T) {
	rel, err := resolveStateDir("./rel-state-dir")
	if err != nil {
		t.Fatalf("resolveStateDir(relative) failed: %v", err)
	}
	if !filepath.IsAbs(rel) || filepath.Base(rel) != "rel-state-dir" {
		t.Fatalf("expected absolute normalized stateDir, got %q", rel)
	}

	t.Setenv("HOME", "")
	def := defaultStateDir()
	resolved, err := resolveStateDir("")
	if err != nil {
		t.Fatalf("resolveStateDir(empty HOME) failed: %v", err)
	}
	if !filepath.IsAbs(resolved) || filepath.Base(resolved) != ".agent-studio-daemon" {
		t.Fatalf("expected absolute .agent-studio-daemon when HOME is empty, got def=%q resolved=%q", def, resolved)
	}
}

func TestR3DeadlineConnWriteTimeoutClosesPeerAndServeUDSCancelUnblocks(t *testing.T) {
	// 1. deadlineConn enforces bounded write timeout and closes the underlying conn on stall.
	c1, c2 := net.Pipe()
	defer func() { _ = c2.Close() }()
	dc := &deadlineConn{Conn: c1, writeTimeout: 60 * time.Millisecond}
	defer func() { _ = dc.Close() }()

	readUnblocked := make(chan error, 1)
	go func() {
		buf := make([]byte, 16)
		_, err := dc.Read(buf)
		readUnblocked <- err
	}()

	start := time.Now()
	if _, err := dc.Write([]byte("blocked-payload\n")); err == nil {
		t.Fatal("expected write timeout error on stalled peer")
	}
	if time.Since(start) > time.Second {
		t.Fatalf("write timeout took too long: %v", time.Since(start))
	}
	select {
	case err := <-readUnblocked:
		if err == nil {
			t.Fatal("expected closed error on blocked reader after write timeout")
		}
	case <-time.After(time.Second):
		t.Fatal("reader did not unblock after deadlineConn write error closed connection")
	}

	// 2. serveUDS unblocks idle connections and exits promptly when daemon ctx cancels.
	prevTimeout := udsWriteTimeout
	udsWriteTimeout = 100 * time.Millisecond
	t.Cleanup(func() { udsWriteTimeout = prevTimeout })

	sock := filepath.Join(testutil.SocketDir(t), "daemon-r3.sock")
	srv := &rpc.Server{Supervisor: runner.NewSupervisor()}
	ctx, cancel := context.WithCancel(context.Background())
	serveDone := make(chan error, 1)
	go func() {
		serveDone <- serveUDS(ctx, sock, srv)
	}()

	var cli net.Conn
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		c, err := net.DialTimeout("unix", sock, 100*time.Millisecond)
		if err == nil {
			cli = c
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if cli == nil {
		cancel()
		t.Fatal("failed to connect to serveUDS")
	}
	defer func() { _ = cli.Close() }()

	// Client stays connected and idle; cancelling daemon ctx must unblock ServeConn and return cleanly.
	cancel()
	select {
	case err := <-serveDone:
		if err != nil {
			t.Fatalf("serveUDS returned error on clean shutdown: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("serveUDS hung waiting for idle UDS client during shutdown")
	}
}

func TestR4RunValidatesTokenBeforeTouchingActiveEgressSocket(t *testing.T) {
	t.Setenv("AGENT_STUDIO_HOST_TOKEN", "")
	t.Setenv("AGENT_STUDIO_TOKEN_FILE", "")
	t.Setenv("AGENT_STUDIO_CONNECT_URL", "")

	stateDir := testutil.SocketDir(t)
	egressSock := filepath.Join(stateDir, "egress", "egress.sock")
	gw := egress.NewGateway(egressSock)
	if err := gw.Start(); err != nil {
		t.Fatalf("gw.Start failed: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	origInfo, err := os.Lstat(egressSock)
	if err != nil {
		t.Fatalf("stat active egress.sock: %v", err)
	}

	// 1. Misconfigured --connect-url without token MUST exit 2 BEFORE calling gw.Start or touching egress.sock.
	code := run([]string{"--state-dir", stateDir, "--connect-url", "wss://central.example/agent-studio/daemon-ws"})
	if code != 2 {
		t.Fatalf("expected exit code 2 for missing connect token, got %d", code)
	}
	afterInfo, err := os.Lstat(egressSock)
	if err != nil || !os.SameFile(origInfo, afterInfo) {
		t.Fatalf("misconfigured run() unlinked or replaced active egress.sock: err=%v", err)
	}

	// 2. Duplicate daemon pointing at the same --state-dir MUST fail with code 1 without unlinking active egress.sock.
	dupCode := run([]string{"--state-dir", stateDir, "--listen-uds", filepath.Join(stateDir, "dup.sock")})
	if dupCode != 1 {
		t.Fatalf("expected exit code 1 when egress.sock is already active, got %d", dupCode)
	}
	afterDupInfo, err := os.Lstat(egressSock)
	if err != nil || !os.SameFile(origInfo, afterDupInfo) {
		t.Fatalf("duplicate daemon run() unlinked active egress.sock: err=%v", err)
	}

	// Verify active gateway still serves requests over egress.sock.
	client := &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", egressSock)
			},
		},
	}
	resp, err := client.Get("http://" + egress.GatewayHost + "/_llm/missing/check")
	if err != nil {
		t.Fatalf("active egress gateway unreachable after rejected duplicate invocations: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 from live gateway, got %d", resp.StatusCode)
	}
}
