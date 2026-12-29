package syncer

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"time"
)

type allowPrivateRFC1918CtxKey struct{}

func withAllowPrivateRFC1918(ctx context.Context, allow bool) context.Context {
	if !allow {
		return ctx
	}
	return context.WithValue(ctx, allowPrivateRFC1918CtxKey{}, true)
}

func isAllowPrivateRFC1918(ctx context.Context) bool {
	if ctx == nil {
		return false
	}
	v, _ := ctx.Value(allowPrivateRFC1918CtxKey{}).(bool)
	return v
}

var blockedGitMetadataHosts = map[string]struct{}{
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

func isBlockedGitMetadataHost(h string) bool {
	if _, blocked := blockedGitMetadataHosts[h]; blocked {
		return true
	}
	return strings.HasSuffix(h, ".internal") && strings.Contains(h, "metadata")
}

func isDisallowedResolvedIP(ip net.IP, allowPrivateRFC1918 bool) bool {
	if ip == nil {
		return true
	}
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return true
	}
	addr = addr.WithZone("").Unmap()
	if allowPrivateRFC1918 {
		for _, pfx := range loopbackOrMetadataPrefixes {
			if pfx.Contains(addr) {
				return true
			}
		}
		return addr.IsLoopback() || addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr.IsUnspecified()
	}
	for _, pfx := range nonPublicPrefixes {
		if pfx.Contains(addr) {
			return true
		}
	}
	return !addr.IsGlobalUnicast()
}

// checkGitCloneHostDNS validates host literals and DNS resolution against SSRF / DNS rebinding before host-side git clone (DAEMON-SEC-05).
func checkGitCloneHostDNS(ctx context.Context, hostPort string, allowPrivateRFC1918 bool, lookup func(context.Context, string) ([]net.IPAddr, error)) error {
	h := stripHostPortNormalized(hostPort)
	if h == "" || h == "localhost" || strings.HasSuffix(h, ".localhost") || isBlockedGitMetadataHost(h) {
		return fmt.Errorf("ssrf-blocked: git clone host %q is forbidden", hostPort)
	}
	if allowPrivateRFC1918 {
		if isLoopbackOrMetadataHost(hostPort) {
			return fmt.Errorf("ssrf-blocked: git clone host %q targets loopback or metadata address", hostPort)
		}
	} else if isPrivateOrLoopbackHost(hostPort) {
		return fmt.Errorf("ssrf-blocked: git clone host %q targets private or loopback address", hostPort)
	}
	if _, err := netip.ParseAddr(h); err == nil {
		return nil
	}
	if lookup == nil {
		lookup = net.DefaultResolver.LookupIPAddr
	}
	lookupCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	addrs, err := lookup(lookupCtx, h)
	if err != nil {
		if os.Getenv("AGENT_STUDIO_UPSTREAM_PROXY_SKIP_LOCAL_DNS") == "1" {
			return nil
		}
		return fmt.Errorf("ssrf-blocked: dns lookup failed for git clone host %q: %w", h, err)
	}
	if len(addrs) == 0 {
		return fmt.Errorf("ssrf-blocked: git clone host %q resolved to no addresses", h)
	}
	for _, a := range addrs {
		if isDisallowedResolvedIP(a.IP, allowPrivateRFC1918) {
			return fmt.Errorf("ssrf-blocked: git clone host %q resolved to disallowed address", h)
		}
	}
	return nil
}

var nonPublicPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("100.100.100.200/32"),
	netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("169.254.0.0/16"),
	netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.168.0.0/16"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("224.0.0.0/4"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("::/96"),
	netip.MustParsePrefix("::/128"),
	netip.MustParsePrefix("::1/128"),
	netip.MustParsePrefix("64:ff9b::/96"),
	netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("100::/64"),
	netip.MustParsePrefix("2001::/32"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("fc00::/7"),
	netip.MustParsePrefix("fd00:ec2::254/128"),
	netip.MustParsePrefix("fe80::/10"),
	netip.MustParsePrefix("fec0::/10"),
	netip.MustParsePrefix("ff00::/8"),
}

var loopbackOrMetadataPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.100.100.200/32"),
	netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("169.254.0.0/16"),
	netip.MustParsePrefix("224.0.0.0/4"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("::/96"),
	netip.MustParsePrefix("::/128"),
	netip.MustParsePrefix("::1/128"),
	netip.MustParsePrefix("64:ff9b::/96"),
	netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("100::/64"),
	netip.MustParsePrefix("2001::/32"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("fd00:ec2::254/128"),
	netip.MustParsePrefix("fe80::/10"),
	netip.MustParsePrefix("fec0::/10"),
	netip.MustParsePrefix("ff00::/8"),
}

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
		valid := c >= '0' && c <= '9'
		if base == 8 {
			valid = c >= '0' && c <= '7'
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

func stripHostPortNormalized(hostPort string) string {
	h := strings.ToLower(strings.TrimSpace(hostPort))
	if host, _, err := net.SplitHostPort(h); err == nil {
		h = host
	}
	h = strings.Trim(h, "[]")
	return strings.TrimRight(h, ".")
}

func isPrivateOrLoopbackHost(hostPort string) bool {
	h := stripHostPortNormalized(hostPort)
	if h == "" || h == "localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	if addr, err := netip.ParseAddr(h); err == nil {
		addr = addr.WithZone("").Unmap()
		for _, pfx := range nonPublicPrefixes {
			if pfx.Contains(addr) {
				return true
			}
		}
		return !addr.IsGlobalUnicast()
	}
	// Reject all non-canonical inet_aton IPv4 literals (hex/octal/integer/shorthand).
	_, isLegacy := parseLegacyIPv4Literal(h)
	return isLegacy
}

// isLoopbackOrMetadataHost blocks localhost, loopback, link-local/metadata, multicast/reserved,
// and non-canonical inet_aton IP literals while permitting RFC1918 self-hosted GitLab hosts.
func isLoopbackOrMetadataHost(hostPort string) bool {
	h := stripHostPortNormalized(hostPort)
	if h == "" || h == "localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	if addr, err := netip.ParseAddr(h); err == nil {
		addr = addr.WithZone("").Unmap()
		for _, pfx := range loopbackOrMetadataPrefixes {
			if pfx.Contains(addr) {
				return true
			}
		}
		return addr.IsLoopback() || addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr.IsUnspecified()
	}
	_, isLegacy := parseLegacyIPv4Literal(h)
	return isLegacy
}
