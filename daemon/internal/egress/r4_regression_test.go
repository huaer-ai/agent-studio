package egress

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestR4GatewayStartRefusesUnlinkingActiveSocketAndReclaimsStale(t *testing.T) {
	sock := shortUDSPath(t, "active-egress.sock")
	gw1 := NewGateway(sock)
	if err := gw1.Start(); err != nil {
		t.Fatalf("gw1.Start failed: %v", err)
	}
	defer func() { _ = gw1.Close(context.Background()) }()

	info1, err := os.Lstat(sock)
	if err != nil {
		t.Fatalf("stat gw1 socket: %v", err)
	}

	gw2 := NewGateway(sock)
	if err := gw2.Start(); err == nil || !strings.Contains(err.Error(), "egress gateway socket already active") {
		_ = gw2.Close(context.Background())
		t.Fatalf("expected active socket error from duplicate gw2.Start, got: %v", err)
	}
	infoAfter, err := os.Lstat(sock)
	if err != nil || !os.SameFile(info1, infoAfter) {
		t.Fatalf("duplicate gw2.Start unlinked or replaced active gw1 socket: err=%v", err)
	}

	resp, err := udsHTTPClient(sock).Get("http://" + GatewayHost + "/_llm/missing/test")
	if err != nil {
		t.Fatalf("gw1 stopped serving after duplicate Start attempt: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 from live gw1, got %d", resp.StatusCode)
	}

	// Stale socket left behind after crash (closed listener with unlink disabled) MUST be reclaimed cleanly.
	staleSock := shortUDSPath(t, "stale-egress.sock")
	ln, err := net.Listen("unix", staleSock)
	if err != nil {
		t.Fatalf("listen stale sock: %v", err)
	}
	if ul, ok := ln.(*net.UnixListener); ok {
		ul.SetUnlinkOnClose(false)
	}
	_ = ln.Close()

	gw3 := NewGateway(staleSock)
	if err := gw3.Start(); err != nil {
		t.Fatalf("gw3.Start failed to reclaim stale socket: %v", err)
	}
	defer func() { _ = gw3.Close(context.Background()) }()
	if !gw3.Status().Listening {
		t.Fatal("expected gw3 to be listening after reclaiming stale socket")
	}
}

func TestR4MCPSSEEncodingHeadersBOMCRLFCRAndOOMCaps(t *testing.T) {
	gzipBytes := func(raw string) []byte {
		var buf bytes.Buffer
		zw := gzip.NewWriter(&buf)
		_, _ = io.WriteString(zw, raw)
		_ = zw.Close()
		return buf.Bytes()
	}

	// 1. Multi-header & comma-separated Content-Encoding validation.
	encCases := []struct {
		name       string
		headers    []string
		body       []byte
		wantStatus int
		wantSub    string
	}{
		{
			name:       "identity-then-gzip-ok",
			headers:    []string{"identity", "gzip"},
			body:       gzipBytes("event: endpoint\ndata: /messages?id=1\n\n"),
			wantStatus: http.StatusOK,
			wantSub:    "data: /_mcp/sse-r4/__sse_endpoint/g1/messages?id=1",
		},
		{
			name:       "double-gzip-rejected",
			headers:    []string{"gzip", "gzip"},
			body:       gzipBytes("event: endpoint\ndata: /messages\n\n"),
			wantStatus: http.StatusBadGateway,
			wantSub:    "unsupported SSE content-encoding",
		},
		{
			name:       "identity-then-br-rejected",
			headers:    []string{"identity", "br"},
			body:       []byte("raw"),
			wantStatus: http.StatusBadGateway,
			wantSub:    "unsupported SSE content-encoding",
		},
		{
			name:       "comma-gzip-br-rejected",
			headers:    []string{"gzip, br"},
			body:       []byte("raw"),
			wantStatus: http.StatusBadGateway,
			wantSub:    "unsupported SSE content-encoding",
		},
	}

	for _, tc := range encCases {
		t.Run(tc.name, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				for _, h := range tc.headers {
					w.Header().Add("Content-Encoding", h)
				}
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(tc.body)
			}))
			defer upstream.Close()

			sock := shortUDSPath(t, "sse-enc.sock")
			gw := NewGateway(sock)
			if err := gw.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = gw.Close(context.Background()) }()
			gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
				EgressRules: []proto.EgressRule{{Match: "127.0.0.1/32", Action: "direct"}},
				MCPServers:  map[string]proto.MCPServerSpec{"sse-r4": {Transport: "sse", URL: upstream.URL + "/sse"}},
			}, nil))

			resp, err := udsHTTPClient(sock).Get("http://" + GatewayHost + "/_mcp/sse-r4")
			if err != nil {
				t.Fatalf("GET failed: %v", err)
			}
			raw, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != tc.wantStatus {
				t.Fatalf("expected status %d, got %d (body=%q)", tc.wantStatus, resp.StatusCode, string(raw))
			}
			if ce := resp.Header.Get("Content-Encoding"); ce != "" {
				t.Fatalf("expected empty Content-Encoding header, got %q", ce)
			}
			if !strings.Contains(string(raw), tc.wantSub) {
				t.Fatalf("expected %q in response body, got %q", tc.wantSub, string(raw))
			}
		})
	}

	// 2. UTF-8 BOM + standalone CR streaming flush + CRLF normalization.
	t.Run("bom-and-cr-flush-and-crlf-normalization", func(t *testing.T) {
		release := make(chan struct{})
		var releaseOnce sync.Once
		releaseStream := func() { releaseOnce.Do(func() { close(release) }) }
		defer releaseStream()
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			// Leading UTF-8 BOM + standalone CR-delimited endpoint event while keeping stream open!
			_, _ = io.WriteString(w, "\xEF\xBB\xBFevent: endpoint\rdata: /cr-ep?x=1\r\r")
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case <-release:
			case <-r.Context().Done():
			}
			_, _ = io.WriteString(w, "event: message\r\ndata: hi\r\n\r\n")
		}))
		defer upstream.Close()

		sock := shortUDSPath(t, "sse-cr.sock")
		gw := NewGateway(sock)
		if err := gw.Start(); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = gw.Close(context.Background()) }()
		gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
			EgressRules: []proto.EgressRule{{Match: "127.0.0.1/32", Action: "direct"}},
			MCPServers:  map[string]proto.MCPServerSpec{"sse-cr": {Transport: "sse", URL: upstream.URL + "/sse"}},
		}, nil))

		resp, err := udsHTTPClient(sock).Get("http://" + GatewayHost + "/_mcp/sse-cr")
		if err != nil {
			t.Fatalf("GET sse-cr failed: %v", err)
		}
		defer resp.Body.Close()
		br := bufio.NewReader(resp.Body)
		firstTwo := make(chan string, 1)
		go func() {
			l1, _ := br.ReadString('\n')
			l2, _ := br.ReadString('\n')
			l3, _ := br.ReadString('\n')
			firstTwo <- l1 + l2 + l3
		}()
		var gotFirst string
		select {
		case gotFirst = <-firstTwo:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for BOM+CR-terminated endpoint event to flush")
		}
		if gotFirst != "event: endpoint\ndata: /_mcp/sse-cr/__sse_endpoint/g1/cr-ep?x=1\n\n" {
			t.Fatalf("unexpected rewritten BOM+CR event: %q", gotFirst)
		}
		releaseStream()
		rest, _ := io.ReadAll(br)
		if string(rest) != "event: message\ndata: hi\n\n" || strings.Contains(string(rest), "\r") {
			t.Fatalf("expected LF-normalized second event without CR, got %q", string(rest))
		}
	})

	// 3. Single-line (>1 MiB) and rawBlock (>4 MiB) OOM caps emit sse-event-too-large and close cleanly.
	for _, tc := range []struct {
		name  string
		write func(w io.Writer)
	}{
		{
			name: "line-exceeds-1MiB",
			write: func(w io.Writer) {
				_, _ = io.WriteString(w, "data: ")
				_, _ = w.Write(bytes.Repeat([]byte("a"), maxMCPSSELineBytes+32))
				_, _ = io.WriteString(w, "\n\n")
			},
		},
		{
			name: "block-exceeds-4MiB",
			write: func(w io.Writer) {
				chunk := "data: " + strings.Repeat("b", 512*1024) + "\n"
				for i := 0; i < 10; i++ {
					_, _ = io.WriteString(w, chunk)
				}
				_, _ = io.WriteString(w, "\n")
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(http.StatusOK)
				tc.write(w)
			}))
			defer upstream.Close()

			sock := shortUDSPath(t, "sse-cap.sock")
			gw := NewGateway(sock)
			if err := gw.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = gw.Close(context.Background()) }()
			gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
				EgressRules: []proto.EgressRule{{Match: "127.0.0.1/32", Action: "direct"}},
				MCPServers:  map[string]proto.MCPServerSpec{"sse-cap": {Transport: "sse", URL: upstream.URL + "/sse"}},
			}, nil))

			resp, err := udsHTTPClient(sock).Get("http://" + GatewayHost + "/_mcp/sse-cap")
			if err != nil {
				t.Fatalf("GET sse-cap failed: %v", err)
			}
			body, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if !strings.Contains(string(body), "event: error\ndata: sse-event-too-large\n\n") {
				t.Fatalf("expected sse-event-too-large error event, got %q", string(body))
			}
		})
	}
}

func TestR4HopByHopHeaderStripping101RejectionAndTransportTimeouts(t *testing.T) {
	// 1. Verify transport timeout defaults on newUpstreamProxyTransport & newPolicyTransport.
	upURL, _ := url.Parse("http://proxy.example:3128")
	upTr := newUpstreamProxyTransport(&CompiledRule{UpstreamURL: upURL})
	if upTr.DialContext == nil || upTr.TLSHandshakeTimeout != 15*time.Second || upTr.IdleConnTimeout != 15*time.Second {
		t.Fatalf("unexpected upstream proxy transport timeouts: dial=%v tls=%v idle=%v", upTr.DialContext != nil, upTr.TLSHandshakeTimeout, upTr.IdleConnTimeout)
	}
	polTr := newPolicyTransport(BuildPolicy(proto.ProfileContent{}, nil))
	if polTr.TLSHandshakeTimeout != 15*time.Second || polTr.IdleConnTimeout != 15*time.Second {
		t.Fatalf("unexpected policy transport timeouts: tls=%v idle=%v", polTr.TLSHandshakeTimeout, polTr.IdleConnTimeout)
	}

	// 2. Reverse gateway strips Connection-nominated + standard hop-by-hop headers on request and response,
	//    while preserving gateway-injected auth headers even if client sends Connection: x-api-key!
	var seenMu sync.Mutex
	var sawSecretHop, sawUpgrade, sawAPIKey string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/upgrade" {
			hj, ok := w.(http.Hijacker)
			if !ok {
				http.Error(w, "no hijack", http.StatusInternalServerError)
				return
			}
			conn, rw, err := hj.Hijack()
			if err != nil {
				return
			}
			defer func() { _ = conn.Close() }()
			_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
			_ = rw.Flush()
			return
		}
		seenMu.Lock()
		sawSecretHop = r.Header.Get("X-Client-Hop")
		sawUpgrade = r.Header.Get("Upgrade")
		sawAPIKey = r.Header.Get("x-api-key")
		seenMu.Unlock()
		w.Header().Set("Connection", "X-Upstream-Hop, Keep-Alive")
		w.Header().Set("X-Upstream-Hop", "must-strip")
		w.Header().Set("Keep-Alive", "timeout=5")
		w.Header().Set("Upgrade", "h2c")
		w.Header().Set("X-Keep", "preserved")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "ok")
	}))
	defer upstream.Close()

	sock := shortUDSPath(t, "hop.sock")
	gw := NewGateway(sock)
	if err := gw.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = gw.Close(context.Background()) }()
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1/32", Action: "direct"}},
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"anth": {API: "anthropic-messages", BaseURL: upstream.URL, APIKeyRef: "AGENT_STUDIO_ANTH"},
			},
		},
	}, map[string]string{"AGENT_STUDIO_ANTH": "sk-real-hop-key"}))

	client := udsHTTPClient(sock)
	req, _ := http.NewRequest(http.MethodGet, "http://"+GatewayHost+"/_llm/anth/v1/messages", nil)
	req.Header.Set("Connection", "X-Client-Hop, x-api-key, Upgrade")
	req.Header.Set("X-Client-Hop", "smuggled")
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("x-api-key", "placeholder")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("reverse gateway hop test failed: %v", err)
	}
	_, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 OK, got %d", resp.StatusCode)
	}
	seenMu.Lock()
	gotSecretHop, gotUpgrade, gotAPIKey := sawSecretHop, sawUpgrade, sawAPIKey
	seenMu.Unlock()
	if gotSecretHop != "" || gotUpgrade != "" {
		t.Fatalf("hop-by-hop request headers leaked upstream: hop=%q upgrade=%q", gotSecretHop, gotUpgrade)
	}
	if gotAPIKey != "sk-real-hop-key" {
		t.Fatalf("Connection: x-api-key stripped gateway-injected auth! got %q", gotAPIKey)
	}
	if resp.Header.Get("X-Upstream-Hop") != "" || resp.Header.Get("Upgrade") != "" || resp.Header.Get("Keep-Alive") != "" {
		t.Fatalf("hop-by-hop response headers leaked to client: %+v", resp.Header)
	}
	if resp.Header.Get("X-Keep") != "preserved" {
		t.Fatalf("non-hop-by-hop header lost: %+v", resp.Header)
	}

	// 3. 101 Switching Protocols MUST be rejected with 502 Bad Gateway on BOTH reverse gateway and HTTP proxy.
	resp101, err := client.Get("http://" + GatewayHost + "/_llm/anth/upgrade")
	if err != nil {
		t.Fatalf("reverse gateway 101 request error: %v", err)
	}
	_ = resp101.Body.Close()
	if resp101.StatusCode != http.StatusBadGateway {
		t.Fatalf("expected 502 for reverse gateway 101 upgrade, got %d", resp101.StatusCode)
	}

	proxyClient := &http.Client{
		Transport: &http.Transport{
			Proxy: func(*http.Request) (*url.URL, error) { return url.Parse("http://unix-proxy") },
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sock)
			},
		},
	}
	pResp101, err := proxyClient.Get(upstream.URL + "/upgrade")
	if err != nil {
		t.Fatalf("http proxy 101 request error: %v", err)
	}
	_ = pResp101.Body.Close()
	if pResp101.StatusCode != http.StatusBadGateway {
		t.Fatalf("expected 502 for http proxy 101 upgrade, got %d", pResp101.StatusCode)
	}

	// 4. Sanity check removeHopByHopHeaders directly.
	hdr := http.Header{
		"Connection":         {"X-Custom-One, X-Custom-Two"},
		"X-Custom-One":       {"1"},
		"X-Custom-Two":       {"2"},
		"Proxy-Connection":   {"keep-alive"},
		"Proxy-Authenticate": {"Basic"},
		"Te":                 {"trailers"},
		"Trailer":            {"X-Checksum"},
		"Transfer-Encoding":  {"chunked"},
		"X-Safe":             {"keep"},
	}
	removeHopByHopHeaders(hdr)
	if len(hdr) != 1 || hdr.Get("X-Safe") != "keep" {
		t.Fatalf("expected only X-Safe remaining after removeHopByHopHeaders, got %+v", hdr)
	}
}
