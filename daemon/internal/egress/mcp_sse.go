package egress

import (
	"bufio"
	"compress/gzip"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
)

const sseEndpointPrefix = "/__sse_endpoint"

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

func lookupReverseRoute(pol *Policy, escPath string) (routeKind, routeName, restEsc string, route GatewayRoute, ok bool) {
	switch {
	case strings.HasPrefix(escPath, "/_llm/"):
		routeKind = "llm"
		rawName, rest := splitFirstSegment(strings.TrimPrefix(escPath, "/_llm/"))
		if decoded, err := url.PathUnescape(rawName); err == nil {
			routeName, restEsc = decoded, rest
			route, ok = pol.LLMRoutes[routeName]
		}
	case strings.HasPrefix(escPath, "/_mcp/"):
		routeKind = "mcp"
		rawName, rest := splitFirstSegment(strings.TrimPrefix(escPath, "/_mcp/"))
		if decoded, err := url.PathUnescape(rawName); err == nil {
			routeName, restEsc = decoded, rest
			route, ok = pol.MCPRoutes[routeName]
		}
	case strings.HasPrefix(escPath, "/_git/"):
		routeKind = "git"
		rawHost, rest := splitFirstSegment(strings.TrimPrefix(escPath, "/_git/"))
		if decoded, err := url.PathUnescape(rawHost); err == nil {
			routeName, restEsc = strings.ToLower(decoded), rest
			route, ok = pol.GitRoutes[routeName]
		}
	}
	return routeKind, routeName, restEsc, route, ok
}

type sseRouteSession struct {
	gen       uint64
	signature string
	paths     map[string]struct{}
}

func sseRouteSignature(r GatewayRoute) string {
	var b strings.Builder
	b.WriteString(r.Transport)
	b.WriteByte('\x00')
	if r.TargetBase != nil {
		b.WriteString(r.TargetBase.String())
	}
	b.WriteByte('\x00')
	b.WriteString(r.MissingCredential)
	if len(r.Headers) > 0 {
		keys := make([]string, 0, len(r.Headers))
		for k := range r.Headers {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			b.WriteByte('\x00')
			b.WriteString(k)
			b.WriteByte('=')
			b.WriteString(r.Headers[k])
		}
	}
	return b.String()
}

// reconcileSSESessionsLocked preserves live SSE endpoint sessions across identical Profile re-syncs
// while evicting changed/deleted routes and bumping their generation so stale streams cannot repopulate them.
func (g *Gateway) reconcileSSESessionsLocked(policy *Policy) {
	next := make(map[string]*sseRouteSession)
	if policy != nil {
		for name, route := range policy.MCPRoutes {
			if route.Transport != "sse" || route.TargetBase == nil {
				continue
			}
			sig := sseRouteSignature(route)
			if old := g.sseSessions[name]; old != nil && old.signature == sig {
				next[name] = old
				continue
			}
			g.sseRouteGen++
			next[name] = &sseRouteSession{
				gen:       g.sseRouteGen,
				signature: sig,
				paths:     make(map[string]struct{}),
			}
		}
	}
	g.sseSessions = next
}

func (g *Gateway) currentSSERouteGen(routeName string) uint64 {
	g.mu.RLock()
	defer g.mu.RUnlock()
	if sess := g.sseSessions[routeName]; sess != nil {
		return sess.gen
	}
	return 0
}

func (g *Gateway) allowSSEEndpoint(routeName string, routeGen uint64, escapedPath string) bool {
	if routeName == "" || routeGen == 0 || escapedPath == "" || hasUnsafePathSegment(escapedPath) {
		return false
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	sess := g.sseSessions[routeName]
	if sess == nil || sess.gen != routeGen {
		return false
	}
	if len(sess.paths) >= 64 {
		sess.paths = make(map[string]struct{})
	}
	sess.paths[escapedPath] = struct{}{}
	return true
}

func (g *Gateway) isAllowedSSEEndpoint(routeName, escapedPath string) bool {
	if routeName == "" || escapedPath == "" || hasUnsafePathSegment(escapedPath) {
		return false
	}
	g.mu.RLock()
	defer g.mu.RUnlock()
	sess := g.sseSessions[routeName]
	if sess == nil {
		return false
	}
	_, ok := sess.paths[escapedPath]
	return ok
}

func hasUnsafePathSegment(escapedPath string) bool {
	for _, seg := range strings.Split(escapedPath, "/") {
		if seg == ".." {
			return true
		}
		unesc, err := url.PathUnescape(seg)
		if err != nil || unesc == ".." {
			return true
		}
	}
	return false
}

func mergeRawQuery(baseQuery, reqQuery string) string {
	switch {
	case baseQuery == "":
		return reqQuery
	case reqQuery == "":
		return baseQuery
	default:
		return baseQuery + "&" + reqQuery
	}
}

// resolveReverseTarget preserves the exact configured TargetBase path & fixed query parameters when
// restEsc is empty (no synthetic trailing slash), preserves legal path-segment escaping (e.g. %2F),
// and handles same-origin rewritten SSE MCP endpoints.
func (g *Gateway) resolveReverseTarget(routeKind, routeName string, route GatewayRoute, restEsc, reqQuery string) (url.URL, bool) {
	target := *route.TargetBase
	if routeKind == "mcp" && (restEsc == sseEndpointPrefix || strings.HasPrefix(restEsc, sseEndpointPrefix+"/")) {
		if route.Transport != "sse" {
			return url.URL{}, false
		}
		epEsc := strings.TrimPrefix(restEsc, sseEndpointPrefix)
		if epEsc == "" {
			epEsc = "/"
		}
		if !g.isAllowedSSEEndpoint(routeName, epEsc) {
			return url.URL{}, false
		}
		epPath, err := url.PathUnescape(epEsc)
		if err != nil {
			return url.URL{}, false
		}
		target.Path = epPath
		target.RawPath = epEsc
		target.RawQuery = reqQuery
		return target, true
	}
	if restEsc == "" {
		target.Path = route.TargetBase.Path
		target.RawPath = route.TargetBase.RawPath
	} else {
		joinedEsc := singleJoiningSlash(route.TargetBase.EscapedPath(), restEsc)
		joinedPath, err := url.PathUnescape(joinedEsc)
		if err != nil {
			return url.URL{}, false
		}
		target.Path = joinedPath
		target.RawPath = joinedEsc
	}
	target.RawQuery = mergeRawQuery(route.TargetBase.RawQuery, reqQuery)
	return target, true
}

func isMCPSSEStream(routeKind string, route GatewayRoute, resp *http.Response) bool {
	if routeKind != "mcp" || route.Transport != "sse" || resp.StatusCode != http.StatusOK {
		return false
	}
	ct := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Type")))
	return strings.HasPrefix(ct, "text/event-stream")
}

func canonicalHostPort(u url.URL) string {
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	if port == "" {
		switch strings.ToLower(u.Scheme) {
		case "http":
			port = "80"
		case "https":
			port = "443"
		}
	}
	return host + ":" + port
}

func sameOrigin(a, b url.URL) bool {
	return strings.EqualFold(a.Scheme, b.Scheme) && canonicalHostPort(a) == canonicalHostPort(b)
}

// rewriteMCPSSEEndpoint rewrites a same-origin MCP SSE `event: endpoint` URI under
// `/_mcp/<routeName>/__sse_endpoint<escapedPath>[?<query>]` so follow-up POST requests stay inside
// the authenticated `/_mcp/` allowlist without expanding gateway scope or losing segment escapes.
func (g *Gateway) rewriteMCPSSEEndpoint(routeName string, routeGen uint64, upstreamTarget url.URL, rawEndpoint string) (string, bool) {
	ep := strings.TrimSpace(rawEndpoint)
	if ep == "" {
		return "", false
	}
	resolved, err := upstreamTarget.Parse(ep)
	if err != nil {
		return "", false
	}
	if !sameOrigin(*resolved, upstreamTarget) {
		return "", false
	}
	escPath := resolved.EscapedPath()
	if escPath == "" {
		escPath = "/"
	}
	if !strings.HasPrefix(escPath, "/") {
		escPath = "/" + escPath
	}
	if !g.allowSSEEndpoint(routeName, routeGen, escPath) {
		return "", false
	}
	rewritten := "/_mcp/" + url.PathEscape(routeName) + sseEndpointPrefix + escPath
	if resolved.RawQuery != "" {
		rewritten += "?" + resolved.RawQuery
	}
	return rewritten, true
}

// serveMCPSSEStream handles identity or gzip-encoded MCP SSE streams, stripping Content-Encoding
// when decoded so downstream clients receive clean rewritten `event: endpoint` lines immediately.
func (g *Gateway) serveMCPSSEStream(w http.ResponseWriter, resp *http.Response, upstreamTarget url.URL, routeName string, routeGen uint64) {
	var reader io.Reader = resp.Body
	ce := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Encoding")))
	switch ce {
	case "", "identity":
	case "gzip":
		gzr, err := gzip.NewReader(resp.Body)
		if err != nil {
			http.Error(w, "invalid gzip SSE stream from upstream", http.StatusBadGateway)
			return
		}
		defer gzr.Close()
		w.Header().Del("Content-Encoding")
		reader = gzr
	default:
		http.Error(w, "unsupported SSE content-encoding: "+ce, http.StatusBadGateway)
		return
	}
	w.Header().Del("Content-Length")
	w.WriteHeader(resp.StatusCode)
	g.copyMCPSSEStream(w, reader, upstreamTarget, routeName, routeGen)
}

// copyMCPSSEStream forwards an SSE stream with immediate per-event flushing while rewriting
// same-origin `event: endpoint` URIs into the scoped `/_mcp/<name>/__sse_endpoint/...` path.
func (g *Gateway) copyMCPSSEStream(w http.ResponseWriter, body io.Reader, upstreamTarget url.URL, routeName string, routeGen uint64) {
	flusher, canFlush := w.(http.Flusher)
	if canFlush {
		flusher.Flush()
	}
	br := bufio.NewReaderSize(body, 32*1024)
	var rawBlock []string
	var eventType string
	var dataLines []string

	flushBlock := func() bool {
		if len(rawBlock) == 0 {
			return true
		}
		if eventType == "endpoint" && len(dataLines) > 0 {
			if rewritten, ok := g.rewriteMCPSSEEndpoint(routeName, routeGen, upstreamTarget, strings.Join(dataLines, "\n")); ok {
				if _, err := io.WriteString(w, "event: endpoint\ndata: "+rewritten+"\n\n"); err != nil {
					return false
				}
				if canFlush {
					flusher.Flush()
				}
				rawBlock, eventType, dataLines = rawBlock[:0], "", dataLines[:0]
				return true
			}
		}
		for _, ln := range rawBlock {
			if _, err := io.WriteString(w, ln); err != nil {
				return false
			}
		}
		if _, err := io.WriteString(w, "\n"); err != nil {
			return false
		}
		if canFlush {
			flusher.Flush()
		}
		rawBlock, eventType, dataLines = rawBlock[:0], "", dataLines[:0]
		return true
	}

	for {
		line, err := br.ReadString('\n')
		if len(line) > 0 {
			trimmed := strings.TrimRight(line, "\r\n")
			if trimmed == "" {
				if len(rawBlock) > 0 {
					if !flushBlock() {
						return
					}
				} else {
					if _, wErr := io.WriteString(w, line); wErr != nil {
						return
					}
					if canFlush {
						flusher.Flush()
					}
				}
			} else if len(rawBlock) == 0 && strings.HasPrefix(trimmed, ":") {
				if _, wErr := io.WriteString(w, line); wErr != nil {
					return
				}
				if canFlush {
					flusher.Flush()
				}
			} else {
				rawBlock = append(rawBlock, line)
				field, val, hasColon := strings.Cut(trimmed, ":")
				if hasColon {
					val = strings.TrimPrefix(val, " ")
					switch field {
					case "event":
						eventType = val
					case "data":
						dataLines = append(dataLines, val)
					}
				}
			}
		}
		if err != nil {
			if len(rawBlock) > 0 {
				_ = flushBlock()
			}
			return
		}
	}
}
