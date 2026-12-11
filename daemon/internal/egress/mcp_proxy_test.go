package egress

import (
	"bufio"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestMCPSSEEndpointRewriteSupportsInitializePostAndStaysScoped(t *testing.T) {
	releaseSSE := make(chan struct{})
	defer close(releaseSSE)

	var mu sync.Mutex
	var gotInitPath, gotInitQuery, gotInitAuth, gotInitBody string

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/sse" && r.URL.RawQuery == "version=1":
			if r.Header.Get("Authorization") != "Bearer real-sse-secret" {
				http.Error(w, "missing upstream auth", http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("event: endpoint\ndata: /messages?session=42\n\n"))
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case <-releaseSSE:
			case <-r.Context().Done():
			}
		case r.Method == http.MethodPost && r.URL.Path == "/messages":
			body, _ := io.ReadAll(r.Body)
			mu.Lock()
			gotInitPath = r.URL.Path
			gotInitQuery = r.URL.RawQuery
			gotInitAuth = r.Header.Get("Authorization")
			gotInitBody = string(body)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05"}}`))
		default:
			http.Error(w, "unexpected path "+r.URL.RequestURI(), http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	gw := NewGateway(filepath.Join(t.TempDir(), "egress.sock"))
	if err := gw.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = gw.Close(shutCtx)
	}()

	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1", Action: "direct"}, {Match: "*", Action: "direct"}},
		MCPServers: map[string]proto.MCPServerSpec{
			"legacy": {
				Transport:   "sse",
				URL:         upstream.URL + "/api/sse?version=1",
				Credentials: map[string]string{"AUTHORIZATION": "AGENT_STUDIO_SSE_KEY"},
			},
		},
	}, map[string]string{"AGENT_STUDIO_SSE_KEY": "Bearer real-sse-secret"}))

	baseURL, tok := gw.HostLoopback()
	sseURL := baseURL + "/_mcp/legacy"
	client := &http.Client{Transport: &http.Transport{Proxy: nil}}

	// 1. Open SSE stream and receive rewritten endpoint while stream stays open.
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, sseURL, nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("SSE GET failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 SSE stream, got %d", resp.StatusCode)
	}
	br := bufio.NewReader(resp.Body)
	evLine, err := br.ReadString('\n')
	if err != nil {
		t.Fatalf("read event line: %v", err)
	}
	dataLine, err := br.ReadString('\n')
	if err != nil {
		t.Fatalf("read data line: %v", err)
	}
	if strings.TrimSpace(evLine) != "event: endpoint" {
		t.Fatalf("unexpected event line: %q", evLine)
	}
	rawEndpoint := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(dataLine), "data:"))
	parsedBase, _ := url.Parse(sseURL)
	postTarget, err := parsedBase.Parse(rawEndpoint)
	if err != nil {
		t.Fatalf("parse rewritten endpoint %q: %v", rawEndpoint, err)
	}

	// 2. Client resolves endpoint relative to SSE URL and POSTs MCP initialize with loopback auth.
	initPayload := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}`
	postReq, _ := http.NewRequest(http.MethodPost, postTarget.String(), strings.NewReader(initPayload))
	postReq.Header.Set("Authorization", "Bearer "+tok)
	postReq.Header.Set("Content-Type", "application/json")
	postResp, err := client.Do(postReq)
	if err != nil {
		t.Fatalf("initialize POST to %s failed: %v", postTarget.String(), err)
	}
	_ = postResp.Body.Close()
	if postResp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 from initialize POST (%s), got %d", postTarget.String(), postResp.StatusCode)
	}
	mu.Lock()
	if gotInitPath != "/messages" || gotInitQuery != "session=42" || gotInitAuth != "Bearer real-sse-secret" || !strings.Contains(gotInitBody, `"method":"initialize"`) {
		t.Fatalf("upstream did not receive exact initialize: path=%q query=%q auth=%q body=%q", gotInitPath, gotInitQuery, gotInitAuth, gotInitBody)
	}
	mu.Unlock()

	// 3. Gateway root /messages and unadvertised /__sse_endpoint paths MUST remain 403 Forbidden!
	for _, blocked := range []string{
		baseURL + "/messages?session=42",
		baseURL + "/_mcp/legacy/__sse_endpoint/admin?session=42",
	} {
		bReq, _ := http.NewRequest(http.MethodPost, blocked, strings.NewReader(`{}`))
		bReq.Header.Set("Authorization", "Bearer "+tok)
		bResp, bErr := client.Do(bReq)
		if bErr != nil {
			t.Fatalf("probe %s failed: %v", blocked, bErr)
		}
		_ = bResp.Body.Close()
		if bResp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 for %s, got %d", blocked, bResp.StatusCode)
		}
	}
}

func TestHTTPMCPPreservesExactPathAndFixedQueryWithoutTrailingSlash(t *testing.T) {
	var mu sync.Mutex
	var seen []string

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seen = append(seen, r.Method+" "+r.URL.RequestURI()+" "+r.Header.Get("Authorization"))
		mu.Unlock()
		// Strictly reject trailing slash or missing version=2!
		if r.URL.Path != "/mcp" || r.URL.Query().Get("version") != "2" {
			http.Error(w, "strict path/query mismatch: "+r.URL.RequestURI(), http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"ok":true}}`))
	}))
	defer upstream.Close()

	gw := NewGateway(filepath.Join(t.TempDir(), "egress.sock"))
	if err := gw.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = gw.Close(shutCtx)
	}()

	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1", Action: "direct"}, {Match: "*", Action: "direct"}},
		MCPServers: map[string]proto.MCPServerSpec{
			"docs": {
				Transport:   "http",
				URL:         upstream.URL + "/mcp?version=2",
				Credentials: map[string]string{"AUTHORIZATION": "AGENT_STUDIO_DOCS_KEY"},
			},
		},
	}, map[string]string{"AGENT_STUDIO_DOCS_KEY": "Bearer real-docs-token"}))

	baseURL, tok := gw.HostLoopback()
	client := &http.Client{Transport: &http.Transport{Proxy: nil}}

	// 1. Exact POST /_mcp/docs -> upstream MUST receive POST /mcp?version=2 (NO trailing slash!).
	req1, _ := http.NewRequest(http.MethodPost, baseURL+"/_mcp/docs", strings.NewReader(`{"method":"initialize"}`))
	req1.Header.Set("Authorization", "Bearer "+tok)
	resp1, err := client.Do(req1)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp1.Body.Close()
	if resp1.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for exact /mcp?version=2, got %d (seen=%v)", resp1.StatusCode, seen)
	}

	// 2. Client-supplied query param merges cleanly with fixed version=2!
	req2, _ := http.NewRequest(http.MethodPost, baseURL+"/_mcp/docs?cursor=abc", strings.NewReader(`{"method":"tools/list"}`))
	req2.Header.Set("Authorization", "Bearer "+tok)
	resp2, err := client.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for merged query, got %d (seen=%v)", resp2.StatusCode, seen)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(seen) != 2 || seen[0] != "POST /mcp?version=2 Bearer real-docs-token" || seen[1] != "POST /mcp?version=2&cursor=abc Bearer real-docs-token" {
		t.Fatalf("unexpected upstream requests: %#v", seen)
	}
}
