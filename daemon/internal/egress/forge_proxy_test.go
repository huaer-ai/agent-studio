package egress

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func tlsConfigForServers(servers ...*httptest.Server) *tls.Config {
	pool := x509.NewCertPool()
	for _, srv := range servers {
		pool.AddCert(srv.Certificate())
	}
	return &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
}

func TestForgePathAndQueryAllowlist(t *testing.T) {
	valid := []struct {
		provider string
		path     string
		query    string
		isLogs   bool
	}{
		{"github", "/repos/org/repo/pulls", "state=open&head=org:task/a", false},
		{"github", "/repos/org/repo/pulls/250", "", false},
		{"github", "/repos/org/repo/pulls/250/reviews", "per_page=50", false},
		{"github", "/repos/org/repo/pulls/250/comments", "", false},
		{"github", "/repos/org/repo/issues/250/comments", "", false},
		{"github", "/repos/org/repo/commits/deadbeef1234/check-runs", "", false},
		{"github", "/repos/org/repo/commits/deadbeef1234/status", "", false},
		{"github", "/repos/org/repo/actions/jobs/999/logs", "", true},
		{"gitlab", "/api/v4/projects/team%2Fsub%2Fapp/merge_requests", "state=opened&source_branch=task/a", false},
		{"gitlab", "/api/v4/projects/team%2Fapp/merge_requests/12/discussions", "", false},
		{"gitlab", "/api/v4/projects/team%2Fapp/pipelines/42/jobs", "", false},
		{"gitlab", "/api/v4/projects/team%2Fapp/jobs/77/trace", "", true},
	}
	for _, tc := range valid {
		_, _, isLogs, err := validateForgePath(tc.provider, tc.path, tc.query)
		if err != nil || isLogs != tc.isLogs {
			t.Fatalf("validateForgePath(%s, %s) = (isLogs=%v, err=%v), want (isLogs=%v, nil)", tc.provider, tc.path, isLogs, err, tc.isLogs)
		}
	}

	blocked := []struct {
		provider string
		path     string
		query    string
	}{
		{"github", "/user", ""},
		{"github", "/repos/org/repo/pulls/1/merge", ""},
		{"github", "/repos/org/repo/pulls/../secrets", ""},
		{"github", "/repos/org/repo/pulls/%2e%2e/secrets", ""},
		{"github", "/repos/org%2Frepo/pulls", ""},
		{"github", "/repos/org/repo/pulls", "evil_key=1"},
		{"gitlab", "/api/v4/projects/team%252Fapp/merge_requests", ""},
		{"gitlab", "/api/v4/projects/team%2Fapp/merge_requests/1/merge", ""},
		{"gitlab", "/api/v4/users", ""},
	}
	for _, tc := range blocked {
		if _, _, _, err := validateForgePath(tc.provider, tc.path, tc.query); !errors.Is(err, ErrForgePathForbidden) {
			t.Fatalf("expected ErrForgePathForbidden for (%s, %s, %s), got %v", tc.provider, tc.path, tc.query, err)
		}
	}
}

func TestForgeRequestGitHubETagAndLogRedirectStripsAuth(t *testing.T) {
	var blobSawAuth string
	var apiSawAuth string
	blobSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		blobSawAuth = r.Header.Get("Authorization")
		// Emit 4096 bytes ending with a distinctive failure line to test tail-anchored ring truncation.
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte(strings.Repeat("prefix-noise\n", 300) + "FINAL_ASSERTION_FAILURE\n"))
	}))
	defer blobSrv.Close()

	apiSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		apiSawAuth = r.Header.Get("Authorization")
		switch r.URL.Path {
		case "/repos/org/repo/pulls/42":
			w.Header().Set("ETag", `"etag-v1"`)
			w.Header().Set("X-RateLimit-Remaining", "4999")
			if r.Header.Get("If-None-Match") == `"etag-v1"` {
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"number":42,"state":"open"}`))
		case "/repos/org/repo/actions/jobs/88/logs":
			http.Redirect(w, r, blobSrv.URL+"/job88.log?sig=abc", http.StatusFound)
		case "/repos/org/repo/pulls/99":
			// Non-log endpoint cross-host redirect MUST be blocked.
			http.Redirect(w, r, blobSrv.URL+"/steal", http.StatusFound)
		default:
			http.NotFound(w, r)
		}
	}))
	defer apiSrv.Close()

	apiURL, _ := url.Parse(apiSrv.URL)
	blobURL, _ := url.Parse(blobSrv.URL)

	gw := NewGateway(filepath.Join(t.TempDir(), "egress.sock"))
	defer setForgeTLSConfigForTest(gw, tlsConfigForServers(apiSrv, blobSrv))()

	pol := BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{
			{Match: apiURL.Hostname(), Action: "direct"},
			{Match: blobURL.Hostname(), Action: "direct"},
		},
		Forge: &proto.ForgeConfig{
			Hosts: map[string]proto.ForgeHostSpec{
				"github.com": {
					Provider: "github",
					APIBase:  apiSrv.URL,
					TokenRef: "AGENT_STUDIO_GH_RO",
				},
			},
		},
	}, map[string]string{"AGENT_STUDIO_GH_RO": "ghp_super_secret"})
	gw.UpdatePolicy(pol)

	// 1) Normal GET succeeds, injects Bearer auth, and returns ETag & rate-limit headers.
	res, err := gw.ForgeRequest(context.Background(), proto.ForgeRequestParams{
		Provider: "github",
		Host:     "github.com",
		Path:     "/repos/org/repo/pulls/42",
	})
	if err != nil {
		t.Fatalf("ForgeRequest PR failed: %v", err)
	}
	if res.Status != 200 || res.ETag != `"etag-v1"` || res.RateLimitRemaining != "4999" || !strings.Contains(res.Body, `"number":42`) {
		t.Fatalf("unexpected PR result: %+v", res)
	}
	if apiSawAuth != "Bearer ghp_super_secret" {
		t.Fatalf("expected Bearer auth on API host, got %q", apiSawAuth)
	}

	// 2) Conditional If-None-Match returns 304 cleanly (not misclassified as redirect).
	res304, err := gw.ForgeRequest(context.Background(), proto.ForgeRequestParams{
		Provider:    "github",
		Host:        "github.com",
		Path:        "/repos/org/repo/pulls/42",
		IfNoneMatch: `"etag-v1"`,
	})
	if err != nil || res304.Status != http.StatusNotModified || res304.Body != "" {
		t.Fatalf("expected clean 304, got (%+v, %v)", res304, err)
	}

	// 3) Actions job log 302 redirect strips Authorization on cross-host hop and preserves tail bytes.
	logRes, err := gw.ForgeRequest(context.Background(), proto.ForgeRequestParams{
		Provider: "github",
		Host:     "github.com",
		Path:     "/repos/org/repo/actions/jobs/88/logs",
		MaxBytes: 1024,
	})
	if err != nil {
		t.Fatalf("ForgeRequest logs failed: %v", err)
	}
	if blobSawAuth != "" {
		t.Fatalf("SECURITY FAILURE: Authorization header leaked to cross-host redirect: %q", blobSawAuth)
	}
	if !logRes.Redirected || !logRes.Truncated || !strings.Contains(logRes.Body, "FINAL_ASSERTION_FAILURE") {
		t.Fatalf("expected tail-anchored truncated log with FINAL_ASSERTION_FAILURE, got len=%d truncated=%v redirected=%v body=%q", len(logRes.Body), logRes.Truncated, logRes.Redirected, logRes.Body)
	}

	// 4) Non-log endpoint cross-host redirect is blocked.
	if _, err := gw.ForgeRequest(context.Background(), proto.ForgeRequestParams{
		Provider: "github",
		Host:     "github.com",
		Path:     "/repos/org/repo/pulls/99",
	}); !errors.Is(err, ErrForgeRedirectBlocked) {
		t.Fatalf("expected ErrForgeRedirectBlocked on non-log redirect, got %v", err)
	}

	// 5) Write methods (POST/DELETE) are strictly rejected.
	if _, err := gw.ForgeRequest(context.Background(), proto.ForgeRequestParams{
		Provider: "github",
		Host:     "github.com",
		Method:   "POST",
		Path:     "/repos/org/repo/pulls/42",
	}); !errors.Is(err, ErrForgeMethodForbidden) {
		t.Fatalf("expected ErrForgeMethodForbidden for POST, got %v", err)
	}

	// 6) Container-facing ServeHTTP MUST NOT expose /_forge/ routes (I10).
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "http://agent-studio.egress.internal/_forge/github.com/repos/org/repo/pulls/42", nil)
	gw.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for container /_forge/ request, got %d", rec.Code)
	}
}

func TestForgeRequestEnforcesHostAllowlistMissingCredAndGitLabEncodedProject(t *testing.T) {
	var glToken, glRawPath string
	glSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		glToken = r.Header.Get("PRIVATE-TOKEN")
		glRawPath = r.URL.EscapedPath()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[{"iid":7}]`))
	}))
	defer glSrv.Close()
	glURL, _ := url.Parse(glSrv.URL)

	gw := NewGateway(filepath.Join(t.TempDir(), "egress.sock"))
	defer setForgeTLSConfigForTest(gw, tlsConfigForServers(glSrv))()

	// Missing credential fails closed.
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: glURL.Hostname(), Action: "direct"}},
		Forge: &proto.ForgeConfig{
			Hosts: map[string]proto.ForgeHostSpec{
				"gitlab.corp.local": {Provider: "gitlab", APIBase: glSrv.URL, TokenRef: "AGENT_STUDIO_GL_RO"},
			},
		},
	}, map[string]string{}))

	if _, err := gw.ForgeRequest(context.Background(), proto.ForgeRequestParams{
		Provider: "gitlab", Host: "gitlab.corp.local", Path: "/api/v4/projects/group%2Frepo/merge_requests",
	}); !errors.Is(err, ErrForgeCredentialMissing) {
		t.Fatalf("expected ErrForgeCredentialMissing, got %v", err)
	}

	// Unlisted host fails closed.
	if _, err := gw.ForgeRequest(context.Background(), proto.ForgeRequestParams{
		Provider: "github", Host: "evil.example.com", Path: "/repos/a/b/pulls",
	}); !errors.Is(err, ErrForgeHostForbidden) {
		t.Fatalf("expected ErrForgeHostForbidden, got %v", err)
	}

	// Valid GitLab request preserves %2F subgroup encoding and injects PRIVATE-TOKEN.
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: glURL.Hostname(), Action: "direct"}},
		Forge: &proto.ForgeConfig{
			Hosts: map[string]proto.ForgeHostSpec{
				"gitlab.corp.local": {Provider: "gitlab", APIBase: glSrv.URL, TokenRef: "AGENT_STUDIO_GL_RO"},
			},
		},
	}, map[string]string{"AGENT_STUDIO_GL_RO": "glpat_readonly_123"}))

	res, err := gw.ForgeRequest(context.Background(), proto.ForgeRequestParams{
		Provider: "gitlab",
		Host:     "gitlab.corp.local",
		Path:     "/api/v4/projects/group%2Fsub%2Frepo/merge_requests",
		Query:    "state=opened",
	})
	if err != nil {
		t.Fatalf("GitLab ForgeRequest failed: %v", err)
	}
	if res.Status != 200 || glToken != "glpat_readonly_123" || glRawPath != "/api/v4/projects/group%2Fsub%2Frepo/merge_requests" {
		t.Fatalf("unexpected GitLab result: res=%+v token=%q rawPath=%q", res, glToken, glRawPath)
	}

	// Egress deny blocks even configured forge host.
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: glURL.Hostname(), Action: "deny"}},
		Forge: &proto.ForgeConfig{
			Hosts: map[string]proto.ForgeHostSpec{
				"gitlab.corp.local": {Provider: "gitlab", APIBase: glSrv.URL, TokenRef: "AGENT_STUDIO_GL_RO"},
			},
		},
	}, map[string]string{"AGENT_STUDIO_GL_RO": "glpat_readonly_123"}))

	if _, err := gw.ForgeRequest(context.Background(), proto.ForgeRequestParams{
		Provider: "gitlab", Host: "gitlab.corp.local", Path: "/api/v4/projects/group%2Frepo/merge_requests",
	}); !errors.Is(err, ErrForgeEgressDenied) {
		t.Fatalf("expected ErrForgeEgressDenied, got %v", err)
	}
}
