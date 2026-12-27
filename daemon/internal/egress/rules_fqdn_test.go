package egress

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestPolicyMatchNormalizesTrailingDotFQDNs(t *testing.T) {
	pol := BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{
			{Match: "blocked.example", Action: "deny"},
			{Match: "*.corp.example", Action: "upstream_proxy", Upstream: "http://proxy.corp:3128"},
			{Match: "dotted-rule.example.", Action: "deny"},
			{Match: "*.dotted-wild.example.", Action: "upstream_proxy", Upstream: "http://proxy.corp:3128"},
			{Match: "api.anthropic.com", Action: "llm_gateway"},
			{Match: "*", Action: "direct"},
		},
	}, nil)

	cases := []struct {
		target string
		action string
	}{
		{"blocked.example:443", "deny"},
		{"blocked.example.:443", "deny"},
		{"BLOCKED.EXAMPLE.:443", "deny"},
		{"blocked.example..:443", "deny"},
		{"blocked.example.", "deny"},
		{"git.corp.example:443", "upstream_proxy"},
		{"git.corp.example.:443", "upstream_proxy"},
		{"sub.git.corp.example.:8080", "upstream_proxy"},
		{"evilcorp.example.:443", "direct"},
		{"corp.example.:443", "direct"},
		{"dotted-rule.example:443", "deny"},
		{"dotted-rule.example.:443", "deny"},
		{"svc.dotted-wild.example:443", "upstream_proxy"},
		{"svc.dotted-wild.example.:443", "upstream_proxy"},
		{"api.anthropic.com.:443", "llm_gateway"},
		{"allowed.example.:443", "direct"},
	}
	for _, tc := range cases {
		rule := pol.Match(tc.target)
		if rule == nil || rule.Raw.Action != tc.action {
			t.Fatalf("Match(%q): want action %q, got %+v", tc.target, tc.action, rule)
		}
	}

	if got := pol.Match(""); got != nil {
		t.Fatalf("empty target must fail closed, got %+v", got)
	}
	if isLocalGatewayHost(".") || isLocalGatewayHost("..") {
		t.Fatalf("dot-only host must never be treated as local gateway host")
	}

	// Degenerate wildcard "*." must never collapse into catch-all "*".
	degenerate := BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{
			{Match: "*.", Action: "direct"},
			{Match: ".", Action: "direct"},
		},
	}, nil)
	if got := degenerate.Match("example.com:443"); got != nil {
		t.Fatalf("degenerate rule must not match example.com, got %+v", got)
	}
	if got := degenerate.Match("a.b.:443"); got != nil {
		t.Fatalf("degenerate rule must not match a.b., got %+v", got)
	}
}

func TestGatewayBlocksAndRoutesTrailingDotFQDNTargets(t *testing.T) {
	var proxyHits int
	var seenHost string
	upProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyHits++
		seenHost = r.Host
		_, _ = io.WriteString(w, "via-upstream-proxy")
	}))
	defer upProxy.Close()

	sock := shortUDSPath(t, "egress-fqdn.sock")
	gw := NewGateway(sock)
	if err := gw.Start(); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{
			{Match: "blocked.example", Action: "deny"},
			{Match: "*.corp.example", Action: "upstream_proxy", Upstream: upProxy.URL},
			{Match: "api.anthropic.com", Action: "llm_gateway"},
			{Match: "*", Action: "direct"},
		},
	}, nil))

	proxyClient := &http.Client{
		Transport: &http.Transport{
			Proxy: func(*http.Request) (*url.URL, error) { return url.Parse("http://unix-proxy") },
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sock)
			},
		},
	}

	// 1. Plain HTTP proxy with trailing dot MUST hit deny rule (never fall through to * direct).
	resp, err := proxyClient.Get("http://blocked.example./secret")
	if err != nil {
		t.Fatalf("HTTP proxy blocked.example. err: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Agent-Studio-Egress") != "denied" {
		t.Fatalf("expected 403 denied for http://blocked.example./secret, got %d (%s)", resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
	}

	// 2. CONNECT tunnel with trailing dot MUST hit deny rule.
	conn, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatalf("dial gateway UDS failed: %v", err)
	}
	_, _ = io.WriteString(conn, "CONNECT blocked.example.:443 HTTP/1.1\r\nHost: blocked.example.:443\r\n\r\n")
	cResp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: http.MethodConnect})
	_ = conn.Close()
	if err != nil {
		t.Fatalf("CONNECT response failed: %v", err)
	}
	_ = cResp.Body.Close()
	if cResp.StatusCode != http.StatusForbidden || cResp.Header.Get("X-Agent-Studio-Egress") != "denied" {
		t.Fatalf("expected 403 denied for CONNECT blocked.example.:443, got %d (%s)", cResp.StatusCode, cResp.Header.Get("X-Agent-Studio-Egress"))
	}

	// 3. Wildcard upstream_proxy target with trailing dot MUST route via upstream proxy.
	origLookup := upstreamLookupIPAddr
	upstreamLookupIPAddr = func(_ context.Context, host string) ([]net.IPAddr, error) {
		if host == "git.corp.example" {
			return []net.IPAddr{{IP: net.ParseIP("93.184.216.34")}}, nil
		}
		return origLookup(context.Background(), host)
	}
	t.Cleanup(func() { upstreamLookupIPAddr = origLookup })
	resp, err = proxyClient.Get("http://git.corp.example./repo")
	if err != nil {
		t.Fatalf("HTTP proxy git.corp.example. err: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "via-upstream-proxy" || proxyHits != 1 {
		t.Fatalf("expected 200 via-upstream-proxy (hits=1), got %d %q hits=%d host=%q", resp.StatusCode, string(body), proxyHits, seenHost)
	}

	// 4. llm_gateway target with trailing dot MUST still be blocked from direct proxy bypass.
	resp, err = proxyClient.Get("http://api.anthropic.com./v1/messages")
	if err != nil {
		t.Fatalf("HTTP proxy api.anthropic.com. err: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Agent-Studio-Egress") != "use-llm-gateway" {
		t.Fatalf("expected 403 use-llm-gateway for api.anthropic.com., got %d (%s)", resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
	}

	// 5. allowPrivateIP treats "localhost." identically to "localhost": blocked under * -> direct,
	// allowed only for loopback under explicit localhost -> direct.
	allowStar := BuildPolicy(proto.ProfileContent{EgressRules: []proto.EgressRule{{Match: "*", Action: "direct"}}}, nil)
	if allowStar.allowPrivateIP("localhost.:80")(net.ParseIP("127.0.0.1")) {
		t.Fatalf("wildcard direct rule must never allow loopback for localhost.")
	}
	allowLocal := BuildPolicy(proto.ProfileContent{EgressRules: []proto.EgressRule{{Match: "localhost", Action: "direct"}}}, nil)
	if !allowLocal.allowPrivateIP("localhost.:80")(net.ParseIP("127.0.0.1")) {
		t.Fatalf("explicit localhost direct rule must match localhost. for loopback IP")
	}
	if allowLocal.allowPrivateIP("localhost.:80")(net.ParseIP("10.0.0.1")) {
		t.Fatalf("explicit localhost direct rule must not allow non-loopback RFC1918 IP")
	}
	// Explicit deny on localhost also blocks trailing-dot localhost. before any dial/DNS lookup.
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{
			{Match: "localhost", Action: "deny"},
			{Match: "*", Action: "direct"},
		},
	}, nil))
	resp, err = proxyClient.Get("http://localhost.:80/ssrf")
	if err != nil {
		t.Fatalf("HTTP proxy localhost. err: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Agent-Studio-Egress") != "denied" {
		t.Fatalf("expected 403 denied for localhost., got %d (%s)", resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
	}
}
