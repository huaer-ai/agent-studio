package egress

import (
	"bufio"
	"io"
	"net/http"
	"net/url"
	"strings"
)

const sseEndpointPrefix = "/__sse_endpoint"

func (g *Gateway) allowSSEEndpoint(routeName, epPath string) {
	if routeName == "" || epPath == "" || hasDotDotSegment(epPath) {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.sseEndpoints == nil {
		g.sseEndpoints = make(map[string]map[string]struct{})
	}
	set := g.sseEndpoints[routeName]
	if set == nil {
		set = make(map[string]struct{})
		g.sseEndpoints[routeName] = set
	}
	if len(set) >= 64 {
		// Prevent unbounded growth from pathological streams while preserving recent paths.
		set = make(map[string]struct{})
		g.sseEndpoints[routeName] = set
	}
	set[epPath] = struct{}{}
}

func (g *Gateway) isAllowedSSEEndpoint(routeName, epPath string) bool {
	if routeName == "" || epPath == "" || hasDotDotSegment(epPath) {
		return false
	}
	g.mu.RLock()
	defer g.mu.RUnlock()
	_, ok := g.sseEndpoints[routeName][epPath]
	return ok
}

func hasDotDotSegment(p string) bool {
	for _, seg := range strings.Split(p, "/") {
		if seg == ".." {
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
// restPath is empty (no synthetic trailing slash), and handles same-origin rewritten SSE MCP endpoints.
func (g *Gateway) resolveReverseTarget(routeKind, routeName string, route GatewayRoute, restPath, reqQuery string) (url.URL, bool) {
	target := *route.TargetBase
	if routeKind == "mcp" && (restPath == sseEndpointPrefix || strings.HasPrefix(restPath, sseEndpointPrefix+"/")) {
		if route.Transport != "sse" {
			return url.URL{}, false
		}
		epPath := strings.TrimPrefix(restPath, sseEndpointPrefix)
		if epPath == "" {
			epPath = "/"
		}
		if !g.isAllowedSSEEndpoint(routeName, epPath) {
			return url.URL{}, false
		}
		target.Path = epPath
		target.RawPath = ""
		target.RawQuery = reqQuery
		return target, true
	}
	if restPath == "" {
		target.Path = route.TargetBase.Path
	} else {
		target.Path = singleJoiningSlash(route.TargetBase.Path, restPath)
		target.RawPath = ""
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
// `/_mcp/<routeName>/__sse_endpoint<path>[?<query>]` so follow-up POST requests stay inside
// the authenticated `/_mcp/` allowlist without expanding gateway scope.
func (g *Gateway) rewriteMCPSSEEndpoint(routeName string, upstreamTarget url.URL, rawEndpoint string) (string, bool) {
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
	epPath := resolved.Path
	if epPath == "" {
		epPath = "/"
	}
	if !strings.HasPrefix(epPath, "/") || hasDotDotSegment(epPath) {
		return "", false
	}
	g.allowSSEEndpoint(routeName, epPath)
	escPath := resolved.EscapedPath()
	if escPath == "" {
		escPath = "/"
	}
	if !strings.HasPrefix(escPath, "/") {
		escPath = "/" + escPath
	}
	rewritten := "/_mcp/" + url.PathEscape(routeName) + sseEndpointPrefix + escPath
	if resolved.RawQuery != "" {
		rewritten += "?" + resolved.RawQuery
	}
	return rewritten, true
}

// copyMCPSSEStream forwards an SSE stream with immediate per-event flushing while rewriting
// same-origin `event: endpoint` URIs into the scoped `/_mcp/<name>/__sse_endpoint/...` path.
func (g *Gateway) copyMCPSSEStream(w http.ResponseWriter, body io.Reader, upstreamTarget url.URL, routeName string) {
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
			if rewritten, ok := g.rewriteMCPSSEEndpoint(routeName, upstreamTarget, strings.Join(dataLines, "\n")); ok {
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
				// Forward SSE heartbeat/comments immediately without waiting for a blank line.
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
