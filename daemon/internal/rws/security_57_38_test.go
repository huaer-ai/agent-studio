package rws

import (
	"context"
	"net"
	"strings"
	"testing"
	"time"
)

func TestRejectsNonLoopbackPlaintextWSUnlessAllowInsecure(t *testing.T) {
	if _, err := Dial(context.Background(), Config{
		URL:    "ws://example.com:8443/agent-studio/daemon-ws",
		HostID: "h-1",
		Token:  "tok",
	}); err == nil || !strings.Contains(err.Error(), "insecure-transport-refused") {
		t.Fatalf("expected insecure-transport-refused for remote ws://, got: %v", err)
	}
	if _, err := Dial(context.Background(), Config{
		URL:    "http://10.0.0.5:8080/agent-studio/daemon-ws",
		HostID: "h-1",
		Token:  "tok",
	}); err == nil || !strings.Contains(err.Error(), "insecure-transport-refused") {
		t.Fatalf("expected insecure-transport-refused for remote http://, got: %v", err)
	}
	if !isLoopbackHost("127.0.0.1") || !isLoopbackHost("localhost") || !isLoopbackHost("::1") {
		t.Fatal("expected loopback hosts to be recognized")
	}
	if isLoopbackHost("10.0.0.5") || isLoopbackHost("studio.example.com") {
		t.Fatal("non-loopback hosts must not be treated as loopback")
	}
}

func TestConnCloseInterruptsBlockedWriteWithoutDeadlock(t *testing.T) {
	// Blackhole TCP listener that accepts but never reads, filling kernel send buffers (#57.1).
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	accepted := make(chan net.Conn, 1)
	go func() {
		c, aerr := ln.Accept()
		if aerr == nil {
			accepted <- c
		}
	}()
	raw, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	if tc, ok := raw.(*net.TCPConn); ok {
		_ = tc.SetWriteBuffer(4096)
	}
	peer := <-accepted
	defer peer.Close()
	if tc, ok := peer.(*net.TCPConn); ok {
		_ = tc.SetReadBuffer(4096)
	}

	conn := &Conn{raw: raw, writeTimeout: 30 * time.Second}
	big := make([]byte, 256*1024)
	for i := range big {
		big[i] = 'a'
	}
	writeDone := make(chan error, 1)
	go func() {
		for i := 0; i < 64; i++ {
			if werr := conn.WriteText(big); werr != nil {
				writeDone <- werr
				return
			}
		}
		writeDone <- nil
	}()
	// Give writer a brief moment to block inside kernel raw.Write while holding writeMu.
	time.Sleep(150 * time.Millisecond)

	start := time.Now()
	_ = conn.Close()
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("Conn.Close() deadlocked behind writeMu (%v)", elapsed)
	}
	select {
	case werr := <-writeDone:
		if werr == nil {
			t.Fatal("expected WriteText to fail after Close")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("blocked WriteText did not unwind after Close")
	}
}
