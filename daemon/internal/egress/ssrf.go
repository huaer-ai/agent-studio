package egress

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"strings"
	"time"
)

// ErrSSRFBlocked is returned when a direct egress dial resolves to a private,
// loopback, link-local, metadata, or non-global address without an explicit CIDR/IP allow rule.
var ErrSSRFBlocked = errors.New("ssrf-blocked")

// ErrPolicyDenied is returned when a target or its resolved public IP matches an explicit non-wildcard deny rule.
var ErrPolicyDenied = errors.New("policy-denied")

var blockedPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),      // unspecified / this network
	netip.MustParsePrefix("10.0.0.0/8"),     // RFC1918
	netip.MustParsePrefix("100.64.0.0/10"),   // CGNAT (RFC6598)
	netip.MustParsePrefix("100.100.100.200/32"), // Alibaba Cloud IMDS
	netip.MustParsePrefix("127.0.0.0/8"),     // loopback
	netip.MustParsePrefix("169.254.0.0/16"),  // link-local & cloud metadata (169.254.169.254)
	netip.MustParsePrefix("172.16.0.0/12"),   // RFC1918
	netip.MustParsePrefix("192.0.0.0/24"),    // IETF protocol assignments
	netip.MustParsePrefix("192.168.0.0/16"),  // RFC1918
	netip.MustParsePrefix("198.18.0.0/15"),   // benchmark
	netip.MustParsePrefix("224.0.0.0/4"),     // multicast
	netip.MustParsePrefix("240.0.0.0/4"),     // reserved / broadcast
	netip.MustParsePrefix("::/96"),           // IPv4-compatible IPv6 (deprecated RFC4291)
	netip.MustParsePrefix("::/128"),          // IPv6 unspecified
	netip.MustParsePrefix("::1/128"),         // IPv6 loopback
	netip.MustParsePrefix("64:ff9b::/96"),    // IPv6 well-known NAT64 (RFC6052)
	netip.MustParsePrefix("64:ff9b:1::/48"),  // IPv6 local-use NAT64 (RFC8215)
	netip.MustParsePrefix("100::/64"),        // IPv6 discard-only (RFC6666)
	netip.MustParsePrefix("2001::/32"),       // Teredo tunneling (RFC4380)
	netip.MustParsePrefix("2001:db8::/32"),   // IPv6 documentation (RFC3849)
	netip.MustParsePrefix("2002::/16"),       // 6to4 tunneling (RFC3056)
	netip.MustParsePrefix("fc00::/7"),        // IPv6 ULA
	netip.MustParsePrefix("fd00:ec2::254/128"), // AWS IMDS IPv6
	netip.MustParsePrefix("fe80::/10"),       // IPv6 link-local
	netip.MustParsePrefix("fec0::/10"),       // deprecated site-local IPv6 (RFC3879)
	netip.MustParsePrefix("ff00::/8"),        // IPv6 multicast
}

// isNarrowPrivatePrefix reports whether pfx is a non-zero prefix wholly contained within one of the
// known private/special address ranges (so 0.0.0.0/0, ::/0, or wide public CIDRs never disable SSRF protection).
func isNarrowPrivatePrefix(pfx netip.Prefix) bool {
	if !pfx.IsValid() || pfx.Bits() <= 0 {
		return false
	}
	masked := pfx.Masked()
	addr := masked.Addr()
	if addr.Is4In6() {
		unmapped := addr.Unmap()
		bits := masked.Bits() - 96
		if bits <= 0 {
			return false
		}
		masked = netip.PrefixFrom(unmapped, bits).Masked()
		addr = masked.Addr()
	}
	for _, blocked := range blockedPrefixes {
		if blocked.Addr().Is4() == addr.Is4() && blocked.Contains(addr) && masked.Bits() >= blocked.Bits() {
			return true
		}
	}
	return false
}

// isPrivateOrSpecialIP reports whether ip is non-public (loopback, RFC1918, metadata, ULA, CGNAT, etc.).
func isPrivateOrSpecialIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return true
	}
	addr = addr.Unmap()
	for _, pfx := range blockedPrefixes {
		if pfx.Contains(addr) {
			return true
		}
	}
	return !addr.IsGlobalUnicast()
}

// safeDialContext resolves DNS upfront, rejects private/metadata IPs unless allowPrivate is set,
// and dials the validated IP directly to eliminate DNS rebinding TOCTOU.
func safeDialContext(ctx context.Context, dialer *net.Dialer, allowPrivate bool, network, addr string) (net.Conn, error) {
	return safeDialContextWith(ctx, dialer, func(net.IP) bool { return allowPrivate }, network, addr)
}

// safeDialContextWith is safeDialContext with a per-IP decision on whether a non-public address may be dialed (#51).
func safeDialContextWith(ctx context.Context, dialer *net.Dialer, allowPrivate func(net.IP) bool, network, addr string) (net.Conn, error) {
	return safeDialContextChecked(ctx, dialer, allowPrivate, nil, network, addr)
}

// safeDialContextPolicy enforces both private/special SSRF rules and explicit non-wildcard IP/CIDR deny rules on all resolved IPs.
func safeDialContextPolicy(ctx context.Context, dialer *net.Dialer, pol *Policy, network, addr string) (net.Conn, error) {
	if pol == nil {
		return safeDialContextChecked(ctx, dialer, nil, nil, network, addr)
	}
	return safeDialContextChecked(ctx, dialer, pol.allowPrivateIP(addr), pol.isIPExplicitlyDenied, network, addr)
}

func safeDialContextChecked(ctx context.Context, dialer *net.Dialer, allowPrivate, ipDenied func(net.IP) bool, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	if strings.ContainsAny(host, "%[]") {
		return nil, fmt.Errorf("%w: invalid host literal %s", ErrSSRFBlocked, host)
	}
	normHost := normalizeHostFQDN(strings.ToLower(strings.Trim(host, "[]")))
	if parsed, legacy, ok := parseIPLiteral(normHost); ok {
		if legacy {
			return nil, fmt.Errorf("%w: non-canonical ip literal %s", ErrSSRFBlocked, host)
		}
		if parsed.Zone() != "" {
			return nil, fmt.Errorf("%w: zone id not allowed in %s", ErrSSRFBlocked, host)
		}
		unmapped := parsed.Unmap()
		ip := net.IP(unmapped.AsSlice())
		if isPrivateOrSpecialIP(ip) {
			if allowPrivate == nil || !allowPrivate(ip) {
				return nil, fmt.Errorf("%w: %s", ErrSSRFBlocked, unmapped.String())
			}
		} else if ipDenied != nil && ipDenied(ip) {
			return nil, fmt.Errorf("%w: %s", ErrPolicyDenied, unmapped.String())
		}
		return dialer.DialContext(ctx, network, net.JoinHostPort(unmapped.String(), port))
	}

	resolved, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, err
	}
	if len(resolved) == 0 {
		return nil, fmt.Errorf("no IP addresses resolved for %s", host)
	}
	var dialable []net.IPAddr
	var blockedPrivate net.IP
	var blockedPublic net.IP
	allLoopback := true
	for _, r := range resolved {
		if !r.IP.IsLoopback() {
			allLoopback = false
		}
		if isPrivateOrSpecialIP(r.IP) {
			if allowPrivate != nil && allowPrivate(r.IP) {
				dialable = append(dialable, r)
			} else if blockedPrivate == nil {
				blockedPrivate = r.IP
			}
		} else if ipDenied != nil && ipDenied(r.IP) {
			if blockedPublic == nil {
				blockedPublic = r.IP
			}
		} else {
			dialable = append(dialable, r)
		}
	}
	if blockedPublic != nil {
		return nil, fmt.Errorf("%w: %s resolved to %s", ErrPolicyDenied, host, blockedPublic.String())
	}
	// Reject if zero IPs are allowed, or if any non-loopback hostname resolved to an unauthorized private IP (rebinding defense).
	if len(dialable) == 0 || (blockedPrivate != nil && !allLoopback) {
		if blockedPrivate == nil {
			blockedPrivate = resolved[0].IP
		}
		return nil, fmt.Errorf("%w: %s resolved to %s", ErrSSRFBlocked, host, blockedPrivate.String())
	}
	var lastErr error
	for _, r := range dialable {
		conn, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(r.IP.String(), port))
		if dialErr == nil {
			return conn, nil
		}
		lastErr = dialErr
	}
	return nil, lastErr
}

var blockedMetadataHosts = map[string]struct{}{
	"metadata.google.internal":     {},
	"metadata.goog":                {},
	"metadata":                     {},
	"instance-data":                {},
	"instance-data.ec2.internal":   {},
	"metadata.tencentyun.com":      {},
	"metadata.packet.net":          {},
	"metadata.platformequinix.com": {},
	"ip6-localhost":                {},
	"ip6-loopback":                 {},
	"localhost.localdomain":        {},
}

// upstreamLookupIPAddr is the DNS lookup seam for upstream_proxy SSRF checks (overridable in unit tests).
var upstreamLookupIPAddr = func(ctx context.Context, host string) ([]net.IPAddr, error) {
	return net.DefaultResolver.LookupIPAddr(ctx, host)
}

func isBlockedMetadataHost(normHost string) bool {
	if _, blocked := blockedMetadataHosts[normHost]; blocked {
		return true
	}
	return strings.HasSuffix(normHost, ".internal") && strings.Contains(normHost, "metadata")
}

// checkUpstreamProxyTargetStatic performs purely synchronous SSRF checks (no network DNS),
// safe to invoke under Gateway.mu during policy hot-reload (S2-P1-2).
func (p *Policy) checkUpstreamProxyTargetStatic(targetHostPort string) error {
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
		ip := net.IP(parsed.Unmap().AsSlice())
		if p.isIPExplicitlyDenied(ip) {
			if isPrivateOrSpecialIP(ip) {
				return ErrSSRFBlocked
			}
			return ErrPolicyDenied
		}
		if isPrivateOrSpecialIP(ip) && (targetRule == nil || targetRule.Raw.Action != "upstream_proxy" || !targetRule.AllowPrivate) {
			return ErrSSRFBlocked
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
	if isBlockedMetadataHost(normHost) {
		return ErrSSRFBlocked
	}
	return nil
}

// checkUpstreamProxyHostnameDNS guards upstream_proxy hostnames against cloud metadata
// aliases and DNS-rebound/private IP targets (S-P1-4, S2-P1-1).
func checkUpstreamProxyHostnameDNS(ctx context.Context, p *Policy, normHost string, targetRule *CompiledRule) error {
	if isBlockedMetadataHost(normHost) {
		return ErrSSRFBlocked
	}
	if ctx == nil {
		ctx = context.Background()
	}
	lookupCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	addrs, err := upstreamLookupIPAddr(lookupCtx, normHost)
	if err != nil {
		// Opt-in escape hatch for air-gapped corporate hosts where external DNS only resolves inside the upstream proxy (Ops-P2-2).
		if targetRule != nil && targetRule.Raw.Action == "upstream_proxy" &&
			(targetRule.AllowPrivate || os.Getenv("AGENT_STUDIO_UPSTREAM_PROXY_SKIP_LOCAL_DNS") == "1") {
			return nil
		}
		return ErrSSRFBlocked
	}
	for _, a := range addrs {
		ip := a.IP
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
	}
	return nil
}
