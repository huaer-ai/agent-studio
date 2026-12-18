package egress

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestR2TrailingDotAndLegacyInetAtonIPsBlocked(t *testing.T) {
	pol := BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{
			{Match: "169.254.169.254", Action: "deny"},
			{Match: "127.0.0.0/8", Action: "deny"},
			{Match: "93.184.216.34", Action: "deny"},
			{Match: "*", Action: "upstream_proxy", Upstream: "http://proxy.corp.invalid:8080"},
		},
	}, nil)

	// Trailing-dot private/metadata IPs and legacy inet_aton forms must match explicit IP/CIDR rules
	// and be rejected with ErrSSRFBlocked by checkUpstreamProxyTarget.
	ssrfTargets := []string{
		"169.254.169.254.:80",
		"127.0.0.1.:8080",
		"[::1].:443",
		"0xa9fea9fe:80",
		"2852039166:80",
		"169.254.43518:80",
		"127.1:8080",
		"0177.0.0.1:8080",
		"2130706433:80",
		"0:80",
		"0x7f000001:443",
	}
	for _, target := range ssrfTargets {
		if err := pol.checkUpstreamProxyTarget(target); !errors.Is(err, ErrSSRFBlocked) {
			t.Fatalf("checkUpstreamProxyTarget(%q) = %v, want ErrSSRFBlocked", target, err)
		}
	}

	// Explicit deny rules must match legacy inet_aton literals too.
	for _, target := range []string{"0xa9fea9fe:80", "2852039166:80", "169.254.43518:80", "127.1:80", "0177.0.0.1:80", "169.254.169.254.:80"} {
		rule := pol.Match(target)
		if rule == nil || rule.Raw.Action != "deny" {
			t.Fatalf("Policy.Match(%q) = %+v, want explicit deny rule", target, rule)
		}
	}

	// Trailing-dot explicitly denied public IP returns ErrPolicyDenied.
	if err := pol.checkUpstreamProxyTarget("93.184.216.34.:80"); !errors.Is(err, ErrPolicyDenied) {
		t.Fatalf("checkUpstreamProxyTarget(93.184.216.34.:80) = %v, want ErrPolicyDenied", err)
	}

	// Direct safeDialContextChecked must also reject legacy inet_aton & trailing-dot private IPs without dialing.
	dialer := &net.Dialer{Timeout: time.Second}
	for _, target := range []string{"169.254.169.254.:80", "0xa9fea9fe:80", "127.1:8080", "0177.0.0.1:80"} {
		_, err := safeDialContextPolicy(context.Background(), dialer, pol, "tcp", target)
		if !errors.Is(err, ErrSSRFBlocked) {
			t.Fatalf("safeDialContextPolicy(%q) = %v, want ErrSSRFBlocked", target, err)
		}
	}
}

func TestR2GatewayPreservesContentLengthForReverseAndHTTPProxy(t *testing.T) {
	var seenReverseCL, seenProxyCL int64
	var seenReverseTE, seenProxyTE []string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.URL.Path == "/org/repo.git/info/lfs/objects/batch" {
			seenReverseCL = r.ContentLength
			seenReverseTE = append([]string(nil), r.TransferEncoding...)
		} else {
			seenProxyCL = r.ContentLength
			seenProxyTE = append([]string(nil), r.TransferEncoding...)
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(strconv.Itoa(len(body))))
	}))
	defer upstream.Close()
	upURL, err := url.Parse(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}

	sock := filepath.Join(t.TempDir(), "egress.sock")
	gw := NewGateway(sock)
	if err := gw.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	pol := BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1", Action: "direct"}},
	}, nil)
	pol.GitRoutes["git.example"] = GatewayRoute{TargetBase: upURL, Headers: map[string]string{}}
	gw.UpdatePolicy(pol)

	udsClient := &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sock)
			},
		},
	}

	payload := []byte(`{"operation":"upload","objects":[{"oid":"abc","size":12}]}`)
	revReq, _ := http.NewRequest(http.MethodPost, "http://"+GatewayHost+"/_git/git.example/org/repo.git/info/lfs/objects/batch", bytes.NewReader(payload))
	revReq.ContentLength = int64(len(payload))
	resp1, err := udsClient.Do(revReq)
	if err != nil {
		t.Fatalf("reverse gateway request failed: %v", err)
	}
	_ = resp1.Body.Close()
	if resp1.StatusCode != http.StatusOK {
		t.Fatalf("reverse status = %d", resp1.StatusCode)
	}
	if seenReverseCL != int64(len(payload)) || len(seenReverseTE) != 0 {
		t.Fatalf("reverse gateway dropped ContentLength: got CL=%d TE=%v, want CL=%d", seenReverseCL, seenReverseTE, len(payload))
	}

	proxyClient := &http.Client{
		Transport: &http.Transport{
			Proxy: func(*http.Request) (*url.URL, error) {
				return url.Parse("http://127.0.0.1:18080")
			},
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sock)
			},
		},
	}
	fwdPayload := []byte("fixed-length-body-12345")
	fwdReq, _ := http.NewRequest(http.MethodPut, upstream.URL+"/upload", bytes.NewReader(fwdPayload))
	fwdReq.ContentLength = int64(len(fwdPayload))
	resp2, err := proxyClient.Do(fwdReq)
	if err != nil {
		t.Fatalf("http proxy request failed: %v", err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("proxy status = %d", resp2.StatusCode)
	}
	if seenProxyCL != int64(len(fwdPayload)) || len(seenProxyTE) != 0 {
		t.Fatalf("http proxy dropped ContentLength: got CL=%d TE=%v, want CL=%d", seenProxyCL, seenProxyTE, len(fwdPayload))
	}
}
