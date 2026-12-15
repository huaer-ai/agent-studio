package egress

import (
	"bufio"
	"context"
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
	"github.com/deepseek-ai/agent-studio-daemon/internal/testutil"
)

func udsHTTPClient(sock string) *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sock)
			},
		},
	}
}

func TestEgressGatewayDefaultDenyAndExternalSecretInjection(t *testing.T) {
	// Upstream mock LLM API verifying container never sends real secret and host gateway injects it.
	var seenAPIKey, seenAuth string
	upstreamLLM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenAPIKey = r.Header.Get("x-api-key")
		seenAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true,"path":"`+r.URL.Path+`"}`)
	}))
	defer upstreamLLM.Close()

	// Upstream mock direct target.
	directServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-api-key") != "" || r.Header.Get("Authorization") != "" {
			t.Errorf("secret leaked to unrelated direct host! key=%q auth=%q", r.Header.Get("x-api-key"), r.Header.Get("Authorization"))
		}
		_, _ = io.WriteString(w, "direct-ok")
	}))
	defer directServer.Close()

	sock := shortUDSPath(t, "egress.sock")
	gw := NewGateway(sock)
	if err := gw.Start(); err != nil {
		t.Fatalf("Start gateway failed: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	client := udsHTTPClient(sock)

	// 1. Default-deny before any profile policy is synced.
	resp, err := client.Get("http://" + GatewayHost + "/_llm/anthropic/v1/messages")
	if err != nil {
		t.Fatalf("GET before policy failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 default-deny, got %d", resp.StatusCode)
	}

	// 2. Apply policy with LLM route + direct allow + wildcard deny.
	content := proto.ProfileContent{
		EgressRules: []proto.EgressRule{
			{Match: "127.0.0.1", Action: "direct"},
			{Match: "*", Action: "deny"},
		},
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"anthropic": {
					API:       "anthropic-messages",
					BaseURL:   upstreamLLM.URL,
					APIKeyRef: "AGENT_STUDIO_ANTHROPIC_KEY",
				},
			},
		},
	}
	gw.UpdatePolicy(BuildPolicy(content, map[string]string{
		"AGENT_STUDIO_ANTHROPIC_KEY": "sk-ant-REAL-SECRET-NEVER-IN-CONTAINER",
	}))

	// 3. Reverse-proxy LLM call: container sends dummy placeholder, upstream receives real secret!
	req, _ := http.NewRequest(http.MethodPost, "http://"+GatewayHost+"/_llm/anthropic/v1/messages", strings.NewReader(`{}`))
	req.Header.Set("x-api-key", "placeholder-from-container")
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("LLM gateway call failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "/v1/messages") {
		t.Fatalf("unexpected LLM response: %d %s", resp.StatusCode, string(body))
	}
	if seenAPIKey != "sk-ant-REAL-SECRET-NEVER-IN-CONTAINER" {
		t.Fatalf("expected real secret injected externally, got %q", seenAPIKey)
	}
	if seenAuth != "" {
		t.Fatalf("unexpected Authorization header: %q", seenAuth)
	}

	// 4. Direct proxy call to allowed 127.0.0.1 succeeds without leaking secrets.
	proxyClient := &http.Client{
		Transport: &http.Transport{
			Proxy: func(*http.Request) (*url.URL, error) { return url.Parse("http://unix-proxy") },
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sock)
			},
		},
	}
	resp, err = proxyClient.Get(directServer.URL)
	if err != nil {
		t.Fatalf("direct proxy call failed: %v", err)
	}
	b, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(b) != "direct-ok" {
		t.Fatalf("unexpected direct response: %d %s", resp.StatusCode, string(b))
	}

	// 5. Blocked external domain returns 403 immediately.
	resp, err = proxyClient.Get("http://blocked.evil.invalid/steal")
	if err != nil {
		t.Fatalf("blocked proxy call transport err: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for denied domain, got %d", resp.StatusCode)
	}

	// 6. Hot-reload secret rotation takes effect immediately (Q1=C).
	gw.UpdatePolicy(BuildPolicy(content, map[string]string{
		"AGENT_STUDIO_ANTHROPIC_KEY": "sk-ant-ROTATED-SECRET-V2",
	}))
	req2, _ := http.NewRequest(http.MethodPost, "http://"+GatewayHost+"/_llm/anthropic/v1/messages", strings.NewReader(`{}`))
	resp, err = client.Do(req2)
	if err != nil {
		t.Fatalf("rotated LLM call failed: %v", err)
	}
	_ = resp.Body.Close()
	if seenAPIKey != "sk-ant-ROTATED-SECRET-V2" {
		t.Fatalf("expected rotated secret, got %q", seenAPIKey)
	}

	st := gw.Status()
	if !st.Listening || st.DeniedCount < 2 || st.ProxiedCount < 3 {
		t.Fatalf("unexpected gateway status: %+v", st)
	}
}

func TestUDSBridgeAndRuleMatching(t *testing.T) {
	pol := BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{
			{Match: "*.corp.internal", Action: "direct"},
			{Match: "10.0.0.0/8", Action: "direct"},
			{Match: "github.com", Action: "upstream_proxy", Upstream: "http://proxy.corp:3128"},
			{Match: "*", Action: "deny"},
		},
	}, nil)
	if r := pol.Match("git.corp.internal:443"); r == nil || r.Raw.Action != "direct" {
		t.Fatalf("expected wildcard match direct, got %+v", r)
	}
	if r := pol.Match("evilcorp.internal:443"); r == nil || r.Raw.Action != "deny" {
		t.Fatalf("wildcard must not match non-subdomain, got %+v", r)
	}
	if r := pol.Match("10.20.30.40:8080"); r == nil || r.Raw.Action != "direct" {
		t.Fatalf("expected CIDR match direct, got %+v", r)
	}
	if r := pol.Match("github.com:443"); r == nil || r.Raw.Action != "upstream_proxy" {
		t.Fatalf("expected github.com upstream_proxy, got %+v", r)
	}

	// Verify UDSBridge forwards TCP loopback -> UDS cleanly.
	sock := shortUDSPath(t, "bridge.sock")
	gw := NewGateway(sock)
	if err := gw.Start(); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	// Grab a free TCP port.
	tmpLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := tmpLn.Addr().String()
	_ = tmpLn.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = RunUDSBridge(ctx, addr, sock) }()
	time.Sleep(50 * time.Millisecond)

	c := &http.Client{Timeout: 3 * time.Second}
	resp, err := c.Get("http://" + addr + "/_llm/missing/test")
	if err != nil {
		t.Fatalf("bridge request failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 via UDS bridge, got %d", resp.StatusCode)
	}
}

func TestEgressSSRFMissingCredentialsGoogleHeaderAndLLMGateway(t *testing.T) {
	var seenGoogKey, seenProxyAuth string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenGoogKey = r.Header.Get("x-goog-api-key")
		_, _ = io.WriteString(w, "ok")
	}))
	defer upstream.Close()

	// Mock upstream HTTP proxy verifying /_llm/ follows upstream_proxy rules with auth.
	upProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenProxyAuth = r.Header.Get("Proxy-Authorization")
		seenGoogKey = r.Header.Get("x-goog-api-key")
		_, _ = io.WriteString(w, "via-upstream-proxy")
	}))
	defer upProxy.Close()

	sock := shortUDSPath(t, "egress-sec.sock")
	gw := NewGateway(sock)
	if err := gw.Start(); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	udsClient := udsHTTPClient(sock)
	proxyClient := &http.Client{
		Transport: &http.Transport{
			Proxy: func(*http.Request) (*url.URL, error) { return url.Parse("http://unix-proxy") },
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sock)
			},
		},
	}

	// 1. SSRF: wildcard direct rule MUST still block loopback/metadata/RFC1918 targets.
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{
			{Match: "api.anthropic.com", Action: "llm_gateway"},
			{Match: "*", Action: "direct"},
		},
	}, nil))
	for _, target := range []string{upstream.URL + "/ssrf", "http://169.254.169.254/latest/meta-data/", "http://localhost:80/"} {
		resp, err := proxyClient.Get(target)
		if err != nil {
			t.Fatalf("SSRF proxy request %s transport err: %v", target, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Agent-Studio-Egress") != "ssrf-blocked" {
			t.Fatalf("expected 403 ssrf-blocked for %s, got %d (%s)", target, resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
		}
	}

	// 2. llm_gateway action MUST block direct proxy bypass.
	resp, err := proxyClient.Get("http://api.anthropic.com/v1/messages")
	if err != nil {
		t.Fatalf("llm_gateway bypass request err: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Agent-Studio-Egress") != "use-llm-gateway" {
		t.Fatalf("expected 403 use-llm-gateway, got %d (%s)", resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
	}

	// 3. F10 missing credential MUST reject with 503 credential-missing instead of unauthenticated forwarding.
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"gemini": {API: "google-generative-ai", BaseURL: upstream.URL, APIKeyRef: "AGENT_STUDIO_GEMINI_KEY"},
			},
		},
		MCPServers: map[string]proto.MCPServerSpec{
			"docs": {Transport: "http", URL: upstream.URL, Credentials: map[string]string{"AUTHORIZATION": "AGENT_STUDIO_MCP_KEY"}},
		},
		Git: &proto.GitConfig{
			Hosts:       []string{"github.com"},
			Credentials: map[string]string{"token": "AGENT_STUDIO_GIT_TOKEN"},
		},
	}, map[string]string{}))
	for _, route := range []string{"/_llm/gemini/v1beta/models", "/_mcp/docs/tools", "/_git/github.com/org/repo.git/info/refs"} {
		r, err := udsClient.Get("http://" + GatewayHost + route)
		if err != nil {
			t.Fatalf("missing cred route %s err: %v", route, err)
		}
		_ = r.Body.Close()
		if r.StatusCode != http.StatusServiceUnavailable || r.Header.Get("X-Agent-Studio-Egress") != "credential-missing" {
			t.Fatalf("expected 503 credential-missing for %s, got %d (%s)", route, r.StatusCode, r.Header.Get("X-Agent-Studio-Egress"))
		}
	}

	// 4. google-generative-ai injects x-goog-api-key and /_llm/ routes through upstream_proxy when configured.
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{
			{Match: "127.0.0.1", Action: "upstream_proxy", Upstream: upProxy.URL, CredentialRef: "AGENT_STUDIO_PROXY_AUTH"},
		},
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"gemini": {API: "google-generative-ai", BaseURL: upstream.URL, APIKeyRef: "AGENT_STUDIO_GEMINI_KEY"},
			},
		},
	}, map[string]string{
		"AGENT_STUDIO_GEMINI_KEY": "AIza-REAL-KEY",
		"AGENT_STUDIO_PROXY_AUTH": "user:pass",
	}))
	req, _ := http.NewRequest(http.MethodGet, "http://"+GatewayHost+"/_llm/gemini/v1beta/models", nil)
	req.Header.Set("x-goog-api-key", "placeholder-in-container")
	r, err := udsClient.Do(req)
	if err != nil {
		t.Fatalf("gemini via upstream_proxy failed: %v", err)
	}
	body, _ := io.ReadAll(r.Body)
	_ = r.Body.Close()
	if r.StatusCode != http.StatusOK || string(body) != "via-upstream-proxy" {
		t.Fatalf("expected via-upstream-proxy 200, got %d %s", r.StatusCode, string(body))
	}
	if seenGoogKey != "AIza-REAL-KEY" || !strings.HasPrefix(seenProxyAuth, "Basic ") {
		t.Fatalf("expected x-goog-api-key and Basic Proxy-Authorization, got key=%q proxy=%q", seenGoogKey, seenProxyAuth)
	}
}

func TestGatewayStartEnforcesExplicitDirectoryAndSocketPermissions(t *testing.T) {
	sockDir := filepath.Join(testutil.SocketDir(t), "egress")
	if err := os.MkdirAll(sockDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(sockDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(sockDir, "egress.sock")
	gw := NewGateway(sock)
	if err := gw.Start(); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	wantDir, wantSock := os.FileMode(0o700), os.FileMode(0o600)
	if os.Geteuid() == 0 {
		wantDir, wantSock = 0o750, 0o660
	}
	if st, err := os.Stat(sockDir); err != nil || st.Mode().Perm() != wantDir {
		t.Fatalf("expected egress dir mode %o, got %v (%v)", wantDir, st, err)
	}
	if st, err := os.Stat(sock); err != nil || st.Mode().Perm() != wantSock {
		t.Fatalf("expected egress socket mode %o, got %v (%v)", wantSock, st, err)
	}
}

func TestLoopbackMCPSSEFlushesFirstEventWhileUpstreamRemainsOpen(t *testing.T) {
	releaseUpstream := make(chan struct{})
	defer close(releaseUpstream)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("event: endpoint\ndata: /messages?session=42\n\n"))
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		// Keep SSE stream open until client proves it already received the first event!
		select {
		case <-releaseUpstream:
		case <-r.Context().Done():
		}
	}))
	defer upstream.Close()

	gw := NewGateway(shortUDSPath(t, "egress.sock"))
	if err := gw.Start(); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = gw.Close(shutCtx)
	}()

	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1", Action: "direct"}, {Match: "*", Action: "direct"}},
		MCPServers: map[string]proto.MCPServerSpec{
			"sse-srv": {Transport: "sse", URL: upstream.URL + "/sse"},
		},
	}, nil))

	baseURL, tok := gw.HostLoopback()
	reqCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(reqCtx, http.MethodGet, baseURL+"/_mcp/sse-srv", nil)
	req.Header.Set("Authorization", "Bearer "+tok)

	client := &http.Client{Transport: &http.Transport{Proxy: nil}}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("SSE request through loopback gateway failed before upstream closed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 OK for SSE stream, got %d", resp.StatusCode)
	}

	lineCh := make(chan string, 4)
	go func() {
		br := bufio.NewReader(resp.Body)
		for i := 0; i < 2; i++ {
			line, rErr := br.ReadString('\n')
			if rErr != nil {
				return
			}
			lineCh <- line
		}
	}()
	var lines []string
	deadline := time.After(1 * time.Second)
	for len(lines) < 2 {
		select {
		case l := <-lineCh:
			lines = append(lines, l)
		case <-deadline:
			t.Fatalf("timed out waiting for flushed SSE first event while upstream stayed open; got=%q", lines)
		}
	}
	joined := strings.Join(lines, "")
	if !strings.Contains(joined, "event: endpoint") || !strings.Contains(joined, "data: /_mcp/sse-srv/__sse_endpoint/g1/messages?session=42") {
		t.Fatalf("unexpected rewritten SSE first event: %q", joined)
	}
}
