package rws

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestDialTargetAddrHandlesBareIPv6WithoutPort(t *testing.T) {
	cases := []struct {
		raw    string
		secure bool
		want   string
	}{
		{"wss://[2001:db8::1]/agent-studio/daemon-ws", true, "[2001:db8::1]:443"},
		{"ws://[::1]/agent-studio/daemon-ws", false, "[::1]:80"},
		{"wss://[2001:db8::1]:8443/ws", true, "[2001:db8::1]:8443"},
		{"https://dsh.example.com/ws", true, "dsh.example.com:443"},
		{"ws://127.0.0.1:3081/ws", false, "127.0.0.1:3081"},
	}
	for _, tc := range cases {
		u, err := url.Parse(tc.raw)
		if err != nil {
			t.Fatal(err)
		}
		got, err := dialTargetAddr(u, tc.secure)
		if err != nil || got != tc.want {
			t.Fatalf("dialTargetAddr(%q) = (%q, %v), want %q", tc.raw, got, err, tc.want)
		}
	}
}

type failOnSecondWriteConn struct {
	net.Conn
	writes int
	closed atomic.Bool
}

func (f *failOnSecondWriteConn) Write(p []byte) (int, error) {
	f.writes++
	if f.writes >= 2 {
		return 0, errors.New("simulated mid-frame write failure")
	}
	return len(p), nil
}

func (f *failOnSecondWriteConn) Close() error {
	f.closed.Store(true)
	return nil
}

func (f *failOnSecondWriteConn) SetWriteDeadline(time.Time) error { return nil }

func TestWriteFrameClosesConnOnPartialWriteFailure(t *testing.T) {
	fc := &failOnSecondWriteConn{}
	c := &Conn{raw: fc, br: bufio.NewReader(strings.NewReader("")), writeTimeout: time.Second}
	if err := c.WriteText([]byte("hello")); err == nil {
		t.Fatal("expected mid-frame write failure")
	}
	if !fc.closed.Load() || !c.closed.Load() {
		t.Fatal("expected Conn to close immediately on partial frame write failure")
	}
	if err := c.WriteText([]byte("after")); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("expected net.ErrClosed on subsequent write, got %v", err)
	}
}

func TestConnectLoopCancelsConnCtxOnDisconnectWithoutStallingOnSlowHandler(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()

	var accepted atomic.Int32
	go func() {
		for {
			raw, err := ln.Accept()
			if err != nil {
				return
			}
			n := accepted.Add(1)
			go func(c net.Conn, idx int32) {
				defer func() { _ = c.Close() }()
				br := bufio.NewReader(c)
				req, err := http.ReadRequest(br)
				if err != nil {
					return
				}
				acc := computeAccept(req.Header.Get("Sec-WebSocket-Key"))
				_, _ = io.WriteString(c, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: "+acc+"\r\n\r\n")
				if idx == 1 {
					// Send a frame then abruptly drop connection while client handler is blocked on connCtx.
					payload := []byte(`{"id":1}`)
					_, _ = c.Write(append([]byte{0x81, byte(len(payload))}, payload...))
					time.Sleep(40 * time.Millisecond)
					return
				}
				time.Sleep(500 * time.Millisecond)
			}(raw, n)
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	reconnected := make(chan struct{}, 1)
	go ConnectLoop(ctx, Config{
		URL:        "ws://" + ln.Addr().String() + "/agent-studio/daemon-ws",
		MinBackoff: 20 * time.Millisecond,
		MaxBackoff: 50 * time.Millisecond,
		PingPeriod: time.Second,
	}, func(connCtx context.Context, r io.Reader, _ io.Writer) error {
		if accepted.Load() >= 2 {
			select {
			case reconnected <- struct{}{}:
			default:
			}
			cancel()
			return nil
		}
		// Simulate slow handler blocked waiting on connCtx (e.g. sandbox.create) instead of draining r.
		<-connCtx.Done()
		return connCtx.Err()
	})

	select {
	case <-reconnected:
	case <-time.After(2 * time.Second):
		t.Fatal("ConnectLoop failed to cancel connCtx and reconnect promptly after peer drop")
	}
}
