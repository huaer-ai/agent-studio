package main

import (
	"bytes"
	"context"
	"io"
	"net"
	"path/filepath"
	"strings"
	"testing"
	"time"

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
