package egress

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestUpdatePolicyInFlightKeepAliveNeverBypassesTightenedSSRF(t *testing.T) {
	var hits atomic.Int32
	inFlight := make(chan struct{}, 1)
	release := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := hits.Add(1)
		if n == 1 {
			inFlight <- struct{}{}
			<-release
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	}))
	defer upstream.Close()
	upURL, _ := url.Parse(upstream.URL)
	localhostBase := "http://localhost:" + upURL.Port()

	sock := shortUDSPath(t, "egress.sock")
	gw := NewGateway(sock)
	if err := gw.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = gw.Close(ctx)
	}()

	mkPolicy := func(rules []proto.EgressRule) *Policy {
		return BuildPolicy(proto.ProfileContent{
			EgressRules: rules,
			ModelConfig: &proto.ModelConfig{
				Providers: map[string]proto.ModelProviderSpec{
					"local": {API: "openai-responses", BaseURL: localhostBase + "/v1", APIKeyRef: "AGENT_STUDIO_KEY"},
				},
			},
		}, map[string]string{"AGENT_STUDIO_KEY": "sk-test"})
	}
	gw.UpdatePolicy(mkPolicy([]proto.EgressRule{{Match: "localhost", Action: "direct"}, {Match: "*", Action: "deny"}}))

	client := udsHTTPClient(sock)
	req1Done := make(chan error, 1)
	go func() {
		resp, err := client.Get("http://" + GatewayHost + "/_llm/local/responses")
		if err != nil {
			req1Done <- err
			return
		}
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			req1Done <- errors.New("req1 non-200")
			return
		}
		req1Done <- nil
	}()

	// Tighten policy WHILE req1 is in-flight so req1 returns its keep-alive socket to the retired transport AFTER UpdatePolicy.
	<-inFlight
	gw.UpdatePolicy(mkPolicy([]proto.EgressRule{{Match: "*", Action: "direct"}}))
	close(release)
	if err := <-req1Done; err != nil {
		t.Fatalf("req1 failed: %v", err)
	}
	// Give retired transport's readLoop time to park req1's connection in its own idle pool.
	time.Sleep(25 * time.Millisecond)

	// Subsequent requests under tightened policy MUST NOT reuse req1's pooled connection.
	for i := 0; i < 5; i++ {
		resp, err := client.Get("http://" + GatewayHost + "/_llm/local/responses")
		if err != nil {
			t.Fatalf("req2[%d] err: %v", i, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Agent-Studio-Egress") != "ssrf-blocked" {
			t.Fatalf("req2[%d] bypassed tightened SSRF policy via pooled conn: status=%d hdr=%q", i, resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
		}
	}
	if hits.Load() != 1 {
		t.Fatalf("tightened policy reached blocked upstream (%d != 1)", hits.Load())
	}
}

func TestUpdatePolicyAndCloseRevokeActiveConnectTunnelsAndMCPSSE(t *testing.T) {
	echoLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echoLn.Close()
	go func() {
		for {
			c, aErr := echoLn.Accept()
			if aErr != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()

	sseRel := make(chan struct{})
	defer close(sseRel)
	sseSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("event: endpoint\ndata: /messages\n\n"))
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		select {
		case <-sseRel:
		case <-r.Context().Done():
		}
	}))
	defer sseSrv.Close()

	sock := shortUDSPath(t, "egress.sock")
	gw := NewGateway(sock)
	if err := gw.Start(); err != nil {
		t.Fatal(err)
	}

	allowContent := proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1", Action: "direct"}, {Match: "*", Action: "deny"}},
		MCPServers:  map[string]proto.MCPServerSpec{"s": {Transport: "sse", URL: sseSrv.URL + "/sse"}},
	}
	gw.UpdatePolicy(BuildPolicy(allowContent, nil))

	dialConnect := func(target string) (net.Conn, *bufio.Reader) {
		c, dErr := net.Dial("unix", sock)
		if dErr != nil {
			t.Fatal(dErr)
		}
		_, _ = io.WriteString(c, "CONNECT "+target+" HTTP/1.1\r\nHost: "+target+"\r\n\r\n")
		br := bufio.NewReader(c)
		resp, rErr := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
		if rErr != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("CONNECT %s failed: err=%v resp=%v", target, rErr, resp)
		}
		return c, br
	}

	conn, br := dialConnect(echoLn.Addr().String())
	defer conn.Close()
	_, _ = io.WriteString(conn, "ping1\n")
	if got, rErr := br.ReadString('\n'); rErr != nil || got != "ping1\n" {
		t.Fatalf("initial tunnel echo failed: got=%q err=%v", got, rErr)
	}

	// Open MCP SSE stream too.
	baseURL, tok := gw.HostLoopback()
	sseReq, _ := http.NewRequest(http.MethodGet, baseURL+"/_mcp/s", nil)
	sseReq.Header.Set("Authorization", "Bearer "+tok)
	sseClient := &http.Client{Transport: &http.Transport{Proxy: nil}}
	sseResp, err := sseClient.Do(sseReq)
	if err != nil {
		t.Fatal(err)
	}
	defer sseResp.Body.Close()
	sseBR := bufio.NewReader(sseResp.Body)
	_, _ = sseBR.ReadString('\n')
	_, _ = sseBR.ReadString('\n')
	_, _ = sseBR.ReadString('\n')

	// Identical re-sync preserves active CONNECT tunnel.
	gw.UpdatePolicy(BuildPolicy(allowContent, nil))
	_, _ = io.WriteString(conn, "ping2\n")
	if got, rErr := br.ReadString('\n'); rErr != nil || got != "ping2\n" {
		t.Fatalf("identical policy re-sync broke allowed tunnel: got=%q err=%v", got, rErr)
	}

	// Tightening policy MUST immediately revoke both active CONNECT tunnel AND active MCP SSE stream (even though MCP URL is unchanged).
	denyContent := proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "*", Action: "deny"}},
		MCPServers:  map[string]proto.MCPServerSpec{"s": {Transport: "sse", URL: sseSrv.URL + "/sse"}},
	}
	gw.UpdatePolicy(BuildPolicy(denyContent, nil))

	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, 16)
	if n, rErr := br.Read(buf); rErr == nil || n > 0 {
		t.Fatalf("expected revoked CONNECT tunnel to close immediately, got n=%d err=%v", n, rErr)
	}

	ev, _ := sseBR.ReadString('\n')
	data, _ := sseBR.ReadString('\n')
	if strings.TrimSpace(ev) != "event: error" || !strings.Contains(data, "stale-sse-route-generation") {
		t.Fatalf("expected revoked SSE stream to emit stale error immediately, got ev=%q data=%q", ev, data)
	}

	// Gateway.Close must also close active CONNECT tunnels cleanly.
	gw.UpdatePolicy(BuildPolicy(allowContent, nil))
	conn2, br2 := dialConnect(echoLn.Addr().String())
	defer conn2.Close()
	shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := gw.Close(shutCtx); err != nil {
		t.Fatalf("gw.Close: %v", err)
	}
	_ = conn2.SetReadDeadline(time.Now().Add(2 * time.Second))
	if n, rErr := br2.Read(buf); rErr == nil || n > 0 {
		t.Fatalf("expected Gateway.Close to tear down active CONNECT tunnel, got n=%d err=%v", n, rErr)
	}
}

func TestIPv6ZoneIDAndPublicIPExplicitDenyCannotBypassPolicy(t *testing.T) {
	pol := BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{
			{Match: "1.2.3.0/24", Action: "deny"},
			{Match: "2606:4700:4700::1111", Action: "deny"},
			{Match: "169.254.0.0/16", Action: "deny"},
			{Match: "127.0.0.1", Action: "direct"},
			{Match: "*", Action: "direct"},
		},
	}, nil)

	for _, target := range []string{
		"[::ffff:1.2.3.4%eth0]:80",
		"[2606:4700:4700::1111%eth0]:443",
		"[::ffff:169.254.169.254%x]:80",
	} {
		r := pol.Match(target)
		if r == nil || r.Raw.Action != "deny" {
			t.Fatalf("Match(%q) = %+v, want deny", target, r)
		}
	}

	dialer := &net.Dialer{Timeout: time.Second}
	for _, zoned := range []string{"[::1%lo]:80", "[::ffff:127.0.0.1%lo]:80", "[::ffff:1.2.3.4%x]:80"} {
		if c, err := safeDialContextPolicy(context.Background(), dialer, pol, "tcp", zoned); err == nil {
			_ = c.Close()
			t.Fatalf("expected zone ID target %s to fail closed", zoned)
		} else if !errors.Is(err, ErrSSRFBlocked) {
			t.Fatalf("expected ErrSSRFBlocked for zoned %s, got %v", zoned, err)
		}
	}
	if c, err := safeDialContextPolicy(context.Background(), dialer, pol, "tcp", "1.2.3.4:80"); err == nil {
		_ = c.Close()
		t.Fatalf("expected explicit denied public IP to fail")
	} else if !errors.Is(err, ErrPolicyDenied) {
		t.Fatalf("expected ErrPolicyDenied for 1.2.3.4:80, got %v", err)
	}
}

func TestUpstreamProxySSRFBufferedConnectAndGit443Normalization(t *testing.T) {
	var proxyHits atomic.Int32
	upProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyHits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("proxied"))
	}))
	defer upProxy.Close()

	sock := shortUDSPath(t, "egress.sock")
	gw := NewGateway(sock)
	if err := gw.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = gw.Close(ctx)
	}()

	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{
			{Match: "*", Action: "upstream_proxy", Upstream: upProxy.URL},
		},
		Git: &proto.GitConfig{
			Hosts:       []string{"github.com:443", "gitlab.corp:8443"},
			Credentials: map[string]string{"token": "AGENT_STUDIO_GIT"},
		},
	}, map[string]string{"AGENT_STUDIO_GIT": "tok"}))

	// 1. upstream_proxy catch-all MUST block private/metadata IPs & localhost before touching upstream proxy.
	for _, target := range []string{"169.254.169.254:80", "127.0.0.1:8080", "[::1]:8080", "localhost:8080", "sub.localhost.:443"} {
		c, err := net.Dial("unix", sock)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.WriteString(c, "CONNECT "+target+" HTTP/1.1\r\nHost: "+target+"\r\n\r\n")
		resp, err := http.ReadResponse(bufio.NewReader(c), &http.Request{Method: http.MethodConnect})
		_ = c.Close()
		if err != nil {
			t.Fatalf("CONNECT %s err: %v", target, err)
		}
		if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Agent-Studio-Egress") != "ssrf-blocked" {
			t.Fatalf("CONNECT %s via * upstream_proxy expected 403 ssrf-blocked, got %d (%s)", target, resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
		}
	}
	proxyClient := &http.Client{
		Transport: &http.Transport{
			Proxy: func(*http.Request) (*url.URL, error) { return url.Parse("http://proxy.local:80") },
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sock)
			},
		},
	}
	for _, rawURL := range []string{"http://169.254.169.254/latest/meta-data/", "http://localhost.:8080/secret"} {
		resp, err := proxyClient.Get(rawURL)
		if err != nil {
			t.Fatalf("HTTP proxy %s err: %v", rawURL, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Agent-Studio-Egress") != "ssrf-blocked" {
			t.Fatalf("HTTP proxy %s via * upstream_proxy expected 403 ssrf-blocked, got %d (%s)", rawURL, resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
		}
	}
	if proxyHits.Load() != 0 {
		t.Fatalf("SSRF targets reached upstream proxy (%d hits)", proxyHits.Load())
	}

	// 2. GitRoutes normalizes :443 identically to syncer.
	pol := gw.currentPolicy()
	if _, ok := pol.GitRoutes["github.com"]; !ok {
		t.Fatalf("expected github.com normalized in GitRoutes, got %+v", pol.GitRoutes)
	}
	if _, ok := pol.GitRoutes["gitlab.corp:8443"]; !ok {
		t.Fatalf("expected non-443 gitlab.corp:8443 preserved in GitRoutes, got %+v", pol.GitRoutes)
	}
	if _, name, _, _, ok := lookupReverseRoute(pol, "/_git/github.com:443/o/r.git/info/refs"); !ok || name != "github.com" {
		t.Fatalf("expected lookupReverseRoute to match /_git/github.com:443, ok=%v name=%q", ok, name)
	}

	// 3. Upstream CONNECT returning response headers + early server banner in one TCP segment must not lose buffered bytes.
	bannerLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer bannerLn.Close()
	go func() {
		c, aErr := bannerLn.Accept()
		if aErr != nil {
			return
		}
		defer c.Close()
		br := bufio.NewReader(c)
		for {
			line, rErr := br.ReadString('\n')
			if rErr != nil || line == "\r\n" {
				break
			}
		}
		_, _ = io.WriteString(c, "HTTP/1.1 200 Connection Established\r\n\r\nEARLY-BANNER-PAYLOAD\n")
	}()
	origLookup := upstreamLookupIPAddr
	upstreamLookupIPAddr = func(_ context.Context, host string) ([]net.IPAddr, error) {
		if host == "example.com" {
			return []net.IPAddr{{IP: net.ParseIP("93.184.216.34")}}, nil
		}
		return origLookup(context.Background(), host)
	}
	t.Cleanup(func() { upstreamLookupIPAddr = origLookup })
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{
			{Match: "example.com", Action: "upstream_proxy", Upstream: "http://" + bannerLn.Addr().String()},
		},
	}, nil))
	c, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_, _ = io.WriteString(c, "CONNECT example.com:22 HTTP/1.1\r\nHost: example.com:22\r\n\r\n")
	br := bufio.NewReader(c)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("CONNECT via banner proxy failed: err=%v resp=%v", err, resp)
	}
	_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
	got, err := br.ReadString('\n')
	if err != nil || got != "EARLY-BANNER-PAYLOAD\n" {
		t.Fatalf("expected preserved early banner payload, got %q err=%v", got, err)
	}
}
