package syncer

import "testing"

func TestR3NetGuardBlocksIPv6NAT64DiscardAndIPv4Compatible(t *testing.T) {
	blockedAll := []string{
		"[64:ff9b::169.254.169.254]:443",
		"64:ff9b::127.0.0.1",
		"[64:ff9b:1::10.0.0.1]:8443",
		"64:ff9b:1::1",
		"[100::1]:443",
		"100::",
		"[::127.0.0.1]:443",
		"::169.254.169.254",
	}
	for _, host := range blockedAll {
		if !isPrivateOrLoopbackHost(host) {
			t.Fatalf("isPrivateOrLoopbackHost(%q) = false, want true", host)
		}
		if !isLoopbackOrMetadataHost(host) {
			t.Fatalf("isLoopbackOrMetadataHost(%q) = false, want true", host)
		}
	}

	// Self-hosted RFC1918/ULA GitLab remains allowed by isLoopbackOrMetadataHost but blocked by isPrivateOrLoopbackHost.
	for _, corp := range []string{"10.1.2.3:8443", "[fc00::1]:443"} {
		if !isPrivateOrLoopbackHost(corp) {
			t.Fatalf("isPrivateOrLoopbackHost(%q) = false, want true", corp)
		}
		if isLoopbackOrMetadataHost(corp) {
			t.Fatalf("isLoopbackOrMetadataHost(%q) = true, want false for RFC1918/ULA", corp)
		}
	}

	// Public IPv6 addresses remain permitted by both guards.
	if isPrivateOrLoopbackHost("[2001:4860:4860::8888]:443") || isLoopbackOrMetadataHost("[2001:4860:4860::8888]:443") {
		t.Fatal("public IPv6 address must not be blocked by net_guard")
	}
}
