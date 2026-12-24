package egress

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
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
	socketInfo    os.FileInfo
	mu            sync.RWMutex
	policy        *Policy
	listener      net.Listener
	server        *http.Server
	loopbackSrv   *http.Server
	loopbackAddr  string
	loopbackToken string
	sseSessions   map[string]*sseRouteSession
	sseRouteGen   uint64
	activeTunnels map[*activeTunnel]struct{}
	closing       bool
	transport     *http.Transport
	authRoot      string
	subUpstreams  map[string]string
	subTokens     map[string]proto.SubscriptionTokenProjection
	deniedCount   atomic.Int64
	proxiedCount  atomic.Int64
	deniedMu      sync.Mutex
	recentDenied  []proto.EgressDeniedEntry
}

// NewGateway constructs an Egress Gateway bound to socketPath with an initial default-deny policy.
func NewGateway(socketPath string) *Gateway {
	initialPol := &Policy{LLMRoutes: map[string]GatewayRoute{}, MCPRoutes: map[string]GatewayRoute{}, GitRoutes: map[string]GatewayRoute{}}
	return &Gateway{
		socketPath:    socketPath,
		policy:        initialPol,
		sseSessions:   make(map[string]*sseRouteSession),
		activeTunnels: make(map[*activeTunnel]struct{}),
		transport:     newPolicyTransport(initialPol),
	}
}

// UpdatePolicy hot-swaps routing rules, per-policy transport pools, and in-memory secret injectors immediately (Q1=C).
func (g *Gateway) UpdatePolicy(policy *Policy) {
	g.mu.Lock()
	oldTr := g.transport
	g.policy = policy
	g.transport = newPolicyTransport(policy)
	evictedSSE := g.reconcileSSESessionsLocked(policy)
	revokedTunnels := g.revokeDisallowedTunnelsLocked(policy)
	g.mu.Unlock()
	// Drop pooled connections from the retired policy transport and tear down revoked SSE/CONNECT sessions immediately.
	if oldTr != nil { oldTr.CloseIdleConnections() }
	for _, cancel := range evictedSSE { cancel() }
	closeTunnels(revokedTunnels)
	g.pruneAllowedDenied(policy)
}

func (g *Gateway) currentPolicy() *Policy {
	g.mu.RLock()
	defer g.mu.RUnlock()
	return g.policy
}

func (g *Gateway) currentPolicyAndTransport() (*Policy, *http.Transport) {
	g.mu.RLock()
	defer g.mu.RUnlock()
	return g.policy, g.transport
}

// Start binds the host-side Unix Domain Socket and begins serving proxy/gateway requests.
func (g *Gateway) Start() error {
	dirMode := os.FileMode(0o700)
	sockMode := os.FileMode(0o600)
	if os.Geteuid() == 0 {
		// Root-owned daemon runs rootful containers as unprivileged uid/gid (never GID 0, #58) with studio GID 10001.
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
	if os.Geteuid() == 0 {
		_ = os.Chown(sockDir, 0, 10001)
	}
	if _, statErr := os.Lstat(g.socketPath); statErr == nil {
		if probe, dialErr := net.DialTimeout("unix", g.socketPath, 500*time.Millisecond); dialErr == nil {
			_ = probe.Close()
			return fmt.Errorf("egress gateway socket already active: %s", g.socketPath)
		}
		_ = os.Remove(g.socketPath)
	}
	ln, err := net.Listen("unix", g.socketPath)
	if err != nil {
		return err
	}
	if ul, ok := ln.(*net.UnixListener); ok {
		ul.SetUnlinkOnClose(false)
	}
	ownInfo, _ := os.Lstat(g.socketPath)
	if err := os.Chmod(g.socketPath, sockMode); err != nil {
		_ = ln.Close()
		removeSocketIfSame(g.socketPath, ownInfo)
		return err
	}
	if os.Geteuid() == 0 {
		_ = os.Chown(g.socketPath, 0, 10001)
	}
	g.mu.Lock()
	g.listener = ln
	g.socketInfo = ownInfo
	g.server = &http.Server{Handler: g, ReadHeaderTimeout: 30 * time.Second}
	g.mu.Unlock()
	if err := g.startLoopback(); err != nil {
		_ = ln.Close()
		g.mu.Lock()
		g.listener = nil
		g.socketInfo = nil
		g.server = nil
		g.mu.Unlock()
		removeSocketIfSame(g.socketPath, ownInfo)
		return err
	}
	go func() { _ = g.server.Serve(ln) }()
	return nil
}

func removeSocketIfSame(path string, ownInfo os.FileInfo) {
	if ownInfo == nil {
		return
	}
	if curInfo, err := os.Lstat(path); err == nil && os.SameFile(ownInfo, curInfo) {
		_ = os.Remove(path)
	}
}

// Close shuts down the listener, active tunnels/SSE sessions, and removes the socket file
// only if its inode still matches this gateway instance (#215).
func (g *Gateway) Close(ctx context.Context) error {
	g.mu.Lock()
	g.closing = true
	srv := g.server
	ownInfo := g.socketInfo
	g.listener = nil
	g.socketInfo = nil
	curTr := g.transport
	allTunnels := g.closeAllTunnelsLocked()
	allSSE := g.cancelAllSSESessionsLocked()
	g.mu.Unlock()
	for _, cancel := range allSSE { cancel() }
	closeTunnels(allTunnels)
	g.closeLoopback(ctx)
	var err error
	if srv != nil { err = srv.Shutdown(ctx) }
	if curTr != nil { curTr.CloseIdleConnections() }
	removeSocketIfSame(g.socketPath, ownInfo)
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
		RecentDenied: g.snapshotRecentDenied(),
	}
}

func isLocalGatewayHost(host string) bool {
	h := extractHost(host)
	return h == "" || h == GatewayHost || h == "127.0.0.1" || h == "localhost" || h == "::1"
}

func isReverseGatewayPath(path string) bool {
	return strings.HasPrefix(path, "/_llm/") || strings.HasPrefix(path, "/_mcp/") || strings.HasPrefix(path, "/_git/")
}

// ServeHTTP handles reverse-proxy gateway calls (_llm/_mcp/_git), HTTP CONNECT tunnels, and plain HTTP proxy requests.
func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodConnect {
		g.handleConnect(w, r)
		return
	}
	// #51: only origin-form requests (or requests explicitly targeting the local gateway host) may enter
	// the reverse gateway; an absolute proxy URL like "GET http://external.example.com/_git/foo" must not hijack /_git/.
	if (r.URL.Host == "" && (isReverseGatewayPath(r.URL.Path) || extractHost(r.Host) == GatewayHost)) ||
		(r.URL.Host != "" && isLocalGatewayHost(r.URL.Host) && (isReverseGatewayPath(r.URL.Path) || extractHost(r.URL.Host) == GatewayHost)) {
		g.handleReverseGateway(w, r)
		return
	}
	g.handleHTTPProxy(w, r)
}

func (g *Gateway) handleReverseGateway(w http.ResponseWriter, r *http.Request) {
	snap := g.snapshotReverseRoute(r.URL.EscapedPath(), r.URL.RawQuery)
	if snap.notFound {
		g.deniedCount.Add(1)
		w.Header().Set("X-Agent-Studio-Egress", "unknown-route")
		http.Error(w, "unknown egress gateway route", http.StatusForbidden)
		return
	}
	if snap.unsafePath {
		g.deniedCount.Add(1)
		w.Header().Set("X-Agent-Studio-Egress", "unsafe-path")
		http.Error(w, "unsafe reverse gateway path", http.StatusForbidden)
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
	if snap.routeKind == "git" && !isAllowedGitSmartHTTP(r.Method, snap.restEsc, r.URL.RawQuery) {
		g.deniedCount.Add(1)
		w.Header().Set("X-Agent-Studio-Egress", "git-path-denied")
		http.Error(w, "only Git Smart-HTTP and LFS endpoints are allowed on /_git/", http.StatusForbidden)
		return
	}
	if snap.isSubscription && !g.allowSubscriptionPath(w, r, snap) {
		return
	}
	pol, directTr, routeKind, routeName, route, target, sseRouteGen := snap.pol, snap.tr, snap.routeKind, snap.routeName, snap.route, snap.target, snap.sseRouteGen
	reqCtx := r.Context()
	if snap.sseCtx != nil {
		var cancelReq context.CancelFunc
		reqCtx, cancelReq = context.WithCancel(reqCtx)
		defer cancelReq()
		stopSSE := context.AfterFunc(snap.sseCtx, cancelReq)
		defer stopSSE()
	}

	outReq, err := http.NewRequestWithContext(reqCtx, r.Method, target.String(), r.Body)
	if err != nil {
		http.Error(w, "bad gateway request", http.StatusBadRequest)
		return
	}
	outReq.ContentLength = r.ContentLength
	copyHeaders(outReq.Header, r.Header)
	removeHopByHopHeaders(outReq.Header)
	if routeKind == "mcp" && route.Transport == "sse" {
		outReq.Header.Set("Accept-Encoding", "identity")
	}
	// Strip placeholder auth from container before injecting real host-side credentials (anti-exfiltration).
	stripLLMInboundHeaders(outReq.Header, routeKind)
	applyGatewayHeaders(outReq.Header, route.Headers)
	outReq.Host = target.Host

	rule := pol.Match(target.Host)
	tr := directTr
	if snap.isSubscription && !g.allowSubscriptionPolicy(w, rule) {
		return
	}
	if rule != nil {
		if rule.Raw.Action == "deny" && rule.MatchLower != "*" {
			g.recordDenied(target.Host, "denied")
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
				g.deniedCount.Add(1)
				w.Header().Set("X-Agent-Studio-Egress", "invalid-upstream")
				http.Error(w, "upstream_proxy rule missing valid upstream url", http.StatusBadGateway)
				return
			}
			if err := pol.checkUpstreamProxyTarget(target.Host); err != nil {
				g.writeDialError(w, target.Host, err, "upstream error")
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
		g.writeDialError(w, target.Host, err, "upstream error")
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusSwitchingProtocols {
		g.deniedCount.Add(1)
		http.Error(w, "protocol upgrade is not supported by egress gateway", http.StatusBadGateway)
		return
	}
	g.proxiedCount.Add(1)
	copyHeaders(w.Header(), resp.Header)
	removeHopByHopHeaders(w.Header())
	if isMCPSSEStream(routeKind, route, resp) {
		g.serveMCPSSEStream(w, resp, target, routeName, sseRouteGen, snap.sseCtx)
		return
	}
	w.WriteHeader(resp.StatusCode)
	copyStreamingResponse(w, resp.Body)
}

func (g *Gateway) handleHTTPProxy(w http.ResponseWriter, r *http.Request) {
	pol, directTr := g.currentPolicyAndTransport()
	targetHost := r.URL.Host
	if targetHost == "" {
		targetHost = r.Host
	}
	rule := pol.Match(targetHost)
	if !g.allowProxyRule(w, targetHost, rule) {
		return
	}
	outURL := *r.URL
	if outURL.Scheme == "" {
		outURL.Scheme = "http"
	}
	if !strings.EqualFold(outURL.Scheme, "http") && !strings.EqualFold(outURL.Scheme, "https") {
		g.deniedCount.Add(1)
		w.Header().Set("X-Agent-Studio-Egress", "invalid-scheme")
		http.Error(w, "unsupported proxy scheme", http.StatusForbidden)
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
	outReq.ContentLength = r.ContentLength
	copyHeaders(outReq.Header, r.Header)
	removeHopByHopHeaders(outReq.Header)

	var tr *http.Transport
	if rule.Raw.Action == "upstream_proxy" {
		if rule.UpstreamURL == nil {
			g.deniedCount.Add(1)
			w.Header().Set("X-Agent-Studio-Egress", "invalid-upstream")
			http.Error(w, "upstream_proxy rule missing valid upstream url", http.StatusBadGateway)
			return
		}
		if err := pol.checkUpstreamProxyTarget(targetHost); err != nil {
			g.writeDialError(w, targetHost, err, "proxy upstream error")
			return
		}
		tr = newUpstreamProxyTransport(rule)
		// #51: NEVER attach Proxy-Authorization to outReq for https:// URLs — Go's Transport sends
		// ProxyConnectHeader on CONNECT and would otherwise leak outReq headers into the end-to-end TLS stream!
		if rule.ProxyAuthHdr != "" && strings.EqualFold(outURL.Scheme, "http") {
			outReq.Header.Set("Proxy-Authorization", rule.ProxyAuthHdr)
		}
		defer tr.CloseIdleConnections()
	} else {
		tr = directTr
	}

	resp, err := tr.RoundTrip(outReq)
	if err != nil {
		g.writeDialError(w, targetHost, err, "proxy upstream error")
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusSwitchingProtocols {
		g.deniedCount.Add(1)
		http.Error(w, "protocol upgrade is not supported by egress proxy", http.StatusBadGateway)
		return
	}
	g.proxiedCount.Add(1)
	copyHeaders(w.Header(), resp.Header)
	removeHopByHopHeaders(w.Header())
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

func (g *Gateway) writeDialError(w http.ResponseWriter, target string, err error, prefix string) {
	if errors.Is(err, ErrSSRFBlocked) {
		g.recordDenied(target, "ssrf-blocked")
		w.Header().Set("X-Agent-Studio-Egress", "ssrf-blocked")
		http.Error(w, err.Error(), http.StatusForbidden)
		return
	}
	if errors.Is(err, ErrPolicyDenied) {
		g.recordDenied(target, "denied")
		w.Header().Set("X-Agent-Studio-Egress", "denied")
		http.Error(w, "egress target denied by policy", http.StatusForbidden)
		return
	}
	http.Error(w, fmt.Sprintf("%s: %v", prefix, err), http.StatusBadGateway)
}

func (g *Gateway) allowProxyRule(w http.ResponseWriter, target string, rule *CompiledRule) bool {
	if rule == nil || rule.Raw.Action == "deny" {
		g.recordDenied(target, "denied")
		w.Header().Set("X-Agent-Studio-Egress", "denied")
		http.Error(w, "egress target denied by policy", http.StatusForbidden)
		return false
	}
	if rule.Raw.Action == "llm_gateway" {
		g.recordDenied(target, "use-llm-gateway")
		w.Header().Set("X-Agent-Studio-Egress", "use-llm-gateway")
		http.Error(w, "direct proxy blocked for llm_gateway target; use /_llm/<provider> reverse gateway", http.StatusForbidden)
		return false
	}
	if rule.MissingCredential != "" {
		g.recordDenied(target, "credential-missing")
		w.Header().Set("X-Agent-Studio-Egress", "credential-missing")
		http.Error(w, "credential-missing: "+rule.MissingCredential, http.StatusServiceUnavailable)
		return false
	}
	return true
}
