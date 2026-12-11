package egress

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

// startHardenedGW starts a gateway on a short socket path (unix socket paths are capped near 108 bytes).
func startHardenedGW(t *testing.T) (*Gateway, string) {
	t.Helper()
	sock := filepath.Join(t.TempDir(), "e.sock")
	gw := NewGateway(sock)
	if err := gw.Start(); err != nil {
		t.Fatalf("start gateway: %v", err)
	}
	t.Cleanup(func() { _ = gw.Close(context.Background()) })
	return gw, sock
}

// rawUDSRequest writes one raw HTTP/1.1 request line + headers over the gateway socket, as a
// sandbox process using the gateway as its HTTP proxy would.
func rawUDSRequest(t *testing.T, sock, requestLine, host string) *http.Response {
	t.Helper()
	conn, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatalf("dial gateway: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	if _, err := io.WriteString(conn, requestLine+" HTTP/1.1\r\nHost: "+host+"\r\nConnection: close\r\n\r\n"); err != nil {
		t.Fatalf("write request: %v", err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	return resp
}

func TestHTTPSAbsoluteProxyNeverSendsProxyAuthToTarget(t *testing.T) {
	var targetSawProxyAuth atomic.Value
	targetSawProxyAuth.Store("")
	target := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetSawProxyAuth.Store(r.Header.Get("Proxy-Authorization"))
		_, _ = io.WriteString(w, "target-ok")
	}))
	defer target.Close()
	pool := x509.NewCertPool()
	pool.AddCert(target.Certificate())
	upstreamTargetTLS = &tls.Config{RootCAs: pool}
	defer func() { upstreamTargetTLS = nil }()

	var connectAuth atomic.Value
	connectAuth.Store("")
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect {
			http.Error(w, "connect only", http.StatusMethodNotAllowed)
			return
		}
		connectAuth.Store(r.Header.Get("Proxy-Authorization"))
		up, err := net.Dial("tcp", r.Host)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		client, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			_ = up.Close()
			return
		}
		_, _ = io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n")
		var wg sync.WaitGroup
		wg.Add(2)
		go func() { defer wg.Done(); _, _ = io.Copy(up, client); _ = up.Close() }()
		go func() { defer wg.Done(); _, _ = io.Copy(client, up); _ = client.Close() }()
		wg.Wait()
	}))
	defer proxy.Close()

	gw, sock := startHardenedGW(t)
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{EgressRules: []proto.EgressRule{
		{Match: "127.0.0.1", Action: "upstream_proxy", Upstream: proxy.URL, CredentialRef: "AGENT_STUDIO_PX"},
	}}, map[string]string{"AGENT_STUDIO_PX": "corp:s3cret"}))

	resp := rawUDSRequest(t, sock, "GET "+target.URL+"/x", strings.TrimPrefix(target.URL, "https://"))
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || string(body) != "target-ok" {
		t.Fatalf("expected the https request to reach the target through the proxy, got %d %q", resp.StatusCode, body)
	}
	if got := connectAuth.Load().(string); !strings.HasPrefix(got, "Basic ") {
		t.Fatalf("upstream proxy CONNECT should carry the proxy credential, got %q", got)
	}
	if got := targetSawProxyAuth.Load().(string); got != "" {
		t.Fatalf("upstream proxy credential leaked to the https target: %q", got)
	}
}

func TestReverseRouteSSRFGuard(t *testing.T) {
	var hits atomic.Int64
	local := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = io.WriteString(w, "local-ok")
	}))
	defer local.Close()
	providers := map[string]proto.ModelProviderSpec{
		"loop": {API: "openai-completions", BaseURL: local.URL, APIKeyRef: "AGENT_STUDIO_K"},
		"imds": {API: "openai-completions", BaseURL: "http://169.254.169.254/latest", APIKeyRef: "AGENT_STUDIO_K"},
	}
	secrets := map[string]string{"AGENT_STUDIO_K": "sk-real"}
	gw, sock := startHardenedGW(t)
	client := udsHTTPClient(sock)

	for _, rules := range [][]proto.EgressRule{
		nil,
		{{Match: "*", Action: "direct"}},
		{{Match: "0.0.0.0/0", Action: "direct"}, {Match: "::/0", Action: "direct"}},
	} {
		gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{EgressRules: rules, ModelConfig: &proto.ModelConfig{Providers: providers}}, secrets))
		for _, route := range []string{"loop", "imds"} {
			resp, err := client.Get("http://" + GatewayHost + "/_llm/" + route + "/v1/models")
			if err != nil {
				t.Fatalf("rules=%v route=%s: %v", rules, route, err)
			}
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Agent-Studio-Egress") != "ssrf-blocked" {
				t.Fatalf("rules=%v route=%s: expected 403 ssrf-blocked, got %d %q", rules, route, resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
			}
		}
	}
	if hits.Load() != 0 {
		t.Fatalf("loopback upstream was reached %d times despite the SSRF guard", hits.Load())
	}

	// An explicit narrow private rule still allows an internal endpoint.
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.0/8", Action: "direct"}, {Match: "*", Action: "deny"}},
		ModelConfig: &proto.ModelConfig{Providers: providers},
	}, secrets))
	resp, err := client.Get("http://" + GatewayHost + "/_llm/loop/v1/models")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || hits.Load() != 1 {
		t.Fatalf("explicit 127.0.0.0/8 direct rule should allow the route, got %d hits=%d", resp.StatusCode, hits.Load())
	}
}

func TestAbsoluteFormRequestToOtherHostNeverUsesReverseRoutes(t *testing.T) {
	gw, sock := startHardenedGW(t)
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "*", Action: "deny"}},
		Git:         &proto.GitConfig{Hosts: []string{"github.com"}, Credentials: map[string]string{"token": "AGENT_STUDIO_GIT"}},
	}, map[string]string{"AGENT_STUDIO_GIT": "ghp_real"}))
	resp := rawUDSRequest(t, sock, "GET http://external.example.com/_git/github.com/o/r.git/info/refs?service=git-upload-pack", "external.example.com")
	if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Agent-Studio-Egress") != "denied" {
		t.Fatalf("absolute-form request to another host must go through proxy rules (denied), got %d %q", resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
	}
}

func TestReverseRouteRejectsDotDotAndNonGitPaths(t *testing.T) {
	var hits atomic.Int64
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = io.WriteString(w, r.URL.EscapedPath())
	}))
	defer upstream.Close()
	gw, sock := startHardenedGW(t)
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1", Action: "direct"}},
		MCPServers: map[string]proto.MCPServerSpec{
			"docs": {Transport: "http", URL: upstream.URL + "/v1/tenants/team-a", Credentials: map[string]string{"Authorization": "AGENT_STUDIO_MCP"}},
		},
		Git: &proto.GitConfig{Hosts: []string{"gitlab.example.com"}, Credentials: map[string]string{"token": "AGENT_STUDIO_GIT"}},
	}, map[string]string{"AGENT_STUDIO_MCP": "Bearer real", "AGENT_STUDIO_GIT": "glpat-real"}))

	for _, path := range []string{
		"/_mcp/docs/%2e%2e/%2e%2e/admin",
		"/_mcp/docs/../../admin",
		"/_mcp/docs/x/..%2f..%2fadmin",
		"/_mcp/docs/x/..%5c..%5cadmin",
	} {
		resp := rawUDSRequest(t, sock, "GET "+path, GatewayHost)
		if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Agent-Studio-Egress") != "unsafe-path" {
			t.Fatalf("%s: expected 403 unsafe-path, got %d %q", path, resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
		}
	}
	if hits.Load() != 0 {
		t.Fatalf("traversal reached the upstream %d times", hits.Load())
	}

	for _, req := range []string{
		"GET /_git/gitlab.example.com/api/v4/user",
		"POST /_git/gitlab.example.com/api/graphql",
		"GET /_git/gitlab.example.com/o/r.git/info/refs",
		"DELETE /_git/gitlab.example.com/o/r.git/git-receive-pack",
	} {
		resp := rawUDSRequest(t, sock, req, GatewayHost)
		if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Agent-Studio-Egress") != "git-path-denied" {
			t.Fatalf("%s: expected 403 git-path-denied, got %d %q", req, resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
		}
	}
}

func TestGitSmartHTTPAllowList(t *testing.T) {
	q := func(s string) url.Values { v, _ := url.ParseQuery(s); return v }
	allowed := []struct{ method, rest, query string }{
		{"GET", "/o/r.git/info/refs", "service=git-upload-pack"},
		{"GET", "/o/r/info/refs", "service=git-receive-pack"},
		{"POST", "/o/r.git/git-upload-pack", ""},
		{"POST", "/group/sub/r.git/git-receive-pack", ""},
		{"POST", "/o/r.git/info/lfs/objects/batch", ""},
	}
	for _, c := range allowed {
		if !isGitSmartHTTPRequest(c.method, c.rest, q(c.query)) {
			t.Errorf("expected %s %s?%s to be allowed", c.method, c.rest, c.query)
		}
	}
	denied := []struct{ method, rest, query string }{
		{"GET", "/api/v4/user", ""},
		{"GET", "/o/r.git/info/refs", "service=other"},
		{"GET", "/o/r.git/git-upload-pack", ""},
		{"POST", "/api/v4/projects/info/lfs/x", ""},
		{"GET", "", ""},
	}
	for _, c := range denied {
		if isGitSmartHTTPRequest(c.method, c.rest, q(c.query)) {
			t.Errorf("expected %s %s?%s to be denied", c.method, c.rest, c.query)
		}
	}
}

func TestRuleMatchingHardening(t *testing.T) {
	pol := BuildPolicy(proto.ProfileContent{EgressRules: []proto.EgressRule{
		{Match: "10.0.0.1", Action: "deny"},
		{Match: "10.0.0.0/8", Action: "direct"},
		{Match: "0.0.0.0/0", Action: "direct"},
	}}, nil)
	for _, target := range []string{"10.0.0.1:443", "[::ffff:10.0.0.1]:443", "::ffff:10.0.0.1"} {
		if r := pol.Match(target); r == nil || r.Raw.Action != "deny" {
			t.Fatalf("%s should hit the single-IP deny rule, got %+v", target, r)
		}
	}
	if r := pol.Match("[::ffff:10.0.0.2]:443"); r == nil || r.MatchLower != "10.0.0.0/8" {
		t.Fatalf("mapped 10.0.0.2 should hit 10.0.0.0/8, got %+v", r)
	}

	for match, want := range map[string]bool{
		"10.0.0.0/8": true, "169.254.169.254/32": true, "fd00::/8": true, "::ffff:192.168.0.0/112": true,
		"0.0.0.0/0": false, "::/0": false, "8.8.8.0/24": false, "0.0.0.0/1": false, "10.0.0.1": true,
	} {
		p := BuildPolicy(proto.ProfileContent{EgressRules: []proto.EgressRule{{Match: match, Action: "direct"}}}, nil)
		if got := p.Rules[0].AllowPrivate; got != want {
			t.Errorf("%s: AllowPrivate=%v, want %v", match, got, want)
		}
	}

	for raw, ok := range map[string]bool{
		"http://proxy.corp:3128": true, "https://proxy.corp": true, "HTTP://proxy.corp:3128": true,
		"proxy.corp:3128": false, "socks5://proxy.corp:1080": false, "http://u:p@proxy.corp:3128": false, "": false,
	} {
		if got := parseUpstreamProxyURL(raw) != nil; got != ok {
			t.Errorf("parseUpstreamProxyURL(%q) valid=%v, want %v", raw, got, ok)
		}
	}
}

func TestInvalidUpstreamProxyFailsClosed(t *testing.T) {
	var hits atomic.Int64
	direct := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = io.WriteString(w, "direct")
	}))
	defer direct.Close()
	gw, sock := startHardenedGW(t)
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1", Action: "upstream_proxy", Upstream: "proxy.corp:3128"}},
		ModelConfig: &proto.ModelConfig{Providers: map[string]proto.ModelProviderSpec{
			"loop": {API: "openai-completions", BaseURL: direct.URL},
		}},
	}, nil))
	for _, req := range []string{"GET " + direct.URL + "/x", "GET /_llm/loop/v1/models"} {
		host := strings.TrimPrefix(direct.URL, "http://")
		if strings.HasPrefix(req, "GET /") {
			host = GatewayHost
		}
		resp := rawUDSRequest(t, sock, req, host)
		if resp.StatusCode != http.StatusBadGateway || resp.Header.Get("X-Agent-Studio-Egress") != "upstream-proxy-invalid" {
			t.Fatalf("%s: expected 502 upstream-proxy-invalid, got %d %q", req, resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
		}
	}
	if hits.Load() != 0 {
		t.Fatalf("invalid upstream_proxy rule fell back to a direct connection %d times", hits.Load())
	}
}
