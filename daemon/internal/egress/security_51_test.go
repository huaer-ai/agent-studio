package egress

import (
	"bufio"
	"context"
	"crypto/tls"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func shortUDSPath(t *testing.T, name string) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "as-")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return filepath.Join(dir, name)
}

func TestSecurity51ReverseGatewaySSRFTraversalGitWhitelistAndHostHijack(t *testing.T) {
	var seenPath, seenAuth string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPath = r.URL.RequestURI()
		seenAuth = r.Header.Get("Authorization")
		_, _ = io.WriteString(w, "upstream-ok")
	}))
	defer upstream.Close()

	sock := shortUDSPath(t, "e.sock")
	gw := NewGateway(sock)
	if err := gw.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()
	client := udsHTTPClient(sock)

	// 1. Reverse gateway without explicit 127.0.0.1 rule MUST block loopback SSRF (403 ssrf-blocked).
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "*", Action: "direct"}},
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"local": {API: "openai-responses", BaseURL: upstream.URL + "/v1/tenants/team-a", APIKeyRef: "AGENT_STUDIO_KEY"},
			},
		},
		MCPServers: map[string]proto.MCPServerSpec{
			"docs": {Transport: "http", URL: upstream.URL + "/v1/tenants/team-a", Credentials: map[string]string{"AUTHORIZATION": "AGENT_STUDIO_MCP"}},
		},
	}, map[string]string{"AGENT_STUDIO_KEY": "sk-real", "AGENT_STUDIO_MCP": "Bearer mcp-real"}))

	resp, err := client.Get("http://" + GatewayHost + "/_llm/local/responses")
	if err != nil {
		t.Fatalf("reverse SSRF request failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Agent-Studio-Egress") != "ssrf-blocked" {
		t.Fatalf("expected 403 ssrf-blocked on reverse gateway to loopback, got %d (%s)", resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
	}

	// 2. Enable explicit 127.0.0.1 rule; encoded path traversal (%2e%2e) MUST still return 403 unsafe-path.
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1", Action: "direct"}, {Match: "*", Action: "deny"}},
		MCPServers: map[string]proto.MCPServerSpec{
			"docs": {Transport: "http", URL: upstream.URL + "/v1/tenants/team-a", Credentials: map[string]string{"AUTHORIZATION": "AGENT_STUDIO_MCP"}},
		},
		Git: &proto.GitConfig{Hosts: []string{"github.com"}, Credentials: map[string]string{"token": "AGENT_STUDIO_GIT"}},
	}, map[string]string{"AGENT_STUDIO_MCP": "Bearer mcp-real", "AGENT_STUDIO_GIT": "ghp-real"}))

	reqTrav, _ := http.NewRequest(http.MethodGet, "http://"+GatewayHost+"/_mcp/docs/%2e%2e/%2e%2e/admin", nil)
	resp, err = client.Do(reqTrav)
	if err != nil {
		t.Fatalf("traversal req: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Agent-Studio-Egress") != "unsafe-path" {
		t.Fatalf("expected 403 unsafe-path for %%2e%%2e traversal, got %d (%s)", resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
	}

	// 3. /_git/<host>/ MUST block platform REST APIs (/api/v4/user) while allowing Git Smart-HTTP paths.
	resp, err = client.Get("http://" + GatewayHost + "/_git/github.com/api/v4/user")
	if err != nil {
		t.Fatalf("git REST req: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Agent-Studio-Egress") != "git-path-denied" {
		t.Fatalf("expected 403 git-path-denied for /_git REST API, got %d (%s)", resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
	}
	if !isAllowedGitSmartHTTP("GET", "/org/repo.git/info/refs", "service=git-upload-pack") {
		t.Fatal("expected valid GET info/refs?service=git-upload-pack to be allowed")
	}
	if !isAllowedGitSmartHTTP("POST", "/org/repo.git/git-receive-pack", "") {
		t.Fatal("expected valid POST git-receive-pack to be allowed")
	}
	if isAllowedGitSmartHTTP("GET", "/org/repo.git/info/refs", "service=evil") {
		t.Fatal("invalid service query must be denied")
	}

	// 4. Absolute proxy request targeting external host with /_git/ path MUST NOT hijack internal /_git/ route.
	conn, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatalf("dial unix: %v", err)
	}
	defer conn.Close()
	_, _ = io.WriteString(conn, "GET http://external.example.com/_git/github.com/org/repo.git/info/refs?service=git-upload-pack HTTP/1.1\r\nHost: external.example.com\r\n\r\n")
	rawResp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: http.MethodGet})
	if err != nil {
		t.Fatalf("read proxy hijack resp: %v", err)
	}
	_ = rawResp.Body.Close()
	if rawResp.StatusCode != http.StatusForbidden || rawResp.Header.Get("X-Agent-Studio-Egress") != "denied" {
		t.Fatalf("expected external /_git/ proxy req to hit policy deny (not internal reverse route), got %d (%s)", rawResp.StatusCode, rawResp.Header.Get("X-Agent-Studio-Egress"))
	}
	_, _ = seenPath, seenAuth
}

func TestSecurity51IPv4MappedSingleIPDenyAndZeroCIDRAndInvalidUpstream(t *testing.T) {
	pol := BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{
			{Match: "10.0.0.1", Action: "deny"},
			{Match: "10.0.0.0/8", Action: "direct"},
			{Match: "0.0.0.0/0", Action: "direct"},
			{Match: "::/0", Action: "direct"},
			{Match: "bad.proxy.test", Action: "upstream_proxy", Upstream: "proxy.corp:3128"},
		},
	}, nil)

	// IPv4-mapped IPv6 MUST match single-IP deny rule 10.0.0.1 (not bypass into 10.0.0.0/8).
	if r := pol.Match("[::ffff:10.0.0.1]:443"); r == nil || r.Raw.Action != "deny" {
		t.Fatalf("expected [::ffff:10.0.0.1] to match deny 10.0.0.1, got %+v", r)
	}
	// 0.0.0.0/0 and ::/0 MUST NEVER set AllowPrivate = true.
	if r := pol.Match("8.8.8.8:443"); r == nil || r.AllowPrivate {
		t.Fatalf("expected 0.0.0.0/0 rule to have AllowPrivate=false, got %+v", r)
	}
	if r := pol.Match("[2001:4860:4860::8888]:443"); r == nil || r.AllowPrivate {
		t.Fatalf("expected ::/0 rule to have AllowPrivate=false, got %+v", r)
	}
	// Invalid upstream URL without http(s):// scheme must leave UpstreamURL == nil and fail-closed on HTTP proxy.
	sock := shortUDSPath(t, "iu.sock")
	gw := NewGateway(sock)
	if err := gw.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = gw.Close(context.Background()) }()
	gw.UpdatePolicy(pol)
	proxyClient := &http.Client{
		Transport: &http.Transport{
			Proxy: func(*http.Request) (*url.URL, error) { return url.Parse("http://unix-proxy") },
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sock)
			},
		},
	}
	resp, err := proxyClient.Get("http://bad.proxy.test/hello")
	if err != nil {
		t.Fatalf("bad upstream proxy req: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadGateway || resp.Header.Get("X-Agent-Studio-Egress") != "invalid-upstream" {
		t.Fatalf("expected 502 invalid-upstream fail-closed, got %d (%s)", resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
	}
}

func TestSecurity51HTTPSAbsoluteURINeverLeaksProxyAuthToTargetOrigin(t *testing.T) {
	// Target HTTPS origin server: MUST NEVER receive Proxy-Authorization!
	var targetSawProxyAuth string
	targetSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetSawProxyAuth = r.Header.Get("Proxy-Authorization")
		_, _ = io.WriteString(w, "https-target-ok")
	}))
	defer targetSrv.Close()

	// Upstream CONNECT proxy: captures Proxy-Authorization on CONNECT and tunnels TCP to targetSrv.
	var proxySawConnectAuth string
	upProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect {
			http.Error(w, "expected CONNECT", http.StatusBadRequest)
			return
		}
		proxySawConnectAuth = r.Header.Get("Proxy-Authorization")
		upConn, err := net.DialTimeout("tcp", r.Host, 5*time.Second)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		hj, ok := w.(http.Hijacker)
		if !ok {
			_ = upConn.Close()
			return
		}
		c, _, err := hj.Hijack()
		if err != nil {
			_ = upConn.Close()
			return
		}
		_, _ = c.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n"))
		tunnel(c, upConn)
	}))
	defer upProxy.Close()

	// Verify handleHTTPProxy does not attach Proxy-Authorization to outReq when outURL.Scheme == "https".
	sock := shortUDSPath(t, "pa.sock")
	gw := NewGateway(sock)
	if err := gw.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = gw.Close(context.Background()) }()
	targetURL, _ := url.Parse(targetSrv.URL)
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{
			{Match: targetURL.Hostname(), Action: "upstream_proxy", Upstream: upProxy.URL, CredentialRef: "AGENT_STUDIO_UP_PROXY"},
		},
	}, map[string]string{"AGENT_STUDIO_UP_PROXY": "corpuser:supersecret"}))

	// Override default transport TLS verify only via direct test check: test CONNECT + plain HTTPS URI!
	// Even with untrusted self-signed cert (RoundTrip fails after TLS handshake OR with custom verify),
	// let's confirm via a local TLS listener that verifies headers if trusted OR check directly on proxy transport.
	rule := gw.currentPolicy().Match(targetURL.Host)
	pt := newUpstreamProxyTransport(rule)
	pt.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	defer pt.CloseIdleConnections()
	outReq, _ := http.NewRequest(http.MethodGet, targetSrv.URL+"/secret-check", nil)
	resp, err := pt.RoundTrip(outReq)
	if err != nil {
		t.Fatalf("RoundTrip via CONNECT proxy failed: %v", err)
	}
	_ = resp.Body.Close()
	if !strings.HasPrefix(proxySawConnectAuth, "Basic ") {
		t.Fatalf("expected upstream proxy CONNECT to receive Basic Proxy-Authorization, got %q", proxySawConnectAuth)
	}
	if targetSawProxyAuth != "" {
		t.Fatalf("CRITICAL LEAK: HTTPS target origin received Proxy-Authorization=%q", targetSawProxyAuth)
	}
}

func TestSecurity51EncodedSlashTraversalGitLFSAndHostnamePrivateRules(t *testing.T) {
	var hits int
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		_, _ = io.WriteString(w, "ok:"+r.URL.RequestURI())
	}))
	defer upstream.Close()
	upURL, _ := url.Parse(upstream.URL)
	localhostBase := "http://localhost:" + upURL.Port()

	sock := shortUDSPath(t, "s51-gaps.sock")
	gw := NewGateway(sock)
	if err := gw.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	// 1. Encoded forward/back slash traversal (..%2f, %2e%2e%2f, ..%5c) MUST return 403 unsafe-path.
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.0/8", Action: "direct"}, {Match: "*", Action: "deny"}},
		MCPServers: map[string]proto.MCPServerSpec{
			"docs": {Transport: "http", URL: upstream.URL + "/v1/tenants/team-a", Credentials: map[string]string{"AUTHORIZATION": "AGENT_STUDIO_MCP"}},
		},
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"local": {API: "openai-responses", BaseURL: localhostBase + "/v1", APIKeyRef: "AGENT_STUDIO_KEY"},
			},
		},
	}, map[string]string{"AGENT_STUDIO_MCP": "Bearer mcp-real", "AGENT_STUDIO_KEY": "sk-real"}))

	rawReq := func(path string) *http.Response {
		conn, err := net.Dial("unix", sock)
		if err != nil {
			t.Fatalf("dial unix: %v", err)
		}
		defer conn.Close()
		_, _ = io.WriteString(conn, "GET "+path+" HTTP/1.1\r\nHost: "+GatewayHost+"\r\nConnection: close\r\n\r\n")
		resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			t.Fatalf("ReadResponse(%s): %v", path, err)
		}
		_ = resp.Body.Close()
		return resp
	}
	for _, p := range []string{
		"/_mcp/docs/x/..%2f..%2fadmin",
		"/_mcp/docs/%2e%2e%2fadmin",
		"/_mcp/docs/x/..%5c..%5cadmin",
		"/_llm/local/x/..%2f..%2fsecret",
	} {
		resp := rawReq(p)
		if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Agent-Studio-Egress") != "unsafe-path" {
			t.Fatalf("%s: expected 403 unsafe-path, got %d (%s)", p, resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
		}
	}
	if hits != 0 {
		t.Fatalf("traversal reached upstream %d times", hits)
	}

	// 2. Git LFS allow-list: repository-scoped .git/info/lfs/* allowed while forge REST APIs stay denied.
	for _, c := range []struct {
		method, rest, query string
		want                bool
	}{
		{"GET", "/o/r.git/info/refs", "service=git-upload-pack", true},
		{"HEAD", "/o/r.git/info/refs", "service=git-receive-pack", true},
		{"POST", "/o/r.git/git-upload-pack", "", true},
		{"POST", "/o/r.git/info/lfs/objects/batch", "", true},
		{"GET", "/o/r.git/info/lfs/locks", "path=a.bin", true},
		{"POST", "/group/sub/r.git/info/lfs/locks/verify", "", true},
		{"PUT", "/o/r.git/info/lfs/objects/sha256", "", true},
		{"POST", "/api/v4/projects/info/lfs/x", "", false},
		{"POST", "/.git/info/lfs/objects/batch", "", false},
		{"POST", "/o/.git/info/lfs/objects/batch", "", false},
		{"POST", "/o/r.git/info/lfs/", "", false},
		{"DELETE", "/o/r.git/info/lfs/locks/123", "", false},
		{"POST", "/o/r.git/info/lfs/..%2f..%2fapi/v4/user", "", false},
	} {
		if got := isAllowedGitSmartHTTP(c.method, c.rest, c.query); got != c.want {
			t.Fatalf("isAllowedGitSmartHTTP(%s %s?%s) = %v, want %v", c.method, c.rest, c.query, got, c.want)
		}
	}

	// 3. Hostname-based private endpoint (http://localhost:PORT):
	//    allowed by explicit narrow CIDR (127.0.0.0/8) or explicit "localhost" direct rule,
	//    blocked by catch-all (*, 0.0.0.0/0), empty policy, or explicit IP deny rule.
	client := udsHTTPClient(sock)
	resp, err := client.Get("http://" + GatewayHost + "/_llm/local/responses")
	if err != nil {
		t.Fatalf("localhost with 127.0.0.0/8 direct failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || hits != 1 {
		t.Fatalf("expected 200 for http://localhost with 127.0.0.0/8 direct rule, got %d (hits=%d)", resp.StatusCode, hits)
	}

	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "localhost", Action: "direct"}, {Match: "*", Action: "deny"}},
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"local": {API: "openai-responses", BaseURL: localhostBase + "/v1", APIKeyRef: "AGENT_STUDIO_KEY"},
			},
		},
	}, map[string]string{"AGENT_STUDIO_KEY": "sk-real"}))
	resp, err = client.Get("http://" + GatewayHost + "/_llm/local/responses")
	if err != nil {
		t.Fatalf("localhost with explicit localhost direct failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || hits != 2 {
		t.Fatalf("expected 200 for http://localhost with localhost direct rule, got %d (hits=%d)", resp.StatusCode, hits)
	}

	// Tightening policy (0.0.0.0/0, *, or explicit 127.0.0.1 deny) must immediately drop idle conns and return 403 ssrf-blocked.
	for _, rules := range [][]proto.EgressRule{
		nil,
		{{Match: "*", Action: "direct"}},
		{{Match: "0.0.0.0/0", Action: "direct"}, {Match: "::/0", Action: "direct"}},
		{{Match: "127.0.0.1", Action: "deny"}, {Match: "::1", Action: "deny"}, {Match: "localhost", Action: "direct"}},
	} {
		gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
			EgressRules: rules,
			ModelConfig: &proto.ModelConfig{
				Providers: map[string]proto.ModelProviderSpec{
					"local": {API: "openai-responses", BaseURL: localhostBase + "/v1", APIKeyRef: "AGENT_STUDIO_KEY"},
				},
			},
		}, map[string]string{"AGENT_STUDIO_KEY": "sk-real"}))
		resp, err = client.Get("http://" + GatewayHost + "/_llm/local/responses")
		if err != nil {
			t.Fatalf("rules=%v: %v", rules, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Agent-Studio-Egress") != "ssrf-blocked" {
			t.Fatalf("rules=%v: expected 403 ssrf-blocked for http://localhost, got %d (%s)", rules, resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
		}
	}
	if hits != 2 {
		t.Fatalf("blocked policies reached localhost upstream (%d != 2)", hits)
	}
}
