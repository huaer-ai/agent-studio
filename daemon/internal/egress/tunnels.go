package egress

import (
	"context"
	"net"
	"net/http"
	"strings"
	"time"
)

type activeTunnel struct {
	target   string
	ruleSig  string
	remoteIP net.IP
	client   net.Conn
	up       net.Conn
}

func newPolicyTransport(pol *Policy) *http.Transport {
	baseDialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	return &http.Transport{
		TLSHandshakeTimeout: 15 * time.Second,
		IdleConnTimeout:     15 * time.Second,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			return safeDialContextPolicy(ctx, baseDialer, pol, network, addr)
		},
	}
}

func ruleSignature(rule *CompiledRule) string {
	if rule == nil {
		return "<nil>"
	}
	var b strings.Builder
	b.WriteString(rule.Raw.Action)
	b.WriteByte('\x00')
	b.WriteString(rule.MatchLower)
	b.WriteByte('\x00')
	if rule.AllowPrivate {
		b.WriteByte('1')
	} else {
		b.WriteByte('0')
	}
	b.WriteByte('\x00')
	if rule.UpstreamURL != nil {
		b.WriteString(rule.UpstreamURL.String())
	}
	b.WriteByte('\x00')
	b.WriteString(rule.ProxyAuthHdr)
	b.WriteByte('\x00')
	b.WriteString(rule.MissingCredential)
	return b.String()
}

func remoteAddrIP(conn net.Conn) net.IP {
	if conn == nil {
		return nil
	}
	if ta, ok := conn.RemoteAddr().(*net.TCPAddr); ok && ta != nil {
		return ta.IP
	}
	return nil
}

func tunnelAllowedByPolicy(pol *Policy, t *activeTunnel) bool {
	if pol == nil {
		return false
	}
	rule := pol.Match(t.target)
	if rule == nil || rule.Raw.Action == "deny" || rule.Raw.Action == "llm_gateway" || rule.MissingCredential != "" {
		return false
	}
	if ruleSignature(rule) != t.ruleSig {
		return false
	}
	if rule.Raw.Action == "upstream_proxy" {
		return rule.UpstreamURL != nil && pol.checkUpstreamProxyTarget(t.target) == nil
	}
	if t.remoteIP != nil {
		if pol.isIPExplicitlyDenied(t.remoteIP) {
			return false
		}
		if isPrivateOrSpecialIP(t.remoteIP) && !pol.allowPrivateIP(t.target)(t.remoteIP) {
			return false
		}
	}
	return true
}

func (g *Gateway) registerTunnel(pol *Policy, target string, rule *CompiledRule, client, up net.Conn) func() {
	t := &activeTunnel{
		target:   target,
		ruleSig:  ruleSignature(rule),
		remoteIP: remoteAddrIP(up),
		client:   client,
		up:       up,
	}
	g.mu.Lock()
	if g.closing || (g.policy != pol && !tunnelAllowedByPolicy(g.policy, t)) {
		g.mu.Unlock()
		_ = client.Close()
		_ = up.Close()
		return nil
	}
	if g.activeTunnels == nil {
		g.activeTunnels = make(map[*activeTunnel]struct{})
	}
	g.activeTunnels[t] = struct{}{}
	g.mu.Unlock()
	return func() {
		g.mu.Lock()
		delete(g.activeTunnels, t)
		g.mu.Unlock()
	}
}

func (g *Gateway) revokeDisallowedTunnelsLocked(newPol *Policy) []*activeTunnel {
	var revoked []*activeTunnel
	for t := range g.activeTunnels {
		if !tunnelAllowedByPolicy(newPol, t) {
			delete(g.activeTunnels, t)
			revoked = append(revoked, t)
		}
	}
	return revoked
}

func (g *Gateway) closeAllTunnelsLocked() []*activeTunnel {
	if len(g.activeTunnels) == 0 {
		return nil
	}
	revoked := make([]*activeTunnel, 0, len(g.activeTunnels))
	for t := range g.activeTunnels {
		delete(g.activeTunnels, t)
		revoked = append(revoked, t)
	}
	return revoked
}

func closeTunnels(tunnels []*activeTunnel) {
	for _, t := range tunnels {
		_ = t.client.Close()
		_ = t.up.Close()
	}
}
