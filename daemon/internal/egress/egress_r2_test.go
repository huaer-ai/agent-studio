package egress

import (
	"context"
	"errors"
	"net"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestUpstreamProxyFailClosedOnWildcardDNSErrorAndExtendedMetadataHosts(t *testing.T) {
	pol := BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{
			{Match: "*.corp.example", Action: "upstream_proxy", Upstream: "http://proxy.corp:3128"},
			{Match: "*", Action: "upstream_proxy", Upstream: "http://proxy.corp:3128"},
		},
	}, nil)
	orig := upstreamLookupIPAddr
	upstreamLookupIPAddr = func(_ context.Context, _ string) ([]net.IPAddr, error) {
		return nil, errors.New("dns lookup failed")
	}
	t.Cleanup(func() { upstreamLookupIPAddr = orig })

	for _, host := range []string{
		"instance-data.ec2.internal:80",
		"metadata.tencentyun.com:80",
		"metadata.packet.net:80",
		"ip6-localhost:80",
		"localhost.localdomain:80",
		"sub.corp.example:443",
	} {
		if err := pol.checkUpstreamProxyTarget(host); !errors.Is(err, ErrSSRFBlocked) {
			t.Fatalf("checkUpstreamProxyTarget(%q) = %v, want ErrSSRFBlocked", host, err)
		}
	}
	// Static check used under Gateway.mu must never call upstreamLookupIPAddr.
	called := false
	upstreamLookupIPAddr = func(_ context.Context, _ string) ([]net.IPAddr, error) {
		called = true
		return nil, nil
	}
	if err := pol.checkUpstreamProxyTargetStatic("sub.corp.example:443"); err != nil {
		t.Fatalf("unexpected static check error: %v", err)
	}
	if called {
		t.Fatal("checkUpstreamProxyTargetStatic must not perform network DNS")
	}
	if err := pol.checkUpstreamProxyTargetStatic("instance-data.ec2.internal:80"); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected static check to block instance-data.ec2.internal, got %v", err)
	}
}
