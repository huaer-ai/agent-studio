package egress

import (
	"bufio"
	"context"
	"fmt"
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

func TestSSERouteSnapshotAtomicAndGenerationPinnedAcrossSamePathRotation(t *testing.T) {
	rel1, rel2 := make(chan struct{}), make(chan struct{})
	defer close(rel1)
	defer close(rel2)

	makeUpstream := func(tag string, rel chan struct{}) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet {
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte("event: endpoint\ndata: /messages?session=1\n\n"))
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
				select {
				case <-rel:
				case <-r.Context().Done():
				}
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(tag))
		}))
	}
	up1 := makeUpstream("upstream-1", rel1)
	defer up1.Close()
	up2 := makeUpstream("upstream-2", rel2)
	defer up2.Close()

	gw := NewGateway(filepath.Join(t.TempDir(), "egress.sock"))
	if err := gw.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = gw.Close(shutCtx)
	}()

	mkPolicy := func(u string) *Policy {
		return BuildPolicy(proto.ProfileContent{
			EgressRules: []proto.EgressRule{{Match: "127.0.0.1", Action: "direct"}, {Match: "*", Action: "direct"}},
			MCPServers:  map[string]proto.MCPServerSpec{"srv": {Transport: "sse", URL: u + "/sse"}},
		}, nil)
	}
	gw.UpdatePolicy(mkPolicy(up1.URL))

	baseURL, tok := gw.HostLoopback()
	client := &http.Client{Transport: &http.Transport{Proxy: nil}}
	sseURL := baseURL + "/_mcp/srv"

	openSSE := func() (*http.Response, string) {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		t.Cleanup(cancel)
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, sseURL, nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		br := bufio.NewReader(resp.Body)
		_, _ = br.ReadString('\n')
		dl, err := br.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		parsedBase, _ := url.Parse(sseURL)
		ep, _ := parsedBase.Parse(strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(dl), "data:")))
		return resp, ep.String()
	}

	resp1, ep1 := openSSE()
	defer resp1.Body.Close()

	// Rotate to up2 (which ALSO advertises /messages!). Old g1 URL MUST be rejected (403) while new g2 URL works (200)!
	gw.UpdatePolicy(mkPolicy(up2.URL))
	resp2, ep2 := openSSE()
	defer resp2.Body.Close()

	post := func(u string) (int, string) {
		req, _ := http.NewRequest(http.MethodPost, u, strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer "+tok)
		r, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(r.Body)
		_ = r.Body.Close()
		return r.StatusCode, string(b)
	}
	if code, _ := post(ep1); code != http.StatusForbidden {
		t.Fatalf("stale generation URL %s must be 403 even when new upstream also advertises /messages, got %d", ep1, code)
	}
	if code, body := post(ep2); code != http.StatusOK || body != "upstream-2" {
		t.Fatalf("new generation URL %s expected 200 upstream-2, got %d %q", ep2, code, body)
	}

	// Concurrent snapshot atomicity stress test: route TargetBase and sseRouteGen MUST always match the same policy!
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 400; i++ {
			if i%2 == 0 {
				gw.UpdatePolicy(mkPolicy(up1.URL))
			} else {
				gw.UpdatePolicy(mkPolicy(up2.URL))
			}
		}
		close(stop)
	}()
	for {
		select {
		case <-stop:
			wg.Wait()
			return
		default:
			snap := gw.snapshotReverseRoute("/_mcp/srv", "")
			if snap.notFound || snap.sseRouteGen == 0 {
				t.Fatalf("unexpected empty snapshot during concurrent rotation: %+v", snap)
			}
			// Even generations belong to up2 (gen=2,4,...), odd generations belong to up1 (gen=1,3,...)!
			wantHost := up1.URL
			if snap.sseRouteGen%2 == 0 {
				wantHost = up2.URL
			}
			if !strings.HasPrefix(snap.target.String(), wantHost) {
				t.Fatalf("non-atomic route/generation pair! gen=%d target=%s want=%s", snap.sseRouteGen, snap.target.String(), wantHost)
			}
		}
	}
}

func TestSSEEndpointCapacityNeverBulkRevokesActiveSessionsAndFailsClosedOnBadEndpoint(t *testing.T) {
	gw := NewGateway(filepath.Join(t.TempDir(), "egress.sock"))
	if err := gw.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = gw.Close(shutCtx)
	}()

	// 1. Cross-origin endpoint MUST NOT fall through raw — must emit explicit error event and close!
	evilUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("event: endpoint\ndata: http://evil.invalid/steal?session=7\n\n"))
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
	}))
	defer evilUpstream.Close()

	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1", Action: "direct"}, {Match: "*", Action: "direct"}},
		MCPServers: map[string]proto.MCPServerSpec{
			"evil": {Transport: "sse", URL: evilUpstream.URL + "/sse"},
			"cap":  {Transport: "sse", URL: evilUpstream.URL + "/cap"},
		},
	}, nil))

	baseURL, tok := gw.HostLoopback()
	client := &http.Client{Transport: &http.Transport{Proxy: nil}}
	req, _ := http.NewRequest(http.MethodGet, baseURL+"/_mcp/evil", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	bodyBytes, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	body := string(bodyBytes)
	if strings.Contains(body, "evil.invalid") {
		t.Fatalf("cross-origin endpoint leaked raw into SSE stream: %q", body)
	}
	if !strings.Contains(body, "event: error") || !strings.Contains(body, "cross-origin-endpoint") {
		t.Fatalf("expected explicit error event on rejected endpoint, got: %q", body)
	}

	// 2. Register 64 active distinct paths on "cap": duplicate re-registration MUST NOT wipe existing paths,
	//    65th new path while all 64 are active MUST fail closed without revoking p0..p63,
	//    and closing stream p0 lets p65 reclaim ONLY inactive p0 while keeping p1..p63 valid!
	snap := gw.snapshotReverseRoute("/_mcp/cap", "")
	gen := snap.sseRouteGen
	streamOwned := make([]map[string]bool, maxSSEEndpointPaths)
	for i := 0; i < maxSSEEndpointPaths; i++ {
		streamOwned[i] = map[string]bool{}
		if reason := gw.registerSSEEndpoint("cap", gen, fmt.Sprintf("/m/%d", i), streamOwned[i]); reason != "" {
			t.Fatalf("register path %d failed: %s", i, reason)
		}
	}
	// Duplicate registration of existing /m/0 MUST succeed without evicting anything!
	dupOwned := map[string]bool{}
	if reason := gw.registerSSEEndpoint("cap", gen, "/m/0", dupOwned); reason != "" {
		t.Fatalf("duplicate registration failed at capacity: %s", reason)
	}
	gw.releaseSSEStreamPaths("cap", gen, dupOwned)

	// Brand-new 65th path while all 64 streams are active MUST be rejected without bulk-evicting p0..p63!
	overflowOwned := map[string]bool{}
	if reason := gw.registerSSEEndpoint("cap", gen, "/m/overflow", overflowOwned); reason != "sse-endpoint-capacity-exceeded" {
		t.Fatalf("expected sse-endpoint-capacity-exceeded when all 64 active, got %q", reason)
	}
	for i := 0; i < maxSSEEndpointPaths; i++ {
		check := gw.snapshotReverseRoute(fmt.Sprintf("/_mcp/cap/__sse_endpoint/g%d/m/%d", gen, i), "")
		if check.sseDenied {
			t.Fatalf("active path /m/%d was revoked on capacity overflow!", i)
		}
	}

	// Close stream 0 -> /m/0 becomes inactive (reclaimable); new /m/65 reclaims ONLY /m/0, preserving /m/1../m/63!
	gw.releaseSSEStreamPaths("cap", gen, streamOwned[0])
	newOwned := map[string]bool{}
	if reason := gw.registerSSEEndpoint("cap", gen, "/m/65", newOwned); reason != "" {
		t.Fatalf("expected inactive path reclamation for /m/65, got %q", reason)
	}
	if check := gw.snapshotReverseRoute(fmt.Sprintf("/_mcp/cap/__sse_endpoint/g%d/m/65", gen), ""); check.sseDenied {
		t.Fatal("newly registered /m/65 should be authorized")
	}
	for i := 1; i < maxSSEEndpointPaths; i++ {
		if check := gw.snapshotReverseRoute(fmt.Sprintf("/_mcp/cap/__sse_endpoint/g%d/m/%d", gen, i), ""); check.sseDenied {
			t.Fatalf("active path /m/%d was evicted when only /m/0 closed!", i)
		}
	}
}
