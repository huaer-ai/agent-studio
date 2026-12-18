package main

import (
	"bytes"
	"io"
	"net"
	"path/filepath"
	"strings"
	"testing"
	"time"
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
