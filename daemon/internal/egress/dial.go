package egress

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

func removeSocketIfSame(path string, ownInfo os.FileInfo) {
	if ownInfo == nil {
		return
	}
	if curInfo, err := os.Lstat(path); err == nil && os.SameFile(ownInfo, curInfo) {
		_ = os.Remove(path)
	}
}

func newUpstreamProxyTransport(rule *CompiledRule) *http.Transport {
	dialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	tr := &http.Transport{
		Proxy:               http.ProxyURL(rule.UpstreamURL),
		DialContext:         dialer.DialContext,
		TLSHandshakeTimeout: 15 * time.Second,
		IdleConnTimeout:     15 * time.Second,
	}
	if rule.ProxyAuthHdr != "" {
		tr.ProxyConnectHeader = http.Header{"Proxy-Authorization": []string{rule.ProxyAuthHdr}}
	}
	return tr
}

func buildUpstreamTransports(policy *Policy) map[*CompiledRule]*http.Transport {
	if policy == nil || len(policy.Rules) == 0 {
		return nil
	}
	var out map[*CompiledRule]*http.Transport
	for i := range policy.Rules {
		r := &policy.Rules[i]
		if r.Raw.Action == "upstream_proxy" && r.UpstreamURL != nil {
			if out == nil {
				out = make(map[*CompiledRule]*http.Transport)
			}
			out[r] = newUpstreamProxyTransport(r)
		}
	}
	return out
}

func closeUpstreamTransports(trs map[*CompiledRule]*http.Transport) {
	for _, tr := range trs {
		if tr != nil {
			tr.CloseIdleConnections()
		}
	}
}

func (g *Gateway) upstreamTransportFor(rule *CompiledRule) (*http.Transport, bool) {
	if rule == nil {
		return nil, false
	}
	g.mu.RLock()
	tr := g.upstreamTransports[rule]
	g.mu.RUnlock()
	if tr != nil {
		return tr, false
	}
	return newUpstreamProxyTransport(rule), true
}

type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) {
	return c.r.Read(p)
}

func (g *Gateway) dialRule(ctx context.Context, pol *Policy, rule *CompiledRule, targetHostPort string) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: 15 * time.Second}
	if rule.Raw.Action == "upstream_proxy" {
		if rule.UpstreamURL == nil {
			return nil, errors.New("upstream_proxy rule missing valid upstream url")
		}
		if err := pol.checkUpstreamProxyTargetContext(ctx, targetHostPort); err != nil {
			return nil, err
		}
		proxyAddr := rule.UpstreamURL.Host
		isHTTPSProxy := strings.EqualFold(rule.UpstreamURL.Scheme, "https")
		if _, _, splitErr := net.SplitHostPort(proxyAddr); splitErr != nil {
			if isHTTPSProxy {
				proxyAddr = net.JoinHostPort(strings.Trim(proxyAddr, "[]"), "443")
			} else {
				proxyAddr = net.JoinHostPort(strings.Trim(proxyAddr, "[]"), "80")
			}
		}
		var conn net.Conn
		var err error
		if isHTTPSProxy {
			conn, err = (&tls.Dialer{
				NetDialer: dialer,
				Config:    &tls.Config{ServerName: rule.UpstreamURL.Hostname(), MinVersion: tls.VersionTLS12},
			}).DialContext(ctx, "tcp", proxyAddr)
		} else {
			conn, err = dialer.DialContext(ctx, "tcp", proxyAddr)
		}
		if err != nil {
			return nil, err
		}
		deadline := time.Now().Add(15 * time.Second)
		if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
			deadline = ctxDeadline
		}
		_ = conn.SetDeadline(deadline)
		stopCancel := context.AfterFunc(ctx, func() { _ = conn.SetDeadline(time.Now()) })
		req := fmt.Sprintf("CONNECT %s HTTP/1.1\r\nHost: %s\r\n", targetHostPort, targetHostPort)
		if rule.ProxyAuthHdr != "" {
			req += fmt.Sprintf("Proxy-Authorization: %s\r\n", rule.ProxyAuthHdr)
		}
		req += "\r\n"
		if _, err := conn.Write([]byte(req)); err != nil {
			stopCancel()
			_ = conn.Close()
			return nil, err
		}
		br := bufio.NewReader(conn)
		resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
		stopCancel()
		if err != nil {
			_ = conn.Close()
			return nil, err
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			_ = conn.Close()
			return nil, fmt.Errorf("upstream proxy CONNECT rejected with status %d", resp.StatusCode)
		}
		if ctx.Err() != nil {
			_ = conn.Close()
			return nil, ctx.Err()
		}
		_ = conn.SetDeadline(time.Time{})
		if br.Buffered() > 0 {
			return &bufferedConn{Conn: conn, r: br}, nil
		}
		return conn, nil
	}
	return safeDialContextPolicy(ctx, dialer, pol, "tcp", targetHostPort)
}

var standardHopByHopHeaders = []string{
	"Connection",
	"Keep-Alive",
	"Proxy-Connection",
	"Proxy-Authenticate",
	"Proxy-Authorization",
	"TE",
	"Trailer",
	"Transfer-Encoding",
	"Upgrade",
}

// removeHopByHopHeaders strips RFC 9110 §7.6.1 Connection-nominated and standard hop-by-hop headers.
func removeHopByHopHeaders(h http.Header) {
	if h == nil {
		return
	}
	for _, raw := range h.Values("Connection") {
		for _, tok := range strings.Split(raw, ",") {
			if name := strings.TrimSpace(tok); name != "" {
				h.Del(name)
			}
		}
	}
	for _, name := range standardHopByHopHeaders {
		h.Del(name)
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
