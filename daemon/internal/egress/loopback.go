package egress

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"io"
	"net"
	"net/http"
	"strings"
	"time"
)

func (g *Gateway) startLoopback() error {
	var raw [24]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return err
	}
	token := "as-host-" + hex.EncodeToString(raw[:])
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	srv := &http.Server{
		Handler:           http.HandlerFunc(g.serveLoopback),
		ReadHeaderTimeout: 30 * time.Second,
	}
	g.mu.Lock()
	g.loopbackAddr = "http://" + ln.Addr().String()
	g.loopbackToken = token
	g.loopbackSrv = srv
	g.mu.Unlock()
	go func() { _ = srv.Serve(ln) }()
	return nil
}

func (g *Gateway) closeLoopback(ctx context.Context) {
	g.mu.Lock()
	srv := g.loopbackSrv
	g.loopbackSrv = nil
	g.loopbackAddr = ""
	g.loopbackToken = ""
	g.mu.Unlock()
	if srv != nil {
		if err := srv.Shutdown(ctx); err != nil {
			_ = srv.Close()
		}
	}
}

// HostLoopback returns the daemon-private loopback gateway URL and per-process token for bare-host AgentRuns.
func (g *Gateway) HostLoopback() (baseURL, token string) {
	g.mu.RLock()
	defer g.mu.RUnlock()
	return g.loopbackAddr, g.loopbackToken
}

func (g *Gateway) serveLoopback(w http.ResponseWriter, r *http.Request) {
	g.mu.RLock()
	want := g.loopbackToken
	g.mu.RUnlock()
	if want == "" || !matchLoopbackToken(r, want) {
		g.deniedCount.Add(1)
		http.Error(w, "unauthorized host gateway request", http.StatusUnauthorized)
		return
	}
	if !strings.HasPrefix(r.URL.Path, "/_llm/") && !strings.HasPrefix(r.URL.Path, "/_mcp/") {
		g.deniedCount.Add(1)
		http.Error(w, "loopback gateway serves /_llm/ and /_mcp/ routes only", http.StatusForbidden)
		return
	}
	// Strip loopback query key if present before forwarding upstream.
	if q := r.URL.Query(); q.Has("key") && subtle.ConstantTimeCompare([]byte(q.Get("key")), []byte(want)) == 1 {
		q.Del("key")
		r.URL.RawQuery = q.Encode()
	}
	g.handleReverseGateway(w, r)
}

func matchLoopbackToken(r *http.Request, want string) bool {
	auth := r.Header.Get("Authorization")
	bearer := ""
	if strings.HasPrefix(auth, "Bearer ") {
		bearer = strings.TrimPrefix(auth, "Bearer ")
	}
	for _, c := range []string{
		r.Header.Get("x-api-key"),
		r.Header.Get("x-goog-api-key"),
		bearer,
		r.URL.Query().Get("key"),
	} {
		if c != "" && subtle.ConstantTimeCompare([]byte(c), []byte(want)) == 1 {
			return true
		}
	}
	return false
}

// copyStreamingResponse flushes response headers immediately and flushes each body chunk as it
// arrives so long-lived SSE MCP connections and streaming LLM responses never stall waiting to fill a buffer.
func copyStreamingResponse(w http.ResponseWriter, body io.Reader) {
	flusher, canFlush := w.(http.Flusher)
	if canFlush {
		flusher.Flush()
	}
	buf := make([]byte, 32*1024)
	for {
		n, err := body.Read(buf)
		if n > 0 {
			if _, wErr := w.Write(buf[:n]); wErr != nil {
				return
			}
			if canFlush {
				flusher.Flush()
			}
		}
		if err != nil {
			return
		}
	}
}
