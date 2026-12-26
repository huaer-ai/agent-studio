// Package egress implements the container-external Egress Gateway (I10):
// target-based routing, upstream proxy auth injection, and zero-secret-in-container LLM/Git/MCP reverse proxy.
package egress

import (
	"context"
	"encoding/base64"
	"net"
	"net/netip"
	"net/url"
	"regexp"
	"sort"
	"strconv"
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
	API               string
}

// Policy is an immutable snapshot of routing rules and reverse-proxy routes swapped atomically on profile.sync.
type Policy struct {
	Rules       []CompiledRule
	LLMRoutes   map[string]GatewayRoute
	MCPRoutes   map[string]GatewayRoute
	GitRoutes   map[string]GatewayRoute
	ForgeRoutes map[string]ForgeRoute
}

// BuildPolicy compiles ProfileContent + resolved in-memory secrets into a Policy.
// Secrets live strictly in host RAM and are never serialized to disk or passed into containers.
func BuildPolicy(content proto.ProfileContent, secrets map[string]string) *Policy {
	p := &Policy{
		Rules:       make([]CompiledRule, 0, len(content.EgressRules)),
		LLMRoutes:   make(map[string]GatewayRoute),
		MCPRoutes:   make(map[string]GatewayRoute),
		GitRoutes:   make(map[string]GatewayRoute),
		ForgeRoutes: make(map[string]ForgeRoute),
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
			p.LLMRoutes[name] = GatewayRoute{TargetBase: u, Headers: hdrs, MissingCredential: missing, API: spec.API}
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
	buildForgeRoutes(p, content, secrets)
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
	if parsed, _, ok := parseIPLiteral(host); ok {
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

// parseLegacyIPv4Part parses one POSIX inet_aton IPv4 component (decimal, 0-octal, or 0x-hex) without signs/underscores.
func parseLegacyIPv4Part(part string) (uint64, bool) {
	if part == "" {
		return 0, false
	}
	base := 10
	digits := part
	if len(part) >= 2 && (strings.HasPrefix(part, "0x") || strings.HasPrefix(part, "0X")) {
		base = 16
		digits = part[2:]
	} else if len(part) > 1 && part[0] == '0' {
		base = 8
		digits = part[1:]
	}
	if digits == "" {
		return 0, false
	}
	for i := 0; i < len(digits); i++ {
		c := digits[i]
		valid := (c >= '0' && c <= '9')
		if base == 8 {
			valid = (c >= '0' && c <= '7')
		} else if base == 16 {
			valid = valid || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
		}
		if !valid {
			return 0, false
		}
	}
	v, err := strconv.ParseUint(digits, base, 64)
	if err != nil {
		return 0, false
	}
	return v, true
}

// parseLegacyIPv4Literal parses 1-4 part inet_aton IPv4 literals (e.g. 0xa9fea9fe, 2852039166, 127.1, 0177.0.0.1).
func parseLegacyIPv4Literal(host string) (netip.Addr, bool) {
	if host == "" || strings.ContainsAny(host, ":/[]%") {
		return netip.Addr{}, false
	}
	parts := strings.Split(host, ".")
	if len(parts) < 1 || len(parts) > 4 {
		return netip.Addr{}, false
	}
	vals := make([]uint64, len(parts))
	for i, part := range parts {
		v, ok := parseLegacyIPv4Part(part)
		if !ok {
			return netip.Addr{}, false
		}
		vals[i] = v
	}
	var ip uint64
	switch len(vals) {
	case 1:
		if vals[0] > 0xffffffff {
			return netip.Addr{}, false
		}
		ip = vals[0]
	case 2:
		if vals[0] > 0xff || vals[1] > 0xffffff {
			return netip.Addr{}, false
		}
		ip = (vals[0] << 24) | vals[1]
	case 3:
		if vals[0] > 0xff || vals[1] > 0xff || vals[2] > 0xffff {
			return netip.Addr{}, false
		}
		ip = (vals[0] << 24) | (vals[1] << 16) | vals[2]
	case 4:
		if vals[0] > 0xff || vals[1] > 0xff || vals[2] > 0xff || vals[3] > 0xff {
			return netip.Addr{}, false
		}
		ip = (vals[0] << 24) | (vals[1] << 16) | (vals[2] << 8) | vals[3]
	}
	return netip.AddrFrom4([4]byte{byte(ip >> 24), byte(ip >> 16), byte(ip >> 8), byte(ip)}), true
}

func parseIPLiteral(host string) (addr netip.Addr, legacy bool, ok bool) {
	if parsed, err := netip.ParseAddr(host); err == nil {
		return parsed, false, true
	}
	if parsed, isLegacy := parseLegacyIPv4Literal(host); isLegacy {
		return parsed, true, true
	}
	return netip.Addr{}, false, false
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
// Private/special IP literals, legacy inet_aton IPv4 literals, trailing-dot IPs, IPv6 zone IDs, and localhost/*.localhost
// are blocked unless explicitly allowed by a narrow rule.
func (p *Policy) checkUpstreamProxyTarget(targetHostPort string) error {
	return p.checkUpstreamProxyTargetContext(context.Background(), targetHostPort)
}

func (p *Policy) checkUpstreamProxyTargetContext(ctx context.Context, targetHostPort string) error {
	rawHost := extractRawHost(targetHostPort)
	if rawHost == "" {
		return nil
	}
	if strings.ContainsAny(rawHost, "%[]") {
		return ErrSSRFBlocked
	}
	targetRule := p.Match(targetHostPort)
	normHost := normalizeHostFQDN(strings.ToLower(rawHost))
	if parsed, legacy, ok := parseIPLiteral(normHost); ok {
		if legacy || parsed.Zone() != "" {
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
	if normHost == "localhost" || strings.HasSuffix(normHost, ".localhost") {
		explicitLocalhost := targetRule != nil && targetRule.Raw.Action == "upstream_proxy" && targetRule.MatchLower != "*" &&
			(targetRule.MatchLower == "localhost" || targetRule.MatchLower == normHost || strings.HasSuffix(targetRule.MatchLower, ".localhost"))
		if !explicitLocalhost || p.isIPExplicitlyDenied(net.ParseIP("127.0.0.1")) || p.isIPExplicitlyDenied(net.ParseIP("::1")) {
			return ErrSSRFBlocked
		}
		return nil
	}
	return checkUpstreamProxyHostnameDNS(ctx, p, normHost, targetRule)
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
	targetAllowLoopback := targetRule != nil && (targetRule.Raw.Action == "direct" || targetRule.Raw.Action == "llm_gateway") && targetRule.MatchLower == "localhost"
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
