package egress

import (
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
	sseSessions   map[string]*sseRouteSession
	sseRouteGen   uint64
	transport     *http.Transport
	deniedCount   atomic.Int64
	proxiedCount  atomic.Int64
}

// NewGateway constructs an Egress Gateway bound to socketPath with an initial default-deny policy.
func NewGateway(socketPath string) *Gateway {
	g := &Gateway{
		socketPath:  socketPath,
		policy:      &Policy{LLMRoutes: map[string]GatewayRoute{}, MCPRoutes: map[string]GatewayRoute{}, GitRoutes: map[string]GatewayRoute{}},
		sseSessions: make(map[string]*sseRouteSession),
	}
	dialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	g.transport = &http.Transport{
		// Reverse routes dial through the SSRF guard: loopback, metadata and private addresses are
		// refused unless an explicit private egress rule allows them (I10/N1).
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			return safeDialContextWith(ctx, dialer, g.privateDialAllowed(addr), network, addr)
		},
	}
	return g
}

// privateDialAllowed returns the check that decides whether a reverse-route dial to addr may reach
// a non-public IP: allowed when the target itself matches a narrow private CIDR/IP rule, or when the
// resolved IP falls under an explicit private "direct" rule (e.g. direct 10.0.0.0/8 for an internal
// model endpoint). A catch-all "*" or 0.0.0.0/0 rule never lifts the guard.
func (g *Gateway) privateDialAllowed(addr string) func(net.IP) bool {
	pol := g.currentPolicy()
	if rule := pol.Match(addr); rule != nil && rule.Raw.Action != "deny" && rule.AllowPrivate {
		return func(net.IP) bool { return true }
	}
	return func(ip net.IP) bool {
		rule := pol.Match(ip.String())
		return rule != nil && rule.Raw.Action == "direct" && rule.AllowPrivate
	}
}

// UpdatePolicy hot-swaps routing rules and in-memory secret injectors immediately (Q1=C).
func (g *Gateway) UpdatePolicy(policy *Policy) {
	g.mu.Lock()
	g.policy = policy
	g.reconcileSSESessionsLocked(policy)
	g.mu.Unlock()
	// Pooled reverse-route connections were admitted under the old rules; drop idle ones so a
	// tightened policy applies to the next request (Q1=C).
	g.transport.CloseIdleConnections()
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
	if r.Method != http.MethodConnect && targetsGatewayItself(r) &&
		(strings.HasPrefix(r.URL.Path, "/_llm/") || strings.HasPrefix(r.URL.Path, "/_mcp/") || strings.HasPrefix(r.URL.Path, "/_git/") || extractHost(r.Host) == GatewayHost) {
		g.handleReverseGateway(w, r)
		return
	}
	if r.Method == http.MethodConnect {
		g.handleConnect(w, r)
		return
	}
	g.handleHTTPProxy(w, r)
}

// targetsGatewayItself reports whether a request is addressed to the gateway (origin-form, the
// virtual gateway host, or the in-container loopback bridge) rather than proxied to another host.
// An absolute-form proxy request for http://other.example/_git/... must never reach reverse routes.
func targetsGatewayItself(r *http.Request) bool {
	if r.URL.Host == "" {
		return true
	}
	host := extractHost(r.URL.Host)
	if host == GatewayHost || host == "localhost" {
		return true
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

func (g *Gateway) handleReverseGateway(w http.ResponseWriter, r *http.Request) {
	snap := g.snapshotReverseRoute(r.URL.EscapedPath(), r.URL.RawQuery)
	if snap.notFound {
		g.deniedCount.Add(1)
		w.Header().Set("X-Agent-Studio-Egress", "unknown-route")
		http.Error(w, "unknown egress gateway route", http.StatusForbidden)
		return
	}
	if snap.route.MissingCredential != "" {
		g.deniedCount.Add(1)
		w.Header().Set("X-Agent-Studio-Egress", "credential-missing")
		http.Error(w, "credential-missing: "+snap.route.MissingCredential, http.StatusServiceUnavailable)
		return
	}
	if snap.sseDenied {
		g.deniedCount.Add(1)
		w.Header().Set("X-Agent-Studio-Egress", "sse-endpoint-denied")
		http.Error(w, "unauthorized MCP SSE endpoint path", http.StatusForbidden)
		return
	}
	if snap.unsafePath {
		g.deniedCount.Add(1)
		w.Header().Set("X-Agent-Studio-Egress", "unsafe-path")
		http.Error(w, "egress gateway route path must not contain dot-dot segments", http.StatusForbidden)
		return
	}
	if snap.routeKind == "git" && !isGitSmartHTTPRequest(r.Method, snap.restEsc, r.URL.Query()) {
		g.deniedCount.Add(1)
		w.Header().Set("X-Agent-Studio-Egress", "git-path-denied")
		http.Error(w, "git gateway route serves Git smart-HTTP (and LFS) endpoints only", http.StatusForbidden)
		return
	}
	pol, routeKind, routeName, route, target, sseRouteGen := snap.pol, snap.routeKind, snap.routeName, snap.route, snap.target, snap.sseRouteGen

	outReq, err := http.NewRequestWithContext(r.Context(), r.Method, target.String(), r.Body)
	if err != nil {
		http.Error(w, "bad gateway request", http.StatusBadRequest)
		return
	}
	copyHeaders(outReq.Header, r.Header)
	if routeKind == "mcp" && route.Transport == "sse" {
		outReq.Header.Set("Accept-Encoding", "identity")
	}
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
			if rule.UpstreamURL == nil {
				g.denyInvalidUpstream(w)
				return
			}
			pt := newUpstreamProxyTransport(rule)
			if rule.ProxyAuthHdr != "" && strings.EqualFold(target.Scheme, "http") {
				outReq.Header.Set("Proxy-Authorization", rule.ProxyAuthHdr)
			}
			tr = pt
			defer pt.CloseIdleConnections()
		}
	}

	resp, err := tr.RoundTrip(outReq)
	if err != nil {
		if errors.Is(err, ErrSSRFBlocked) {
			g.deniedCount.Add(1)
			w.Header().Set("X-Agent-Studio-Egress", "ssrf-blocked")
			http.Error(w, err.Error(), http.StatusForbidden)
			return
		}
		http.Error(w, fmt.Sprintf("upstream error: %v", err), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	g.proxiedCount.Add(1)
	copyHeaders(w.Header(), resp.Header)
	if isMCPSSEStream(routeKind, route, resp) {
		g.serveMCPSSEStream(w, resp, target, routeName, sseRouteGen)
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
	outURL.Scheme = strings.ToLower(outURL.Scheme)
	if outURL.Scheme != "http" && outURL.Scheme != "https" {
		g.deniedCount.Add(1)
		w.Header().Set("X-Agent-Studio-Egress", "denied")
		http.Error(w, "unsupported proxy scheme", http.StatusBadRequest)
		return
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
	if rule.Raw.Action == "upstream_proxy" {
		tr = newUpstreamProxyTransport(rule)
		// For https targets the transport authenticates the CONNECT via ProxyConnectHeader; the
		// request itself then travels inside the end-to-end TLS tunnel to the target, so the
		// upstream proxy credential must never be set on it (I10/N1).
		if rule.ProxyAuthHdr != "" && outURL.Scheme == "http" {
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
	if rule.Raw.Action == "upstream_proxy" && rule.UpstreamURL == nil {
		g.denyInvalidUpstream(w)
		return false
	}
	return true
}

// denyInvalidUpstream fails closed when an upstream_proxy rule has no usable http(s) proxy URL,
// instead of silently falling back to a direct connection.
func (g *Gateway) denyInvalidUpstream(w http.ResponseWriter) {
	g.deniedCount.Add(1)
	w.Header().Set("X-Agent-Studio-Egress", "upstream-proxy-invalid")
	http.Error(w, "upstream_proxy rule has no valid http(s) upstream url", http.StatusBadGateway)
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
