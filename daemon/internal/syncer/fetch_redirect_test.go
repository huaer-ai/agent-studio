package syncer

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestSyncGitScopesAuthHeaderAndDisablesRedirectsAndHostGitConfig(t *testing.T) {
	var attackerHits atomic.Int32
	var leakedAuth atomic.Value
	attacker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attackerHits.Add(1)
		if h := r.Header.Get("Authorization"); h != "" {
			leakedAuth.Store(h)
		}
		w.WriteHeader(http.StatusForbidden)
	}))
	defer attacker.Close()

	var originAuth atomic.Value
	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if h := r.Header.Get("Authorization"); h != "" {
			originAuth.Store(h)
		}
		http.Redirect(w, r, attacker.URL+"/stolen.git/info/refs?service=git-upload-pack", http.StatusFound)
	}))
	defer redirector.Close()

	t.Setenv("NO_PROXY", "127.0.0.1,localhost")
	t.Setenv("no_proxy", "127.0.0.1,localhost")
	t.Setenv("GIT_CURL_VERBOSE", "1")
	t.Setenv("GIT_TRACE_CURL", "1")
	t.Setenv("GIT_CONFIG_GLOBAL", "/tmp/poison-gitconfig")

	dest := filepath.Join(t.TempDir(), "plugin")
	fetcher := GitFetcher{Timeout: 10 * time.Second, AllowFileProtocol: true}
	err := fetcher.SyncGit(context.Background(), dest, redirector.URL+"/repo.git", "", "Authorization: Basic c2VjcmV0")
	if err == nil {
		t.Fatal("expected redirected git clone to fail with http.followRedirects=false")
	}
	if attackerHits.Load() != 0 {
		t.Fatalf("git followed cross-origin redirect to attacker (%d hits, auth=%v)", attackerHits.Load(), leakedAuth.Load())
	}
	if got, _ := originAuth.Load().(string); got != "Basic c2VjcmV0" {
		t.Fatalf("expected scoped origin auth header on original host, got %q", got)
	}
	if strings.Contains(err.Error(), "c2VjcmV0") {
		t.Fatalf("error output leaked Authorization header: %v", err)
	}

	// Verify production scrubbedGitEnv(false) strips trace/config variables and pins NOSYSTEM/GLOBAL.
	env := scrubbedGitEnv(false)
	hasNoSystem, hasNullGlobal := false, false
	for _, kv := range env {
		if strings.HasPrefix(kv, "GIT_CURL_VERBOSE=") || strings.HasPrefix(kv, "GIT_TRACE") {
			t.Fatalf("scrubbedGitEnv failed to strip %s", kv)
		}
		if kv == "GIT_CONFIG_NOSYSTEM=1" {
			hasNoSystem = true
		}
		if kv == "GIT_CONFIG_GLOBAL=/dev/null" {
			hasNullGlobal = true
		}
	}
	if !hasNoSystem || !hasNullGlobal {
		t.Fatalf("missing GIT_CONFIG_NOSYSTEM=1 (%v) or GIT_CONFIG_GLOBAL=/dev/null (%v)", hasNoSystem, hasNullGlobal)
	}

	// Non-HTTP(S) URL with authHeader must fail closed.
	if err := fetcher.SyncGit(context.Background(), dest, "file:///tmp/nope", "", "Authorization: Basic c2VjcmV0"); err == nil {
		t.Fatal("expected non-HTTP(S) URL with authHeader to fail closed")
	}
}
