// Package egress implements the container-external Egress Gateway (I10):
// target-based routing, upstream proxy auth injection, and zero-secret-in-container LLM/Git/MCP reverse proxy.
package egress

import (
	"encoding/base64"
	"net"
	"net/netip"
	"net/url"
	"sort"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

// CompiledRule is a pre-parsed egress rule with resolved host-side credentials (memory-only).
type CompiledRule struct {
	Raw               proto.EgressRule
	MatchLower        string
	CIDR              *net.IPNet
	IP                net.IP
	AllowPrivate      bool
	UpstreamURL       *url.URL
	ProxyAuthHdr      string
	MissingCredential string
}

// GatewayRoute maps a named reverse-proxy slot (_llm/<name>, _mcp/<name>, _git/<host>)
// to its real upstream base URL and host-side injected headers (never exposed inside container).
type GatewayRoute struct {
	TargetBase        *url.URL
	Headers           map[string]string
	MissingCredential string
	Transport         string
}

// Policy is an immutable snapshot of routing rules and reverse-proxy routes swapped atomically on profile.sync.
type Policy struct {
	Rules     []CompiledRule
	LLMRoutes map[string]GatewayRoute
	MCPRoutes map[string]GatewayRoute
	GitRoutes map[string]GatewayRoute
}

// BuildPolicy compiles ProfileContent + resolved in-memory secrets into a Policy.
// Secrets live strictly in host RAM and are never serialized to disk or passed into containers.
func BuildPolicy(content proto.ProfileContent, secrets map[string]string) *Policy {
	p := &Policy{
		Rules:     make([]CompiledRule, 0, len(content.EgressRules)),
		LLMRoutes: make(map[string]GatewayRoute),
		MCPRoutes: make(map[string]GatewayRoute),
		GitRoutes: make(map[string]GatewayRoute),
	}
	for _, rule := range content.EgressRules {
		cr := CompiledRule{
			Raw:        rule,
			MatchLower: strings.ToLower(strings.TrimSpace(rule.Match)),
		}
		if _, ipNet, err := net.ParseCIDR(cr.MatchLower); err == nil {
			cr.CIDR = ipNet
			cr.AllowPrivate = isNarrowNonPublicPrefix(ipNet)
		} else if ip := net.ParseIP(strings.Trim(cr.MatchLower, "[]")); ip != nil {
			cr.IP = ip
			cr.AllowPrivate = true
		}
		if rule.Upstream != "" {
			cr.UpstreamURL = parseUpstreamProxyURL(rule.Upstream)
		}
		if rule.CredentialRef != "" {
			if val := secrets[rule.CredentialRef]; val != "" {
				cr.ProxyAuthHdr = "Basic " + base64.StdEncoding.EncodeToString([]byte(val))
			} else {
				cr.MissingCredential = rule.CredentialRef
			}
		}
		p.Rules = append(p.Rules, cr)
	}

	if content.ModelConfig != nil {
		for name, spec := range content.ModelConfig.Providers {
			u, err := url.Parse(spec.BaseURL)
			if err != nil || u.Host == "" {
				continue
			}
			hdrs := make(map[string]string, len(spec.Headers)+1)
			for k, v := range spec.Headers {
				hdrs[k] = v
			}
			var missing string
			if spec.APIKeyRef != "" {
				if key := secrets[spec.APIKeyRef]; key != "" {
					switch spec.API {
					case "anthropic-messages":
						hdrs["x-api-key"] = key
					case "google-generative-ai":
						hdrs["x-goog-api-key"] = key
					default:
						hdrs["Authorization"] = "Bearer " + key
					}
				} else {
					missing = spec.APIKeyRef
				}
			}
			p.LLMRoutes[name] = GatewayRoute{TargetBase: u, Headers: hdrs, MissingCredential: missing}
		}
	}

	for name, srv := range content.MCPServers {
		if srv.Transport == "stdio" || srv.URL == "" {
			continue
		}
		u, err := url.Parse(srv.URL)
		if err != nil || u.Host == "" {
			continue
		}
		hdrs := make(map[string]string, len(srv.Headers)+len(srv.Credentials))
		for k, v := range srv.Headers {
			hdrs[k] = v
		}
		var missing string
		credKeys := make([]string, 0, len(srv.Credentials))
		for k := range srv.Credentials {
			credKeys = append(credKeys, k)
		}
		sort.Strings(credKeys)
		for _, k := range credKeys {
			ref := srv.Credentials[k]
			if ref == "" {
				continue
			}
			if val := secrets[ref]; val != "" {
				if strings.EqualFold(k, "AUTHORIZATION") {
					hdrs["Authorization"] = val
				} else {
					hdrs[k] = val
				}
			} else if missing == "" {
				missing = ref
			}
		}
		p.MCPRoutes[name] = GatewayRoute{TargetBase: u, Headers: hdrs, MissingCredential: missing, Transport: srv.Transport}
	}

	if content.Git != nil {
		tokenRef := content.Git.Credentials["token"]
		token := secrets[tokenRef]
		var missing string
		if tokenRef != "" && token == "" {
			missing = tokenRef
		}
		user := content.Git.Username
		if user == "" {
			user = "x-access-token"
		}
		for _, host := range content.Git.Hosts {
			u, err := url.Parse("https://" + host)
			if err != nil || u.Host == "" {
				continue
			}
			hdrs := map[string]string{}
			if token != "" {
				hdrs["Authorization"] = "Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+token))
			}
			p.GitRoutes[strings.ToLower(host)] = GatewayRoute{TargetBase: u, Headers: hdrs, MissingCredential: missing}
		}
	}
	return p
}

// Match returns the first matching rule for targetHostPort (e.g. "api.github.com:443"), or nil (default-deny).
func (p *Policy) Match(targetHostPort string) *CompiledRule {
	if p == nil {
		return nil
	}
	host := extractHost(targetHostPort)
	ip := net.ParseIP(host)
	for i := range p.Rules {
		r := &p.Rules[i]
		if matchPattern(r, host, ip) {
			return r
		}
	}
	return nil
}

func extractHost(hostPort string) string {
	h := strings.TrimSpace(hostPort)
	if host, _, err := net.SplitHostPort(h); err == nil {
		return strings.ToLower(strings.Trim(host, "[]"))
	}
	return strings.ToLower(strings.Trim(h, "[]"))
}

func matchPattern(r *CompiledRule, host string, ip net.IP) bool {
	if r.MatchLower == "*" {
		return true
	}
	if r.CIDR != nil {
		return ip != nil && r.CIDR.Contains(ip)
	}
	if r.IP != nil {
		// net.IP.Equal treats ::ffff:a.b.c.d and a.b.c.d as the same address, so an IPv4-mapped
		// IPv6 literal cannot slip past a single-IP deny rule.
		return ip != nil && r.IP.Equal(ip)
	}
	if strings.HasPrefix(r.MatchLower, "*.") {
		suffix := r.MatchLower[1:] // ".example.com"
		return strings.HasSuffix(host, suffix) && len(host) > len(suffix)
	}
	return host == r.MatchLower
}

// isNarrowNonPublicPrefix reports whether a CIDR rule lies wholly inside one private/special range
// (RFC1918, loopback, link-local, ULA, ...). Only such explicit rules lift the SSRF guard; a
// catch-all like 0.0.0.0/0 or ::/0 must not silently turn it off.
func isNarrowNonPublicPrefix(ipNet *net.IPNet) bool {
	addr, ok := netip.AddrFromSlice(ipNet.IP)
	if !ok {
		return false
	}
	bits, _ := ipNet.Mask.Size()
	if addr.Is4In6() {
		addr = addr.Unmap()
		bits -= 96
		if bits < 0 {
			return false
		}
	}
	pfx := netip.PrefixFrom(addr, bits)
	for _, blocked := range blockedPrefixes {
		if blocked.Bits() <= pfx.Bits() && blocked.Contains(pfx.Addr()) {
			return true
		}
	}
	return false
}

// parseUpstreamProxyURL accepts only http:// or https:// proxy URLs with a host. Anything else
// (a bare "proxy:3128", socks5://, user:pass@ in the URL) yields nil, and the gateway then fails
// closed for that rule rather than connecting directly.
func parseUpstreamProxyURL(raw string) *url.URL {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" || u.Hostname() == "" || u.User != nil {
		return nil
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
		return u
	}
	return nil
}
