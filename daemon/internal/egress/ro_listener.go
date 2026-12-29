package egress

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// WithReadOnlySocket configures a sibling read-only Egress UDS mounted exclusively into :ro Verifier containers (SEC-P1-2).
// Requests arriving on this socket may call /_llm/ and read-only /_git/ (upload-pack/LFS GET), while
// git-receive-pack, LFS uploads, /_mcp/ tool calls, and mutating plain HTTP proxy methods are rejected with 403.
func (g *Gateway) WithReadOnlySocket(path string) *Gateway {
	g.mu.Lock()
	g.roSocketPath = path
	g.mu.Unlock()
	return g
}

// ReadOnlySocketPath returns the configured read-only Verifier Egress socket path (empty if disabled).
func (g *Gateway) ReadOnlySocketPath() string {
	g.mu.RLock()
	defer g.mu.RUnlock()
	return g.roSocketPath
}

func (g *Gateway) startReadOnlySocket(dirMode, sockMode os.FileMode) error {
	g.mu.RLock()
	roPath := g.roSocketPath
	g.mu.RUnlock()
	if strings.TrimSpace(roPath) == "" {
		return nil
	}
	sockDir := filepath.Dir(roPath)
	if err := os.MkdirAll(sockDir, dirMode); err != nil {
		return err
	}
	if err := os.Chmod(sockDir, dirMode); err != nil {
		return err
	}
	if os.Geteuid() == 0 {
		_ = os.Chown(sockDir, 0, 10001)
	}
	if _, statErr := os.Lstat(roPath); statErr == nil {
		if probe, dialErr := net.DialTimeout("unix", roPath, 500*time.Millisecond); dialErr == nil {
			_ = probe.Close()
			return fmt.Errorf("read-only egress socket already active: %s", roPath)
		}
		_ = os.Remove(roPath)
	}
	ln, err := net.Listen("unix", roPath)
	if err != nil {
		return err
	}
	if ul, ok := ln.(*net.UnixListener); ok {
		ul.SetUnlinkOnClose(false)
	}
	ownInfo, _ := os.Lstat(roPath)
	if err := os.Chmod(roPath, sockMode); err != nil {
		_ = ln.Close()
		removeSocketIfSame(roPath, ownInfo)
		return err
	}
	if os.Geteuid() == 0 {
		_ = os.Chown(roPath, 0, 10001)
	}
	srv := &http.Server{Handler: http.HandlerFunc(g.serveReadOnlyHTTP), ReadHeaderTimeout: 30 * time.Second}
	g.mu.Lock()
	g.roListener = ln
	g.roSocketInfo = ownInfo
	g.roServer = srv
	g.mu.Unlock()
	go func() { _ = srv.Serve(ln) }()
	return nil
}

func (g *Gateway) closeReadOnlySocket(ctx context.Context) {
	g.mu.Lock()
	roPath := g.roSocketPath
	srv := g.roServer
	ownInfo := g.roSocketInfo
	g.roListener = nil
	g.roSocketInfo = nil
	g.roServer = nil
	g.mu.Unlock()
	if srv != nil {
		if err := srv.Shutdown(ctx); err != nil {
			_ = srv.Close()
		}
	}
	if roPath != "" {
		removeSocketIfSame(roPath, ownInfo)
	}
}

func isReadOnlyGitSmartHTTP(method, restEsc, rawQuery string) bool {
	if !isAllowedGitSmartHTTP(method, restEsc, rawQuery) {
		return false
	}
	trimmed := strings.TrimPrefix(restEsc, "/")
	if idx := strings.Index(trimmed, ".git/info/lfs/"); idx > 0 {
		return method == http.MethodGet || method == http.MethodHead
	}
	switch method {
	case http.MethodGet, http.MethodHead:
		vals, err := url.ParseQuery(rawQuery)
		if err != nil {
			return false
		}
		svcs := vals["service"]
		return len(svcs) == 1 && svcs[0] == "git-upload-pack"
	case http.MethodPost:
		return strings.HasSuffix(trimmed, "/git-upload-pack")
	default:
		return false
	}
}

func rejectVerifierReadOnly(g *Gateway, w http.ResponseWriter, target, reason string) {
	g.recordDenied(target, "verifier-egress-read-only")
	w.Header().Set("X-Agent-Studio-Egress", "verifier-egress-read-only")
	http.Error(w, "verifier read-only egress denied: "+reason, http.StatusForbidden)
}

func (g *Gateway) serveReadOnlyHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodConnect {
		// DAEMON-SEC-07: Raw CONNECT tunnels bypass HTTP method inspection and allow arbitrary exfiltration on :ro Verifiers.
		rejectVerifierReadOnly(g, w, r.Host, "CONNECT tunneling is disabled in read-only verifier containers")
		return
	}
	isReverse := (r.URL.Host == "" && (isReverseGatewayPath(r.URL.Path) || extractHost(r.Host) == GatewayHost)) ||
		(r.URL.Host != "" && isLocalGatewayHost(r.URL.Host) && (isReverseGatewayPath(r.URL.Path) || extractHost(r.URL.Host) == GatewayHost))
	if isReverse {
		escPath := r.URL.EscapedPath()
		switch {
		case strings.HasPrefix(escPath, "/_llm/"):
			g.handleReverseGateway(w, r)
			return
		case strings.HasPrefix(escPath, "/_mcp/"):
			rejectVerifierReadOnly(g, w, GatewayHost, "remote MCP routes are disabled in read-only verifier containers")
			return
		case strings.HasPrefix(escPath, "/_git/"):
			rawHost, rest := splitFirstSegment(strings.TrimPrefix(escPath, "/_git/"))
			if !isReadOnlyGitSmartHTTP(r.Method, rest, r.URL.RawQuery) {
				rejectVerifierReadOnly(g, w, rawHost, "only read-only git-upload-pack and LFS GET are allowed in read-only verifier containers")
				return
			}
			g.handleReverseGateway(w, r)
			return
		default:
			rejectVerifierReadOnly(g, w, GatewayHost, "route disallowed in read-only verifier containers")
			return
		}
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		rejectVerifierReadOnly(g, w, r.Host, "mutating HTTP proxy method "+r.Method+" disallowed in read-only verifier containers")
		return
	}
	g.handleHTTPProxy(w, r)
}
