package egress

import (
	"context"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	maxBridgeConns     = 256
	bridgeHalfCloseTTL = 30 * time.Second
)

// RunUDSBridge listens on a local TCP loopback address inside a --network none container
// and forwards raw TCP streams into the host-mounted Egress Gateway Unix Domain Socket.
// Transient Accept() errors (such as EMFILE/ENFILE) back off instead of exiting container PID 1 (#58).
func RunUDSBridge(ctx context.Context, listenAddr, socketPath string) error {
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return err
	}
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	sem := make(chan struct{}, maxBridgeConns)
	for {
		c, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			log.Printf("uds-bridge accept error (backing off): %v", err)
			select {
			case <-ctx.Done():
				return nil
			case <-time.After(50 * time.Millisecond):
			}
			continue
		}
		select {
		case sem <- struct{}{}:
		default:
			_ = c.Close()
			continue
		}
		go func(client net.Conn) {
			defer func() { <-sem }()
			up, err := net.DialTimeout("unix", socketPath, 10*time.Second)
			if err != nil {
				_ = client.Close()
				return
			}
			tunnel(client, up)
		}(c)
	}
}

func tunnel(a, b net.Conn) {
	var wg sync.WaitGroup
	wg.Add(2)
	pipe := func(dst, src net.Conn) {
		defer wg.Done()
		_, _ = io.Copy(dst, src)
		if tc, ok := dst.(interface{ CloseWrite() error }); ok {
			_ = tc.CloseWrite()
		}
		// Bound how long a peer can hang in half-closed state holding FDs (#58).
		_ = dst.SetReadDeadline(time.Now().Add(bridgeHalfCloseTTL))
	}
	go pipe(a, b)
	go pipe(b, a)
	wg.Wait()
	_ = a.Close()
	_ = b.Close()
}

func (c *bufferedConn) CloseWrite() error {
	if cw, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return nil
}

func normalizeConnectTarget(raw string) string {
	target := strings.TrimSpace(raw)
	if host, port, err := net.SplitHostPort(target); err == nil {
		if port == "" {
			return net.JoinHostPort(strings.Trim(host, "[]"), "443")
		}
		return net.JoinHostPort(strings.Trim(host, "[]"), port)
	}
	return net.JoinHostPort(strings.Trim(target, "[]"), "443")
}

func (g *Gateway) handleConnect(w http.ResponseWriter, r *http.Request) {
	pol := g.currentPolicy()
	rawTarget := r.Host
	if strings.TrimSpace(rawTarget) == "" && r.URL != nil {
		rawTarget = r.URL.Host
	}
	target := normalizeConnectTarget(rawTarget)
	rule := pol.Match(target)
	if !g.allowProxyRule(w, target, rule) {
		return
	}
	upConn, err := g.dialRule(r.Context(), pol, rule, target)
	if err != nil {
		g.writeDialError(w, target, err, "dial upstream failed")
		return
	}
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		_ = upConn.Close()
		http.Error(w, "hijacking unsupported", http.StatusInternalServerError)
		return
	}
	clientConn, rw, err := hijacker.Hijack()
	if err != nil {
		_ = upConn.Close()
		return
	}
	var tunClient net.Conn = clientConn
	if rw != nil && rw.Reader != nil && rw.Reader.Buffered() > 0 {
		tunClient = &bufferedConn{Conn: clientConn, r: rw.Reader}
	}
	unregister := g.registerTunnel(pol, target, rule, clientConn, upConn)
	if unregister == nil {
		return
	}
	defer unregister()
	g.proxiedCount.Add(1)
	_, _ = clientConn.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n"))
	tunnel(tunClient, upConn)
}
