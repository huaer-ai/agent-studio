package egress

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strings"
	"time"
)

// upstreamTargetTLS overrides the TLS client config used toward targets behind an upstream proxy.
// It is nil (system roots) outside tests.
var upstreamTargetTLS *tls.Config

func newUpstreamProxyTransport(rule *CompiledRule) *http.Transport {
	tr := &http.Transport{Proxy: http.ProxyURL(rule.UpstreamURL), TLSClientConfig: upstreamTargetTLS}
	if rule.ProxyAuthHdr != "" {
		tr.ProxyConnectHeader = http.Header{"Proxy-Authorization": []string{rule.ProxyAuthHdr}}
	}
	return tr
}

func (g *Gateway) dialRule(ctx context.Context, rule *CompiledRule, targetHostPort string) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: 15 * time.Second}
	if rule.Raw.Action == "upstream_proxy" {
		if rule.UpstreamURL == nil {
			return nil, errors.New("upstream_proxy rule missing valid upstream url")
		}
		proxyHost := rule.UpstreamURL.Hostname()
		proxyPort := rule.UpstreamURL.Port()
		useTLS := strings.EqualFold(rule.UpstreamURL.Scheme, "https")
		if proxyPort == "" {
			proxyPort = "80"
			if useTLS {
				proxyPort = "443"
			}
		}
		var conn net.Conn
		var err error
		if useTLS {
			// An https:// upstream proxy must be reached over TLS so the CONNECT line and its
			// Proxy-Authorization never cross the network in clear text.
			conn, err = (&tls.Dialer{NetDialer: dialer, Config: &tls.Config{ServerName: proxyHost, MinVersion: tls.VersionTLS12}}).DialContext(ctx, "tcp", net.JoinHostPort(proxyHost, proxyPort))
		} else {
			conn, err = dialer.DialContext(ctx, "tcp", net.JoinHostPort(proxyHost, proxyPort))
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
	return safeDialContext(ctx, dialer, rule.AllowPrivate, "tcp", targetHostPort)
}
