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
	"strings"
	"time"
)

func newUpstreamProxyTransport(rule *CompiledRule) *http.Transport {
	tr := &http.Transport{Proxy: http.ProxyURL(rule.UpstreamURL)}
	if rule.ProxyAuthHdr != "" {
		tr.ProxyConnectHeader = http.Header{"Proxy-Authorization": []string{rule.ProxyAuthHdr}}
	}
	return tr
}

func (g *Gateway) dialRule(ctx context.Context, pol *Policy, rule *CompiledRule, targetHostPort string) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: 15 * time.Second}
	if rule.Raw.Action == "upstream_proxy" {
		if rule.UpstreamURL == nil {
			return nil, errors.New("upstream_proxy rule missing valid upstream url")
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
	return safeDialContextWith(ctx, dialer, pol.allowPrivateIP(targetHostPort), "tcp", targetHostPort)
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
