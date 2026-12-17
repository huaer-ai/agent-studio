// Package egress implements the container-external Egress Gateway (I10):
// target-based routing, upstream proxy auth injection, and zero-secret-in-container LLM/Git/MCP reverse proxy.
package egress

import (
	"encoding/base64"
	"net"
	"net/netip"
	"net/url"
	"regexp"
	"sort"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

var validGitHostRe = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$`)

// CompiledRule is a pre-parsed egress rule with resolved host-side credentials (memory-only).
type CompiledRule struct {
	Raw               proto.EgressRule
	MatchLower        string
	CIDR              *net.IPNet
	SingleIP          netip.Addr
	HasSingleIP       bool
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
		matchLower := strings.ToLower(strings.TrimSpace(rule.Match))
		cr := CompiledRule{
			Raw:        rule,
			MatchLower: matchLower,
		}
		if pfx, err := netip.ParsePrefix(matchLower); err == nil {
			if _, ipNet, cErr := net.ParseCIDR(matchLower); cErr == nil {
				cr.CIDR = ipNet
				// #51: only explicit narrow private CIDRs disable SSRF checks; 0.0.0.0/0 and ::/0 never do.
				cr.AllowPrivate = isNarrowPrivatePrefix(pfx)
			}
		} else if addr, err := netip.ParseAddr(strings.Trim(matchLower, "[]")); err == nil {
			cr.SingleIP = addr.WithZone("").Unmap()
			cr.HasSingleIP = true
			cr.AllowPrivate = true
		} else {
			cr.MatchLower = normalizeRuleMatch(matchLower)
		}
		if rule.Upstream != "" {
			if u, err := url.Parse(strings.TrimSpace(rule.Upstream)); err == nil && (strings.EqualFold(u.Scheme, "http") || strings.EqualFold(u.Scheme, "https")) && u.Host != "" && u.Hostname() != "" && u.User == nil {
				cr.UpstreamURL = u
			}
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
			clean := strings.ToLower(strings.TrimSpace(host))
			if !validGitHostRe.MatchString(clean) {
				continue
			}
			clean = strings.TrimSuffix(clean, ":443")
			u, err := url.Parse("https://" + clean)
			if err != nil || u.Host == "" {
				continue
			}
			hdrs := map[string]string{}
			if token != "" {
				hdrs["Authorization"] = "Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+token))
			}
			p.GitRoutes[clean] = GatewayRoute{TargetBase: u, Headers: hdrs, MissingCredential: missing}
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
	if host == "" {
		return nil
	}
	addr, hasAddr := netip.Addr{}, false
	if parsed, err := netip.ParseAddr(host); err == nil {
		addr = parsed.WithZone("").Unmap()
		hasAddr = true
	}
	for i := range p.Rules {
		r := &p.Rules[i]
		if matchPattern(r, host, addr, hasAddr) {
			return r
		}
	}
	return nil
}

// normalizeHostFQDN strips trailing FQDN root dots (e.g. "blocked.example." -> "blocked.example")
// while keeping dot-only strings non-empty so they never alias an empty host (#178).
func normalizeHostFQDN(host string) string {
	if host == "" {
		return ""
	}
	trimmed := strings.TrimRight(host, ".")
	if trimmed == "" {
		return host
	}
	return trimmed
}

// normalizeRuleMatch canonicalizes domain and wildcard egress rule patterns without letting
// degenerate rules such as "*." collapse into catch-all "*" (#178).
func normalizeRuleMatch(matchLower string) string {
	if matchLower == "" || matchLower == "*" {
		return matchLower
	}
	if strings.HasPrefix(matchLower, "*.") {
		suffix := strings.TrimRight(matchLower[2:], ".")
		if suffix == "" {
			return matchLower
		}
		return "*." + suffix
	}
	return normalizeHostFQDN(matchLower)
}

func extractRawHost(hostPort string) string {
	h := strings.TrimSpace(hostPort)
	if host, _, err := net.SplitHostPort(h); err == nil {
		h = host
	}
	return strings.Trim(h, "[]")
}

func extractHost(hostPort string) string {
	return normalizeHostFQDN(strings.ToLower(extractRawHost(hostPort)))
}

func matchPattern(r *CompiledRule, host string, addr netip.Addr, hasAddr bool) bool {
	if r.MatchLower == "*" {
		return true
	}
	if r.HasSingleIP && hasAddr {
		return addr == r.SingleIP
	}
	if r.CIDR != nil && hasAddr {
		return r.CIDR.Contains(addr.AsSlice())
	}
	if len(r.MatchLower) > 2 && strings.HasPrefix(r.MatchLower, "*.") {
		suffix := r.MatchLower[1:] // ".example.com"
		return strings.HasSuffix(host, suffix) && len(host) > len(suffix)
	}
	return host == r.MatchLower
}

// isIPExplicitlyDenied reports whether ip matches an explicit non-wildcard deny rule.
func (p *Policy) isIPExplicitlyDenied(ip net.IP) bool {
	if p == nil || ip == nil {
		return false
	}
	ipRule := p.Match(ip.String())
	return ipRule != nil && ipRule.Raw.Action == "deny" && ipRule.MatchLower != "*"
}

// checkUpstreamProxyTarget enforces SSRF protection before forwarding an upstream_proxy request or CONNECT tunnel.
// Private/special IP literals, IPv6 zone IDs, and localhost/*.localhost are blocked unless explicitly allowed by a narrow rule.
func (p *Policy) checkUpstreamProxyTarget(targetHostPort string) error {
	rawHost := extractRawHost(targetHostPort)
	if rawHost == "" {
		return nil
	}
	targetRule := p.Match(targetHostPort)
	if parsed, err := netip.ParseAddr(rawHost); err == nil {
		if parsed.Zone() != "" {
			return ErrSSRFBlocked
		}
		addr := parsed.Unmap()
		ip := net.IP(addr.AsSlice())
		if p.isIPExplicitlyDenied(ip) {
			if isPrivateOrSpecialIP(ip) {
				return ErrSSRFBlocked
			}
			return ErrPolicyDenied
		}
		if isPrivateOrSpecialIP(ip) {
			if targetRule == nil || targetRule.Raw.Action != "upstream_proxy" || !targetRule.AllowPrivate {
				return ErrSSRFBlocked
			}
		}
		return nil
	}
	normHost := normalizeHostFQDN(strings.ToLower(rawHost))
	if normHost == "localhost" || strings.HasSuffix(normHost, ".localhost") {
		explicitLocalhost := targetRule != nil && targetRule.Raw.Action == "upstream_proxy" && targetRule.MatchLower != "*" &&
			(targetRule.MatchLower == "localhost" || targetRule.MatchLower == normHost || strings.HasSuffix(targetRule.MatchLower, ".localhost"))
		if !explicitLocalhost || p.isIPExplicitlyDenied(net.ParseIP("127.0.0.1")) || p.isIPExplicitlyDenied(net.ParseIP("::1")) {
			return ErrSSRFBlocked
		}
	}
	return nil
}

// allowPrivateIP returns a per-IP SSRF allow predicate for direct dials to targetHostPort (#51).
// Explicit non-wildcard IP deny rules always win. Non-public IPs are allowed only when targetHostPort
// matched an explicit narrow private IP/CIDR rule (non-deny), matched an explicit "localhost" direct rule
// (for loopback IPs only), or the resolved IP itself matches an explicit narrow private "direct" rule.
// Catch-all rules (*, 0.0.0.0/0, ::/0) never disable SSRF protection.
func (p *Policy) allowPrivateIP(targetHostPort string) func(net.IP) bool {
	if p == nil {
		return func(net.IP) bool { return false }
	}
	targetRule := p.Match(targetHostPort)
	targetAllowPrivate := targetRule != nil && targetRule.Raw.Action != "deny" && targetRule.AllowPrivate
	targetAllowLoopback := targetRule != nil && targetRule.Raw.Action == "direct" && targetRule.MatchLower == "localhost"
	return func(ip net.IP) bool {
		if ip == nil {
			return false
		}
		ipRule := p.Match(ip.String())
		if ipRule != nil && ipRule.Raw.Action == "deny" && ipRule.MatchLower != "*" {
			return false
		}
		if targetAllowPrivate {
			return true
		}
		if targetAllowLoopback && ip.IsLoopback() {
			return true
		}
		return ipRule != nil && ipRule.Raw.Action == "direct" && ipRule.AllowPrivate
	}
}
