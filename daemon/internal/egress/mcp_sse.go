package egress

import (
	"bufio"
	"compress/gzip"
	"context"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// registerSSEEndpoint records an advertised endpoint path for a specific route generation.
// Duplicates never evict or fail; on capacity pressure only inactive (closed-stream) entries are
// reclaimed before refusing new paths so active live SSE sessions are NEVER bulk-revoked.
func (g *Gateway) registerSSEEndpoint(routeName string, routeGen uint64, escapedPath string, owned map[string]bool) string {
	if routeName == "" || routeGen == 0 {
		return "stale-sse-route-generation"
	}
	if escapedPath == "" || hasUnsafePathSegment(escapedPath) {
		return "unsafe-endpoint-path"
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	sess := g.sseSessions[routeName]
	if sess == nil || sess.gen != routeGen {
		return "stale-sse-route-generation"
	}
	if _, exists := sess.paths[escapedPath]; exists {
		if !owned[escapedPath] {
			sess.paths[escapedPath]++
			owned[escapedPath] = true
		}
		return ""
	}
	if len(sess.paths) >= maxSSEEndpointPaths {
		for p, refs := range sess.paths {
			if refs <= 0 {
				delete(sess.paths, p)
				break
			}
		}
		if len(sess.paths) >= maxSSEEndpointPaths {
			return "sse-endpoint-capacity-exceeded"
		}
	}
	sess.paths[escapedPath] = 1
	owned[escapedPath] = true
	return ""
}

func (g *Gateway) releaseSSEStreamPaths(routeName string, routeGen uint64, owned map[string]bool) {
	if len(owned) == 0 {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	sess := g.sseSessions[routeName]
	if sess == nil || sess.gen != routeGen {
		return
	}
	for p := range owned {
		if refs, ok := sess.paths[p]; ok && refs > 0 {
			sess.paths[p] = refs - 1
		}
	}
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

func (g *Gateway) rewriteMCPSSEEndpoint(routeName string, routeGen uint64, upstreamTarget url.URL, rawEndpoint string, owned map[string]bool) (string, string) {
	ep := strings.TrimSpace(rawEndpoint)
	if ep == "" {
		return "", "empty-endpoint"
	}
	resolved, err := upstreamTarget.Parse(ep)
	if err != nil {
		return "", "invalid-endpoint-url"
	}
	if !sameOrigin(*resolved, upstreamTarget) {
		return "", "cross-origin-endpoint"
	}
	escPath := resolved.EscapedPath()
	if escPath == "" {
		escPath = "/"
	}
	if !strings.HasPrefix(escPath, "/") {
		escPath = "/" + escPath
	}
	if reason := g.registerSSEEndpoint(routeName, routeGen, escPath, owned); reason != "" {
		return "", reason
	}
	rewritten := "/_mcp/" + url.PathEscape(routeName) + sseEndpointPrefix + "/g" + strconv.FormatUint(routeGen, 10) + escPath
	if resolved.RawQuery != "" {
		rewritten += "?" + resolved.RawQuery
	}
	return rewritten, ""
}

const (
	maxMCPSSELineBytes  = 1 * 1024 * 1024
	maxMCPSSEBlockBytes = 4 * 1024 * 1024
)

func stripSingleUTF8BOM(br *bufio.Reader) {
	b0, err := br.Peek(1)
	if err != nil || len(b0) == 0 || b0[0] != 0xEF {
		return
	}
	b3, _ := br.Peek(3)
	if len(b3) == 3 && b3[0] == 0xEF && b3[1] == 0xBB && b3[2] == 0xBF {
		_, _ = br.Discard(3)
	}
}

type sseLineReader struct {
	br        *bufio.Reader
	pendingLF bool
}

// readLine reads one SSE line delimited by \r\n, \n, or standalone \r without peeking past \r
// (preventing stream stalls when an upstream flushes a CR-terminated event and keeps the stream open).
func (sr *sseLineReader) readLine(maxBytes int) (line string, hasTerm bool, tooLarge bool, err error) {
	var buf []byte
	for {
		b, rErr := sr.br.ReadByte()
		if rErr != nil {
			return string(buf), false, false, rErr
		}
		if sr.pendingLF {
			sr.pendingLF = false
			if b == '\n' {
				continue
			}
		}
		if b == '\n' {
			return string(buf), true, false, nil
		}
		if b == '\r' {
			sr.pendingLF = true
			return string(buf), true, false, nil
		}
		if len(buf) >= maxBytes {
			return "", false, true, nil
		}
		buf = append(buf, b)
	}
}

// serveMCPSSEStream handles identity or single-gzip MCP SSE streams, validating ALL Content-Encoding
// header values and stripping Content-Encoding / Content-Length so downstream clients receive clean
// rewritten `event: endpoint` lines immediately without encoding smuggling bypasses.
func (g *Gateway) serveMCPSSEStream(w http.ResponseWriter, resp *http.Response, upstreamTarget url.URL, routeName string, routeGen uint64, sessCtx context.Context) {
	var encodings []string
	for _, raw := range resp.Header.Values("Content-Encoding") {
		for _, part := range strings.Split(raw, ",") {
			tok := strings.ToLower(strings.TrimSpace(part))
			if tok == "" || tok == "identity" {
				continue
			}
			encodings = append(encodings, tok)
		}
	}
	var reader io.Reader = resp.Body
	switch {
	case len(encodings) == 0:
		w.Header().Del("Content-Encoding")
	case len(encodings) == 1 && encodings[0] == "gzip":
		gzr, err := gzip.NewReader(resp.Body)
		if err != nil {
			w.Header().Del("Content-Encoding")
			w.Header().Del("Content-Length")
			http.Error(w, "invalid gzip SSE stream from upstream", http.StatusBadGateway)
			return
		}
		defer gzr.Close()
		w.Header().Del("Content-Encoding")
		reader = gzr
	default:
		w.Header().Del("Content-Encoding")
		w.Header().Del("Content-Length")
		http.Error(w, "unsupported SSE content-encoding: "+strings.Join(encodings, ","), http.StatusBadGateway)
		return
	}
	w.Header().Del("Content-Length")
	w.WriteHeader(resp.StatusCode)
	g.copyMCPSSEStream(w, reader, upstreamTarget, routeName, routeGen, sessCtx)
}

// copyMCPSSEStream forwards an SSE stream with immediate per-event flushing while rewriting
// same-origin `event: endpoint` URIs into `/_mcp/<name>/__sse_endpoint/g<gen><escapedPath>`.
// Failed endpoint rewrites NEVER fall through as raw upstream endpoints: they emit an explicit error event and close.
func (g *Gateway) copyMCPSSEStream(w http.ResponseWriter, body io.Reader, upstreamTarget url.URL, routeName string, routeGen uint64, sessCtx context.Context) {
	owned := make(map[string]bool)
	defer g.releaseSSEStreamPaths(routeName, routeGen, owned)

	flusher, canFlush := w.(http.Flusher)
	if canFlush {
		flusher.Flush()
	}
	br := bufio.NewReaderSize(body, 32*1024)
	stripSingleUTF8BOM(br)
	lr := &sseLineReader{br: br}
	var rawBlock []string
	var rawBlockBytes int
	var eventType string
	var dataLines []string

	emitTooLarge := func() {
		g.deniedCount.Add(1)
		_, _ = io.WriteString(w, "event: error\ndata: sse-event-too-large\n\n")
		if canFlush {
			flusher.Flush()
		}
	}

	flushBlock := func() bool {
		if len(rawBlock) == 0 {
			return true
		}
		if eventType == "endpoint" {
			rewritten, reason := g.rewriteMCPSSEEndpoint(routeName, routeGen, upstreamTarget, strings.Join(dataLines, "\n"), owned)
			if reason != "" {
				g.deniedCount.Add(1)
				_, _ = io.WriteString(w, "event: error\ndata: "+reason+"\n\n")
				if canFlush {
					flusher.Flush()
				}
				rawBlock, rawBlockBytes, eventType, dataLines = rawBlock[:0], 0, "", dataLines[:0]
				return false
			}
			if _, err := io.WriteString(w, "event: endpoint\ndata: "+rewritten+"\n\n"); err != nil {
				return false
			}
			if canFlush {
				flusher.Flush()
			}
			rawBlock, rawBlockBytes, eventType, dataLines = rawBlock[:0], 0, "", dataLines[:0]
			return true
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
		rawBlock, rawBlockBytes, eventType, dataLines = rawBlock[:0], 0, "", dataLines[:0]
		return true
	}

	for {
		line, hasTerm, tooLarge, err := lr.readLine(maxMCPSSELineBytes)
		if tooLarge {
			emitTooLarge()
			return
		}
		if line == "" {
			if hasTerm {
				if len(rawBlock) > 0 {
					if !flushBlock() {
						return
					}
				} else {
					if _, wErr := io.WriteString(w, "\n"); wErr != nil {
						return
					}
					if canFlush {
						flusher.Flush()
					}
				}
			}
		} else if len(rawBlock) == 0 && strings.HasPrefix(line, ":") {
			if _, wErr := io.WriteString(w, line+"\n"); wErr != nil {
				return
			}
			if canFlush {
				flusher.Flush()
			}
		} else {
			normLine := line + "\n"
			if rawBlockBytes+len(normLine) > maxMCPSSEBlockBytes {
				emitTooLarge()
				return
			}
			rawBlock = append(rawBlock, normLine)
			rawBlockBytes += len(normLine)
			if !strings.HasPrefix(line, ":") {
				field, val, hasColon := strings.Cut(line, ":")
				if hasColon {
					val = strings.TrimPrefix(val, " ")
				} else {
					val = ""
				}
				switch field {
				case "event":
					eventType = val
				case "data":
					dataLines = append(dataLines, val)
				}
			}
		}
		if err != nil {
			if sessCtx != nil && sessCtx.Err() != nil {
				g.deniedCount.Add(1)
				_, _ = io.WriteString(w, "event: error\ndata: stale-sse-route-generation\n\n")
				if canFlush {
					flusher.Flush()
				}
				return
			}
			if len(rawBlock) > 0 {
				_ = flushBlock()
			}
			return
		}
	}
}
