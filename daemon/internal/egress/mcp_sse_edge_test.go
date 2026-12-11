package egress

import (
	"bufio"
	"compress/gzip"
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

func TestSSESessionSurvivesIdenticalPolicyEvictsChangedAndBlocksStaleRepopulate(t *testing.T) {
	staleEmit := make(chan struct{})
	releaseOld := make(chan struct{})
	defer close(releaseOld)

	oldUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("event: endpoint\ndata: /messages?session=1\n\n"))
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			// Wait until policy rotates, then emit another endpoint event from the STALE stream!
			select {
			case <-staleEmit:
				_, _ = w.Write([]byte("event: endpoint\ndata: /stale-inject?session=2\n\n"))
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
			case <-r.Context().Done():
				return
			}
			select {
			case <-releaseOld:
			case <-r.Context().Done():
			}
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("old-ok"))
	}))
	defer oldUpstream.Close()

	newUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("new-ok"))
	}))
	defer newUpstream.Close()

	gw := NewGateway(filepath.Join(t.TempDir(), "egress.sock"))
	if err := gw.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = gw.Close(shutCtx)
	}()

	contentV1 := proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1", Action: "direct"}, {Match: "*", Action: "direct"}},
		MCPServers: map[string]proto.MCPServerSpec{
			"legacy": {Transport: "sse", URL: oldUpstream.URL + "/sse"},
		},
	}
	gw.UpdatePolicy(BuildPolicy(contentV1, nil))

	baseURL, tok := gw.HostLoopback()
	client := &http.Client{Transport: &http.Transport{Proxy: nil}}
	sseURL := baseURL + "/_mcp/legacy"

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	getReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, sseURL, nil)
	getReq.Header.Set("Authorization", "Bearer "+tok)
	sseResp, err := client.Do(getReq)
	if err != nil {
		t.Fatal(err)
	}
	defer sseResp.Body.Close()

	br := bufio.NewReader(sseResp.Body)
	_, _ = br.ReadString('\n') // event: endpoint
	dataLine, err := br.ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	_, _ = br.ReadString('\n') // blank line
	epURI := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(dataLine), "data:"))
	parsedBase, _ := url.Parse(sseURL)
	postURL, _ := parsedBase.Parse(epURI)

	postTo := func(u string) int {
		req, _ := http.NewRequest(http.MethodPost, u, strings.NewReader(`{"method":"ping"}`))
		req.Header.Set("Authorization", "Bearer "+tok)
		resp, rErr := client.Do(req)
		if rErr != nil {
			t.Fatalf("POST %s failed: %v", u, rErr)
		}
		_ = resp.Body.Close()
		return resp.StatusCode
	}

	// 1. Initial POST works.
	if code := postTo(postURL.String()); code != http.StatusOK {
		t.Fatalf("initial SSE endpoint POST expected 200, got %d", code)
	}

	// 2. Re-installing an IDENTICAL policy MUST preserve the live SSE session (still 200!).
	gw.UpdatePolicy(BuildPolicy(contentV1, nil))
	if code := postTo(postURL.String()); code != http.StatusOK {
		t.Fatalf("identical policy re-sync broke live SSE session: expected 200, got %d", code)
	}

	// 3. Changing route upstream URL MUST evict the old session (now 403!).
	contentV2 := proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1", Action: "direct"}, {Match: "*", Action: "direct"}},
		MCPServers: map[string]proto.MCPServerSpec{
			"legacy": {Transport: "sse", URL: newUpstream.URL + "/sse"},
		},
	}
	gw.UpdatePolicy(BuildPolicy(contentV2, nil))
	if code := postTo(postURL.String()); code != http.StatusForbidden {
		t.Fatalf("changed SSE route must evict old endpoint: expected 403, got %d", code)
	}

	// 4. Old open SSE stream emitting a late endpoint event MUST NOT repopulate the new route
	//    and MUST emit an explicit error event instead of falling through raw /stale-inject!
	close(staleEmit)
	ev2, _ := br.ReadString('\n')
	data2, _ := br.ReadString('\n')
	if strings.TrimSpace(ev2) != "event: error" || !strings.Contains(data2, "stale-sse-route-generation") {
		t.Fatalf("expected explicit error event on stale stream endpoint, got ev=%q data=%q", ev2, data2)
	}
	if code := postTo(baseURL + "/_mcp/legacy/__sse_endpoint/g2/stale-inject?session=2"); code != http.StatusForbidden {
		t.Fatalf("stale stream repopulated changed route: expected 403, got %d", code)
	}
}

func TestGzipSSEStreamRewritesEndpointAndCompletesInitializePost(t *testing.T) {
	for _, forceGzip := range []bool{false, true} {
		name := "negotiate-identity"
		if forceGzip {
			name = "forced-gzip-upstream"
		}
		t.Run(name, func(t *testing.T) {
			release := make(chan struct{})
			defer close(release)
			var mu sync.Mutex
			var initSeen string

			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodGet {
					w.Header().Set("Content-Type", "text/event-stream")
					useGzip := forceGzip || strings.Contains(r.Header.Get("Accept-Encoding"), "gzip")
					if useGzip {
						w.Header().Set("Content-Encoding", "gzip")
						w.WriteHeader(http.StatusOK)
						gz := gzip.NewWriter(w)
						_, _ = gz.Write([]byte("event: endpoint\ndata: /messages?session=99\n\n"))
						_ = gz.Flush()
						if f, ok := w.(http.Flusher); ok {
							f.Flush()
						}
						select {
						case <-release:
						case <-r.Context().Done():
						}
						_ = gz.Close()
						return
					}
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write([]byte("event: endpoint\ndata: /messages?session=99\n\n"))
					if f, ok := w.(http.Flusher); ok {
						f.Flush()
					}
					select {
					case <-release:
					case <-r.Context().Done():
					}
					return
				}
				body, _ := io.ReadAll(r.Body)
				mu.Lock()
				initSeen = r.Method + " " + r.URL.RequestURI() + " " + string(body)
				mu.Unlock()
				w.WriteHeader(http.StatusAccepted)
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
					"gz": {Transport: "sse", URL: upstream.URL + "/sse"},
				},
			}, nil))

			baseURL, tok := gw.HostLoopback()
			sseURL := baseURL + "/_mcp/gz"
			client := &http.Client{Transport: &http.Transport{Proxy: nil, DisableCompression: true}}

			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			req, _ := http.NewRequestWithContext(ctx, http.MethodGet, sseURL, nil)
			req.Header.Set("Authorization", "Bearer "+tok)
			req.Header.Set("Accept-Encoding", "gzip") // explicitly request gzip like real clients!
			resp, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()

			var bodyReader io.Reader = resp.Body
			if strings.EqualFold(resp.Header.Get("Content-Encoding"), "gzip") {
				gzr, gzErr := gzip.NewReader(resp.Body)
				if gzErr != nil {
					t.Fatalf("unexpected invalid gzip from gateway: %v", gzErr)
				}
				defer gzr.Close()
				bodyReader = gzr
			}
			br := bufio.NewReader(bodyReader)
			evLine, err := br.ReadString('\n')
			if err != nil {
				t.Fatal(err)
			}
			dataLine, err := br.ReadString('\n')
			if err != nil {
				t.Fatal(err)
			}
			if strings.TrimSpace(evLine) != "event: endpoint" {
				t.Fatalf("unexpected event line: %q", evLine)
			}
			epURI := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(dataLine), "data:"))
			if !strings.HasPrefix(epURI, "/_mcp/gz/__sse_endpoint/") {
				t.Fatalf("gzip SSE endpoint was NOT rewritten: %q", epURI)
			}
			parsedBase, _ := url.Parse(sseURL)
			postTarget, _ := parsedBase.Parse(epURI)
			pReq, _ := http.NewRequest(http.MethodPost, postTarget.String(), strings.NewReader(`{"method":"initialize"}`))
			pReq.Header.Set("Authorization", "Bearer "+tok)
			pResp, err := client.Do(pReq)
			if err != nil {
				t.Fatal(err)
			}
			_ = pResp.Body.Close()
			if pResp.StatusCode != http.StatusAccepted {
				t.Fatalf("expected 202 initialize after gzip SSE, got %d", pResp.StatusCode)
			}
			mu.Lock()
			got := initSeen
			mu.Unlock()
			if !strings.Contains(got, "POST /messages?session=99") || !strings.Contains(got, `"initialize"`) {
				t.Fatalf("upstream did not receive initialize: %q", got)
			}
		})
	}
}

func TestSSEFollowUpPreservesEscapedPathSegment(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	var mu sync.Mutex
	var gotEscapedPath, gotQuery string

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("event: endpoint\ndata: /messages/a%2Fb?session=42\n\n"))
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case <-release:
			case <-r.Context().Done():
			}
			return
		}
		mu.Lock()
		gotEscapedPath = r.URL.EscapedPath()
		gotQuery = r.URL.RawQuery
		mu.Unlock()
		w.WriteHeader(http.StatusAccepted)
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
			"esc": {Transport: "sse", URL: upstream.URL + "/sse"},
		},
	}, nil))

	baseURL, tok := gw.HostLoopback()
	sseURL := baseURL + "/_mcp/esc"
	client := &http.Client{Transport: &http.Transport{Proxy: nil}}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	getReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, sseURL, nil)
	getReq.Header.Set("Authorization", "Bearer "+tok)
	resp, err := client.Do(getReq)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()

	br := bufio.NewReader(resp.Body)
	_, _ = br.ReadString('\n')
	dataLine, err := br.ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	epURI := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(dataLine), "data:"))
	if epURI != "/_mcp/esc/__sse_endpoint/g1/messages/a%2Fb?session=42" {
		t.Fatalf("expected escaped endpoint, got %q", epURI)
	}

	parsedBase, _ := url.Parse(sseURL)
	postTarget, _ := parsedBase.Parse(epURI)
	pReq, _ := http.NewRequest(http.MethodPost, postTarget.String(), strings.NewReader(`{"method":"initialize"}`))
	pReq.Header.Set("Authorization", "Bearer "+tok)
	pResp, err := client.Do(pReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = pResp.Body.Close()
	if pResp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 for escaped endpoint POST, got %d", pResp.StatusCode)
	}
	mu.Lock()
	if gotEscapedPath != "/messages/a%2Fb" || gotQuery != "session=42" {
		t.Fatalf("upstream lost path segment escape: escapedPath=%q query=%q", gotEscapedPath, gotQuery)
	}
	mu.Unlock()

	// Unescaped /messages/a/b MUST NOT match advertised /messages/a%2Fb!
	badReq, _ := http.NewRequest(http.MethodPost, baseURL+"/_mcp/esc/__sse_endpoint/g1/messages/a/b?session=42", strings.NewReader(`{}`))
	badReq.Header.Set("Authorization", "Bearer "+tok)
	badResp, err := client.Do(badReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusForbidden {
		t.Fatalf("unescaped /messages/a/b must not bypass advertised /messages/a%%2Fb: got %d", badResp.StatusCode)
	}
}
