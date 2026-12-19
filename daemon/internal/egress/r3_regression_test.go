package egress

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestR3GatewayCloseInodeGuardPreservesReplacedSocket(t *testing.T) {
	sock := shortUDSPath(t, "upgrade-egress.sock")
	gw1 := NewGateway(sock)
	if err := gw1.Start(); err != nil {
		t.Fatalf("gw1.Start failed: %v", err)
	}

	// Simulate an external replacement of the socket path (e.g. orchestrated upgrade unlinking/rebinding)
	// while gw1 still holds its old socketInfo inode.
	if err := os.Remove(sock); err != nil {
		_ = gw1.Close(context.Background())
		t.Fatalf("remove old socket path: %v", err)
	}
	gw2 := NewGateway(sock)
	if err := gw2.Start(); err != nil {
		_ = gw1.Close(context.Background())
		t.Fatalf("gw2.Start failed: %v", err)
	}
	gw2Info, err := os.Lstat(sock)
	if err != nil {
		t.Fatalf("stat gw2 socket: %v", err)
	}

	// Closing old gw1 MUST NOT unlink gw2's newer socket inode.
	if err := gw1.Close(context.Background()); err != nil {
		t.Fatalf("gw1.Close failed: %v", err)
	}
	afterInfo, err := os.Lstat(sock)
	if err != nil || !os.SameFile(gw2Info, afterInfo) {
		t.Fatalf("old gw1.Close unlinked or changed newer gw2 socket: err=%v", err)
	}

	// gw2 still serves requests over sock.
	resp, err := udsHTTPClient(sock).Get("http://" + GatewayHost + "/_llm/missing/test")
	if err != nil {
		t.Fatalf("request to gw2 after gw1.Close failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 from live gw2, got %d", resp.StatusCode)
	}

	// Closing gw2 itself MUST clean up its own socket.
	if err := gw2.Close(context.Background()); err != nil {
		t.Fatalf("gw2.Close failed: %v", err)
	}
	if _, err := os.Lstat(sock); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected gw2.Close to remove its own socket, got err=%v", err)
	}
}

func TestR3HandleConnectPreservesBufferedBytesAndPortlessIPv6(t *testing.T) {
	for raw, want := range map[string]string{
		"[2001:db8::1]":      "[2001:db8::1]:443",
		"2001:db8::1":        "[2001:db8::1]:443",
		"[2001:db8::1]:8443": "[2001:db8::1]:8443",
		"[::1]":              "[::1]:443",
		"example.com":        "example.com:443",
		"example.com:8080":   "example.com:8080",
	} {
		if got := normalizeConnectTarget(raw); got != want {
			t.Fatalf("normalizeConnectTarget(%q) = %q, want %q", raw, got, want)
		}
	}

	// Local TCP echo server to verify pipelined payload bytes arriving with CONNECT are forwarded intact.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	go func() {
		for {
			c, aErr := ln.Accept()
			if aErr != nil {
				return
			}
			go func(conn net.Conn) {
				defer func() { _ = conn.Close() }()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()

	sock := shortUDSPath(t, "connect-r3.sock")
	gw := NewGateway(sock)
	if err := gw.Start(); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{
			{Match: "127.0.0.1/32", Action: "direct"},
			{Match: "*", Action: "direct"},
		},
	}, nil))

	// 1. Pipeline CONNECT headers + payload in a single write so net/http buffers payload inside rw.Reader.
	conn, err := net.DialTimeout("unix", sock, time.Second)
	if err != nil {
		t.Fatalf("dial uds failed: %v", err)
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(3 * time.Second))

	target := ln.Addr().String()
	const pipelined = "PIPELINED-CLIENT-HELLO\n"
	reqBytes := "CONNECT " + target + " HTTP/1.1\r\nHost: " + target + "\r\n\r\n" + pipelined
	if _, err := io.WriteString(conn, reqBytes); err != nil {
		t.Fatalf("write CONNECT+pipelined failed: %v", err)
	}
	br := bufio.NewReader(conn)
	statusLine, err := br.ReadString('\n')
	if err != nil || !strings.Contains(statusLine, "200") {
		t.Fatalf("expected 200 Connection Established, got %q err=%v", statusLine, err)
	}
	for {
		hdr, err := br.ReadString('\n')
		if err != nil {
			t.Fatalf("reading CONNECT response headers failed: %v", err)
		}
		if hdr == "\r\n" {
			break
		}
	}
	echoed, err := br.ReadString('\n')
	if err != nil || echoed != pipelined {
		t.Fatalf("pipelined bytes after CONNECT were lost or corrupted: got %q err=%v", echoed, err)
	}

	// 2. Portless IPv6 CONNECT [::1] must normalize to [::1]:443 and fail SSRF with 403 ssrf-blocked (not 502 missing port).
	conn2, err := net.DialTimeout("unix", sock, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn2.Close() }()
	_ = conn2.SetDeadline(time.Now().Add(3 * time.Second))
	if _, err := io.WriteString(conn2, "CONNECT [::1] HTTP/1.1\r\nHost: [::1]\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn2), &http.Request{Method: http.MethodConnect})
	if err != nil {
		t.Fatalf("read portless IPv6 CONNECT response failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Agent-Studio-Egress") != "ssrf-blocked" {
		t.Fatalf("expected 403 ssrf-blocked for portless IPv6 [::1], got %d (%s)", resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
	}
}

func TestR3SSRFBlocksIPv6NAT64DiscardAndIPv4Compatible(t *testing.T) {
	blocked := []string{
		"64:ff9b::169.254.169.254",
		"64:ff9b::127.0.0.1",
		"64:ff9b:1::10.0.0.1",
		"64:ff9b:1:abcd::1",
		"100::1",
		"100::ffff",
		"::127.0.0.1",
		"::169.254.169.254",
		"::10.0.0.1",
	}
	for _, raw := range blocked {
		ip := net.ParseIP(raw)
		if ip == nil {
			t.Fatalf("net.ParseIP(%q) returned nil", raw)
		}
		if !isPrivateOrSpecialIP(ip) {
			t.Fatalf("expected SSRF block for IPv6 special prefix %s", raw)
		}
		if _, err := safeDialContext(context.Background(), &net.Dialer{Timeout: 50 * time.Millisecond}, false, "tcp", net.JoinHostPort(raw, "80")); !errors.Is(err, ErrSSRFBlocked) {
			t.Fatalf("expected ErrSSRFBlocked dialing %s, got: %v", raw, err)
		}
	}
	for _, pub := range []string{"2001:4860:4860::8888", "2606:4700:4700::1111"} {
		if isPrivateOrSpecialIP(net.ParseIP(pub)) {
			t.Fatalf("public IPv6 %s must not be classified as private/special", pub)
		}
	}
}

func TestR3MCPSSEStreamClearsContentEncodingBefore502Error(t *testing.T) {
	cases := []struct {
		name     string
		encoding string
		body     string
		wantSub  string
	}{
		{name: "corrupt-gzip", encoding: "gzip", body: "not-valid-gzip-bytes", wantSub: "invalid gzip SSE stream"},
		{name: "unsupported-br", encoding: "br", body: "raw-brotli-bytes", wantSub: "unsupported SSE content-encoding: br"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				w.Header().Set("Content-Encoding", tc.encoding)
				w.WriteHeader(http.StatusOK)
				_, _ = io.WriteString(w, tc.body)
			}))
			defer upstream.Close()

			sock := shortUDSPath(t, "sse-502.sock")
			gw := NewGateway(sock)
			if err := gw.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = gw.Close(context.Background()) }()
			gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
				EgressRules: []proto.EgressRule{{Match: "127.0.0.1/32", Action: "direct"}},
				MCPServers: map[string]proto.MCPServerSpec{
					"bad-sse": {Transport: "sse", URL: upstream.URL + "/sse"},
				},
			}, nil))

			resp, err := udsHTTPClient(sock).Get("http://" + GatewayHost + "/_mcp/bad-sse")
			if err != nil {
				t.Fatalf("GET /_mcp/bad-sse failed: %v", err)
			}
			raw, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusBadGateway {
				t.Fatalf("expected 502 Bad Gateway, got %d (body=%q)", resp.StatusCode, string(raw))
			}
			if ce := resp.Header.Get("Content-Encoding"); ce != "" {
				t.Fatalf("502 error response must clear Content-Encoding header, got %q", ce)
			}
			if !strings.Contains(string(raw), tc.wantSub) {
				t.Fatalf("expected %q in 502 error body, got %q", tc.wantSub, string(raw))
			}
		})
	}
}
