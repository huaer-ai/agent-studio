package egress

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestSanitizeDeniedHostStripsSecretsAndPaths(t *testing.T) {
	cases := map[string]string{
		"https://user:supersecret@Registry.NPMJS.org:443/pkg?token=abc#frag": "registry.npmjs.org",
		"api.github.com:443":                                                  "api.github.com",
		"pypi.org.":                                                           "pypi.org",
		"169.254.169.254:80":                                                  "169.254.169.254",
		"  ":                                                                  "",
	}
	for in, want := range cases {
		if got := sanitizeDeniedHost(in); got != want {
			t.Fatalf("sanitizeDeniedHost(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestEgressRecentDeniedCoalescingCapAndPruneOnPolicyUpdate(t *testing.T) {
	gw := NewGateway(shortUDSPath(t, "denied-log.sock"))
	if err := gw.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	// 1. Policy deny via CONNECT and HTTP proxy records sanitized host & coalesces repeated attempts.
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "*", Action: "deny"}},
	}, nil))

	for i := 0; i < 3; i++ {
		req := httptest.NewRequest(http.MethodConnect, "http://blocked.example.com:443", nil)
		req.Host = "blocked.example.com:443"
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403 on CONNECT, got %d", rec.Code)
		}
	}
	reqHTTP := httptest.NewRequest(http.MethodGet, "http://secret:tok@pypi.org/simple/?api_key=leak", nil)
	recHTTP := httptest.NewRecorder()
	gw.ServeHTTP(recHTTP, reqHTTP)
	if recHTTP.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on HTTP proxy, got %d", recHTTP.Code)
	}

	st := gw.Status()
	if st.DeniedCount != 4 {
		t.Fatalf("DeniedCount = %d, want 4", st.DeniedCount)
	}
	if len(st.RecentDenied) != 2 {
		t.Fatalf("RecentDenied len = %d, want 2 (%+v)", len(st.RecentDenied), st.RecentDenied)
	}
	if st.RecentDenied[0].Host != "pypi.org" || st.RecentDenied[0].Count != 1 || st.RecentDenied[0].Reason != "denied" {
		t.Fatalf("unexpected newest entry: %+v", st.RecentDenied[0])
	}
	if st.RecentDenied[1].Host != "blocked.example.com" || st.RecentDenied[1].Count != 3 {
		t.Fatalf("unexpected coalesced entry: %+v", st.RecentDenied[1])
	}
	for _, e := range st.RecentDenied {
		if strings.Contains(e.Host, "secret") || strings.Contains(e.Host, "leak") || strings.Contains(e.Host, "/") {
			t.Fatalf("secret/path leaked into RecentDenied host: %+v", e)
		}
	}

	// 2. SSRF block records ssrf-blocked reason and is NOT pruned by generic domain rules.
	gw.recordDenied("169.254.169.254:80", "ssrf-blocked")

	// 3. Allowing pypi.org in UpdatePolicy prunes pypi.org from RecentDenied while preserving still-denied & ssrf-blocked & monotonic DeniedCount.
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{
			{Match: "pypi.org", Action: "direct"},
			{Match: "*", Action: "deny"},
		},
	}, nil))
	stAfter := gw.Status()
	if stAfter.DeniedCount != 5 {
		t.Fatalf("DeniedCount should remain monotonic (5), got %d", stAfter.DeniedCount)
	}
	for _, e := range stAfter.RecentDenied {
		if e.Host == "pypi.org" {
			t.Fatalf("pypi.org should have been pruned after policy allow: %+v", stAfter.RecentDenied)
		}
	}
	if len(stAfter.RecentDenied) != 2 || stAfter.RecentDenied[0].Reason != "ssrf-blocked" || stAfter.RecentDenied[1].Host != "blocked.example.com" {
		t.Fatalf("unexpected RecentDenied after prune: %+v", stAfter.RecentDenied)
	}

	// 4. Bounded cap at maxRecentDenied (50).
	for i := 0; i < maxRecentDenied+15; i++ {
		gw.recordDenied(fmt.Sprintf("d%d.example.net:443", i), "denied")
	}
	stCap := gw.Status()
	if len(stCap.RecentDenied) != maxRecentDenied {
		t.Fatalf("RecentDenied cap = %d, want %d", len(stCap.RecentDenied), maxRecentDenied)
	}
	if stCap.RecentDenied[0].Host != fmt.Sprintf("d%d.example.net", maxRecentDenied+14) {
		t.Fatalf("newest entry mismatch after eviction: %+v", stCap.RecentDenied[0])
	}
}
