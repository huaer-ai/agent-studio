package rws

import (
	"bufio"
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestDialAndNDJSONRoundTrip(t *testing.T) {
	gotAuth := ""
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		key := r.Header.Get("Sec-WebSocket-Key")
		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "no hijack", 500)
			return
		}
		conn, rw, err := hj.Hijack()
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		_, _ = fmt.Fprintf(rw, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", computeAccept(key))
		_ = rw.Flush()
		// Read one masked client frame and echo it back unmasked.
		var hdr [2]byte
		if _, err := io.ReadFull(rw, hdr[:]); err != nil {
			return
		}
		n := int(hdr[1] & 0x7F)
		var mask [4]byte
		_, _ = io.ReadFull(rw, mask[:])
		payload := make([]byte, n)
		_, _ = io.ReadFull(rw, payload)
		for i := range payload {
			payload[i] ^= mask[i%4]
		}
		out := []byte{0x81, byte(len(payload))}
		if len(payload) >= 126 {
			out = []byte{0x81, 126, 0, 0}
			binary.BigEndian.PutUint16(out[2:], uint16(len(payload)))
		}
		_, _ = conn.Write(append(out, payload...))
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/agent-studio/daemon-ws"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	conn, err := Dial(ctx, Config{URL: wsURL, HostID: "h-1", Token: "tok-secret-123"})
	if err != nil {
		t.Fatalf("Dial failed: %v", err)
	}
	defer func() { _ = conn.Close() }()
	if gotAuth != "Bearer tok-secret-123" {
		t.Fatalf("expected Bearer auth header, got %q", gotAuth)
	}
	r, w := conn.NewNDJSONStreams()
	if _, err := w.Write([]byte(`{"jsonrpc":"2.0","id":1,"method":"ping"}` + "\n")); err != nil {
		t.Fatalf("Write failed: %v", err)
	}
	line, err := bufio.NewReader(r).ReadString('\n')
	if err != nil {
		t.Fatalf("ReadString failed: %v", err)
	}
	if strings.TrimSpace(line) != `{"jsonrpc":"2.0","id":1,"method":"ping"}` {
		t.Fatalf("unexpected echoed line: %q", line)
	}
}

var _ net.Conn
