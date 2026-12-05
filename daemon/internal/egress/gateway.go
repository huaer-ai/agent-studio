package egress

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

// GatewayHost is the virtual hostname containers target for reverse-proxied LLM/MCP/Git routes.
const GatewayHost = "agent-studio.egress"

// Gateway runs strictly on the host over a Unix Domain Socket mounted into --network none containers (I10).
type Gateway struct {
	socketPath    string
	mu            sync.RWMutex
	policy        *Policy
	listener      net.Listener
	server        *http.Server
	loopbackSrv   *http.Server
	loopbackAddr  string
	loopbackToken string
	sseEndpoints  map[string]map[string]struct{}
	transport     *http.Transport
	deniedCount   atomic.Int64
	proxiedCount  atomic.Int64
}

// NewGateway constructs an Egress Gateway bound to socketPath with an initial default-deny policy.
func NewGateway(socketPath string) *Gateway {
	return &Gateway{
		socketPath:   socketPath,
		policy:       &Policy{LLMRoutes: map[string]GatewayRoute{}, MCPRoutes: map[string]GatewayRoute{}, GitRoutes: map[string]GatewayRoute{}},
		sseEndpoints: make(map[string]map[string]struct{}),
		transport: &http.Transport{
			DialContext: (&net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		},
	}
}

// UpdatePolicy hot-swaps routing rules and in-memory secret injectors immediately (Q1=C).
func (g *Gateway) UpdatePolicy(policy *Policy) {
	g.mu.Lock()
	g.policy = policy
	g.sseEndpoints = make(map[string]map[string]struct{})
	g.mu.Unlock()
}

func (g *Gateway) currentPolicy() *Policy {
	g.mu.RLock()
	defer g.mu.RUnlock()
	return g.policy
}

// Start binds the host-side Unix Domain Socket and begins serving proxy/gateway requests.
func (g *Gateway) Start() error {
	dirMode := os.FileMode(0o700)
	sockMode := os.FileMode(0o600)
	if os.Geteuid() == 0 {
		// Root-owned daemon drops rootful containers to 10001:<egid>; allow group traversal/connect.
		dirMode = 0o750
		sockMode = 0o660
	}
	sockDir := filepath.Dir(g.socketPath)
	if err := os.MkdirAll(sockDir, dirMode); err != nil {
		return err
	}
	if err := os.Chmod(sockDir, dirMode); err != nil {
		return err
	}
	_ = os.Remove(g.socketPath)
	ln, err := net.Listen("unix", g.socketPath)
	if err != nil {
		return err
	}
	if err := os.Chmod(g.socketPath, sockMode); err != nil {
		_ = ln.Close()
		return err
	}
	g.mu.Lock()
	g.listener = ln
	g.server = &http.Server{Handler: g, ReadHeaderTimeout: 30 * time.Second}
	g.mu.Unlock()
	if err := g.startLoopback(); err != nil {
		_ = ln.Close()
		_ = os.Remove(g.socketPath)
		return err
	}
	go func() { _ = g.server.Serve(ln) }()
	return nil
}

// Close shuts down the listener and removes the socket file.
func (g *Gateway) Close(ctx context.Context) error {
	g.closeLoopback(ctx)
	g.mu.Lock()
	srv := g.server
	g.listener = nil
	g.mu.Unlock()
	var err error
	if srv != nil {
		err = srv.Shutdown(ctx)
	}
	g.transport.CloseIdleConnections()
	_ = os.Remove(g.socketPath)
	return err
}

// Status reports live gateway status and counters.
func (g *Gateway) Status() proto.EgressStatusResult {
	g.mu.RLock()
	listening := g.listener != nil
	rules := len(g.policy.Rules)
	g.mu.RUnlock()
	return proto.EgressStatusResult{
		SocketPath:   g.socketPath,
		Listening:    listening,
		RulesCount:   rules,
		DeniedCount:  g.deniedCount.Load(),
		ProxiedCount: g.proxiedCount.Load(),
	}
}

// ServeHTTP handles reverse-proxy gateway calls (_llm/_mcp/_git), HTTP CONNECT tunnels, and plain HTTP proxy requests.
func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/_llm/") || strings.HasPrefix(r.URL.Path, "/_mcp/") || strings.HasPrefix(r.URL.Path, "/_git/") || extractHost(r.Host) == GatewayHost {
		g.handleReverseGateway(w, r)
		return
	}
	if r.Method == http.MethodConnect {
		g.handleConnect(w, r)
		return
	}
	g.handleHTTPProxy(w, r)
}

func (g *Gateway) handleReverseGateway(w http.ResponseWriter, r *http.Request) {
	pol := g.currentPolicy()
	path := r.URL.Path
	var route GatewayRoute
	var routeKind, routeName, restPath string
	var ok bool

	switch {
	case strings.HasPrefix(path, "/_llm/"):
		routeKind = "llm"
		routeName, restPath = splitFirstSegment(strings.TrimPrefix(path, "/_llm/"))
		route, ok = pol.LLMRoutes[routeName]
	case strings.HasPrefix(path, "/_mcp/"):
		routeKind = "mcp"
		routeName, restPath = splitFirstSegment(strings.TrimPrefix(path, "/_mcp/"))
		route, ok = pol.MCPRoutes[routeName]
	case strings.HasPrefix(path, "/_git/"):
		routeKind = "git"
		host, rest := splitFirstSegment(strings.TrimPrefix(path, "/_git/"))
		routeName, restPath = strings.ToLower(host), rest
		route, ok = pol.GitRoutes[routeName]
	}
	if !ok || route.TargetBase == nil {
		g.deniedCount.Add(1)
		w.Header().Set("X-Agent-Studio-Egress", "unknown-route")
		http.Error(w, "unknown egress gateway route", http.StatusForbidden)
		return
	}
	if route.MissingCredential != "" {
		g.deniedCount.Add(1)
		w.Header().Set("X-Agent-Studio-Egress", "credential-missing")
		http.Error(w, "credential-missing: "+route.MissingCredential, http.StatusServiceUnavailable)
		return
	}

	target, targetOK := g.resolveReverseTarget(routeKind, routeName, route, restPath, r.URL.RawQuery)
	if !targetOK {
		g.deniedCount.Add(1)
		w.Header().Set("X-Agent-Studio-Egress", "sse-endpoint-denied")
		http.Error(w, "unauthorized MCP SSE endpoint path", http.StatusForbidden)
		return
	}

	outReq, err := http.NewRequestWithContext(r.Context(), r.Method, target.String(), r.Body)
	if err != nil {
		http.Error(w, "bad gateway request", http.StatusBadRequest)
		return
	}
	copyHeaders(outReq.Header, r.Header)
	// Strip placeholder auth from container before injecting real host-side credentials (anti-exfiltration).
	outReq.Header.Del("Authorization")
	outReq.Header.Del("x-api-key")
	outReq.Header.Del("x-goog-api-key")
	outReq.Header.Del("Proxy-Authorization")
	for k, v := range route.Headers {
		outReq.Header.Set(k, v)
	}
	outReq.Host = target.Host

	tr := g.transport
	if rule := pol.Match(target.Host); rule != nil {
		if rule.Raw.Action == "deny" && rule.MatchLower != "*" {
			g.deniedCount.Add(1)
			w.Header().Set("X-Agent-Studio-Egress", "denied")
			http.Error(w, "egress target denied by policy", http.StatusForbidden)
			return
		}
		if rule.Raw.Action == "upstream_proxy" {
			if rule.MissingCredential != "" {
				g.deniedCount.Add(1)
				w.Header().Set("X-Agent-Studio-Egress", "credential-missing")
				http.Error(w, "credential-missing: "+rule.MissingCredential, http.StatusServiceUnavailable)
				return
			}
			if rule.UpstreamURL != nil {
				pt := newUpstreamProxyTransport(rule)
				if rule.ProxyAuthHdr != "" && target.Scheme == "http" {
					outReq.Header.Set("Proxy-Authorization", rule.ProxyAuthHdr)
				}
				tr = pt
				defer pt.CloseIdleConnections()
			}
		}
	}

	resp, err := tr.RoundTrip(outReq)
	if err != nil {
		http.Error(w, fmt.Sprintf("upstream error: %v", err), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	g.proxiedCount.Add(1)
	copyHeaders(w.Header(), resp.Header)
	if isMCPSSEStream(routeKind, route, resp) {
		w.Header().Del("Content-Length")
		w.WriteHeader(resp.StatusCode)
		g.copyMCPSSEStream(w, resp.Body, target, routeName)
		return
	}
	w.WriteHeader(resp.StatusCode)
	copyStreamingResponse(w, resp.Body)
}

func (g *Gateway) handleConnect(w http.ResponseWriter, r *http.Request) {
	pol := g.currentPolicy()
	target := r.Host
	if !strings.Contains(target, ":") {
		target += ":443"
	}
	rule := pol.Match(target)
	if !g.allowProxyRule(w, rule) {
		return
	}
	upConn, err := g.dialRule(r.Context(), rule, target)
	if err != nil {
		if errors.Is(err, ErrSSRFBlocked) {
			g.deniedCount.Add(1)
			w.Header().Set("X-Agent-Studio-Egress", "ssrf-blocked")
			http.Error(w, err.Error(), http.StatusForbidden)
			return
		}
		http.Error(w, fmt.Sprintf("dial upstream failed: %v", err), http.StatusBadGateway)
		return
	}
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		_ = upConn.Close()
		http.Error(w, "hijacking unsupported", http.StatusInternalServerError)
		return
	}
	clientConn, _, err := hijacker.Hijack()
	if err != nil {
		_ = upConn.Close()
		return
	}
	g.proxiedCount.Add(1)
	_, _ = clientConn.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n"))
	tunnel(clientConn, upConn)
}

func (g *Gateway) handleHTTPProxy(w http.ResponseWriter, r *http.Request) {
	pol := g.currentPolicy()
	targetHost := r.URL.Host
	if targetHost == "" {
		targetHost = r.Host
	}
	rule := pol.Match(targetHost)
	if !g.allowProxyRule(w, rule) {
		return
	}
	outURL := *r.URL
	if outURL.Scheme == "" {
		outURL.Scheme = "http"
	}
	if outURL.Host == "" {
		outURL.Host = targetHost
	}
	outReq, err := http.NewRequestWithContext(r.Context(), r.Method, outURL.String(), r.Body)
	if err != nil {
		http.Error(w, "bad proxy request", http.StatusBadRequest)
		return
	}
	copyHeaders(outReq.Header, r.Header)
	outReq.Header.Del("Proxy-Authorization")
	outReq.Header.Del("Proxy-Connection")

	var tr *http.Transport
	if rule.Raw.Action == "upstream_proxy" && rule.UpstreamURL != nil {
		tr = newUpstreamProxyTransport(rule)
		if rule.ProxyAuthHdr != "" {
			outReq.Header.Set("Proxy-Authorization", rule.ProxyAuthHdr)
		}
	} else {
		baseDialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
		allowPriv := rule.AllowPrivate
		tr = &http.Transport{
			DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				return safeDialContext(ctx, baseDialer, allowPriv, network, addr)
			},
		}
	}
	defer tr.CloseIdleConnections()

	resp, err := tr.RoundTrip(outReq)
	if err != nil {
		if errors.Is(err, ErrSSRFBlocked) {
			g.deniedCount.Add(1)
			w.Header().Set("X-Agent-Studio-Egress", "ssrf-blocked")
			http.Error(w, err.Error(), http.StatusForbidden)
			return
		}
		http.Error(w, fmt.Sprintf("proxy upstream error: %v", err), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	g.proxiedCount.Add(1)
	copyHeaders(w.Header(), resp.Header)
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

func (g *Gateway) allowProxyRule(w http.ResponseWriter, rule *CompiledRule) bool {
	if rule == nil || rule.Raw.Action == "deny" {
		g.deniedCount.Add(1)
		w.Header().Set("X-Agent-Studio-Egress", "denied")
		http.Error(w, "egress target denied by policy", http.StatusForbidden)
		return false
	}
	if rule.Raw.Action == "llm_gateway" {
		g.deniedCount.Add(1)
		w.Header().Set("X-Agent-Studio-Egress", "use-llm-gateway")
		http.Error(w, "direct proxy blocked for llm_gateway target; use /_llm/<provider> reverse gateway", http.StatusForbidden)
		return false
	}
	if rule.MissingCredential != "" {
		g.deniedCount.Add(1)
		w.Header().Set("X-Agent-Studio-Egress", "credential-missing")
		http.Error(w, "credential-missing: "+rule.MissingCredential, http.StatusServiceUnavailable)
		return false
	}
	return true
}

func newUpstreamProxyTransport(rule *CompiledRule) *http.Transport {
	tr := &http.Transport{Proxy: http.ProxyURL(rule.UpstreamURL)}
	if rule.ProxyAuthHdr != "" {
		tr.ProxyConnectHeader = http.Header{"Proxy-Authorization": []string{rule.ProxyAuthHdr}}
	}
	return tr
}

func (g *Gateway) dialRule(ctx context.Context, rule *CompiledRule, targetHostPort string) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: 15 * time.Second}
	if rule.Raw.Action == "upstream_proxy" {
		if rule.UpstreamURL == nil {
			return nil, errors.New("upstream_proxy rule missing valid upstream url")
		}
		proxyAddr := rule.UpstreamURL.Host
		if !strings.Contains(proxyAddr, ":") {
			proxyAddr += ":80"
		}
		conn, err := dialer.DialContext(ctx, "tcp", proxyAddr)
		if err != nil {
			return nil, err
		}
		req := fmt.Sprintf("CONNECT %s HTTP/1.1\r\nHost: %s\r\n", targetHostPort, targetHostPort)
		if rule.ProxyAuthHdr != "" {
			req += fmt.Sprintf("Proxy-Authorization: %s\r\n", rule.ProxyAuthHdr)
		}
		req += "\r\n"
		if _, err := conn.Write([]byte(req)); err != nil {
			_ = conn.Close()
			return nil, err
		}
		resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: http.MethodConnect})
		if err != nil {
			_ = conn.Close()
			return nil, err
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			_ = conn.Close()
			return nil, fmt.Errorf("upstream proxy CONNECT rejected with status %d", resp.StatusCode)
		}
		return conn, nil
	}
	return safeDialContext(ctx, dialer, rule.AllowPrivate, "tcp", targetHostPort)
}

func splitFirstSegment(s string) (string, string) {
	idx := strings.IndexByte(s, '/')
	if idx < 0 {
		return s, ""
	}
	return s[:idx], s[idx:]
}

func singleJoiningSlash(a, b string) string {
	aslash := strings.HasSuffix(a, "/")
	bslash := strings.HasPrefix(b, "/")
	switch {
	case aslash && bslash:
		return a + b[1:]
	case !aslash && !bslash:
		return a + "/" + b
	default:
		return a + b
	}
}

func copyHeaders(dst, src http.Header) {
	for k, vals := range src {
		for _, v := range vals {
			dst.Add(k, v)
		}
	}
}

// ParseUpstreamURL exposes URL helper for tests.
func ParseUpstreamURL(raw string) (*url.URL, error) { return url.Parse(raw) }
