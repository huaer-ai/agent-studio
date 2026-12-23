package egress

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func makeTestJWT(exp int64) string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"none","typ":"JWT"}`))
	payBytes, _ := json.Marshal(map[string]any{"exp": exp})
	pay := base64.RawURLEncoding.EncodeToString(payBytes)
	return hdr + "." + pay + ".sig"
}

func TestSubscriptionOAuthProxyClaudeAndCodex(t *testing.T) {
	var claudeAuth, claudeAPIKey, claudeBeta, claudeCookie, claudePath string
	claudeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		claudeAuth = r.Header.Get("Authorization")
		claudeAPIKey = r.Header.Get("x-api-key")
		claudeBeta = r.Header.Get("anthropic-beta")
		claudeCookie = r.Header.Get("Cookie")
		claudePath = r.URL.Path
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer claudeSrv.Close()

	var codexAuth, codexAcct, codexPath string
	codexSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		codexAuth = r.Header.Get("Authorization")
		codexAcct = r.Header.Get("chatgpt-account-id")
		codexPath = r.URL.Path
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer codexSrv.Close()

	authRoot := t.TempDir()
	claudeDir := filepath.Join(authRoot, "claude-code", "default")
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	futureMs := time.Now().Add(2 * time.Hour).UnixMilli()
	claudeJSON, _ := json.Marshal(map[string]any{
		"claudeAiOauth": map[string]any{"accessToken": "sk-ant-oat01-real-secret", "expiresAt": futureMs},
	})
	if err := os.WriteFile(filepath.Join(claudeDir, ".credentials.json"), claudeJSON, 0o600); err != nil {
		t.Fatal(err)
	}

	codexDir := filepath.Join(authRoot, "codex", "work")
	if err := os.MkdirAll(codexDir, 0o700); err != nil {
		t.Fatal(err)
	}
	codexTok := makeTestJWT(time.Now().Add(2 * time.Hour).Unix())
	codexJSON, _ := json.Marshal(map[string]any{
		"tokens": map[string]any{"access_token": codexTok, "account_id": "acct-42"},
	})
	if err := os.WriteFile(filepath.Join(codexDir, "auth.json"), codexJSON, 0o600); err != nil {
		t.Fatal(err)
	}

	sock := shortUDSPath(t, "sub.sock")
	gw := NewGateway(sock).
		WithAuthRoot(authRoot).
		WithSubscriptionUpstreams(map[string]string{
			"claude-code": claudeSrv.URL,
			"codex":       codexSrv.URL,
		})
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1", Action: "llm_gateway"}},
	}, nil))
	if err := gw.Start(); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	client := udsHTTPClient(sock)

	// 1. Claude subscription request strips x-api-key + Cookie, merges multi-value anthropic-beta, and injects Bearer.
	req, _ := http.NewRequest("POST", "http://"+GatewayHost+"/_llm/__sub_claude-code/v1/messages", strings.NewReader(`{}`))
	req.Header.Set("x-api-key", "agent-studio-subscription-managed")
	req.Header.Set("Authorization", "Bearer container-fake")
	req.Header.Set("Cookie", "session=evil")
	req.Header.Add("anthropic-beta", "prompt-caching-2024-07-31")
	req.Header.Add("anthropic-beta", "interleaved-thinking-2025-05-14")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("claude sub req failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("want 200, got %d", resp.StatusCode)
	}
	if claudeAuth != "Bearer sk-ant-oat01-real-secret" {
		t.Fatalf("unexpected injected Authorization: %q", claudeAuth)
	}
	if claudeAPIKey != "" || claudeCookie != "" {
		t.Fatalf("expected x-api-key & Cookie stripped, got key=%q cookie=%q", claudeAPIKey, claudeCookie)
	}
	if !strings.Contains(claudeBeta, "prompt-caching-2024-07-31") || !strings.Contains(claudeBeta, "interleaved-thinking-2025-05-14") || !strings.Contains(claudeBeta, claudeOAuthBetaHeader) {
		t.Fatalf("expected merged anthropic-beta, got %q", claudeBeta)
	}
	if claudePath != "/v1/messages" {
		t.Fatalf("unexpected upstream path: %q", claudePath)
	}

	// 2. Named Codex subscription instance (__sub_codex__work) injects Bearer + chatgpt-account-id.
	req2, _ := http.NewRequest("POST", "http://"+GatewayHost+"/_llm/__sub_codex__work/responses", strings.NewReader(`{}`))
	req2.Header.Set("Authorization", "Bearer agent-studio-subscription-managed")
	req2.Header.Set("chatgpt-account-id", "spoofed-acct")
	resp2, err := client.Do(req2)
	if err != nil {
		t.Fatalf("codex sub req failed: %v", err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("want 200, got %d", resp2.StatusCode)
	}
	if codexAuth != "Bearer "+codexTok || codexAcct != "acct-42" || codexPath != "/responses" {
		t.Fatalf("unexpected codex upstream headers/path: auth=%q acct=%q path=%q", codexAuth, codexAcct, codexPath)
	}

	// 3. Traversal/invalid route name fails closed with 403 unknown-route.
	resp3, err := client.Post("http://"+GatewayHost+"/_llm/__sub_claude-code__..%2Fetc/v1/messages", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp3.Body.Close()
	if resp3.StatusCode != http.StatusForbidden {
		t.Fatalf("want 403 for invalid instance, got %d", resp3.StatusCode)
	}

	// 3b. Non-inference subscription paths & disallowed methods fail closed with 403 subscription-path-denied.
	for _, bad := range []struct{ method, path string }{
		{http.MethodGet, "/_llm/__sub_claude-code/v1/messages"},
		{http.MethodGet, "/_llm/__sub_claude-code/v1/organizations/me"},
		{http.MethodPost, "/_llm/__sub_codex__work/conversations"},
	} {
		breq, _ := http.NewRequest(bad.method, "http://"+GatewayHost+bad.path, strings.NewReader(`{}`))
		bresp, err := client.Do(breq)
		if err != nil {
			t.Fatal(err)
		}
		_ = bresp.Body.Close()
		if bresp.StatusCode != http.StatusForbidden || bresp.Header.Get("X-Agent-Studio-Egress") != "subscription-path-denied" {
			t.Fatalf("want 403 subscription-path-denied for %s %s, got %d %q", bad.method, bad.path, bresp.StatusCode, bresp.Header.Get("X-Agent-Studio-Egress"))
		}
	}

	// 4. Expired Claude token fails closed with 503 credential-missing.
	expiredJSON, _ := json.Marshal(map[string]any{
		"claudeAiOauth": map[string]any{"accessToken": "sk-expired", "expiresAt": time.Now().Add(-5 * time.Minute).UnixMilli()},
	})
	if err := os.WriteFile(filepath.Join(claudeDir, ".credentials.json"), expiredJSON, 0o600); err != nil {
		t.Fatal(err)
	}
	resp4, err := client.Post("http://"+GatewayHost+"/_llm/__sub_claude-code/v1/messages", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	body4, _ := io.ReadAll(resp4.Body)
	_ = resp4.Body.Close()
	if resp4.StatusCode != http.StatusServiceUnavailable || !strings.Contains(string(body4), "subscription-token-expired") {
		t.Fatalf("want 503 subscription-token-expired, got %d %q", resp4.StatusCode, string(body4))
	}

	// 5. Symlink escape outside authRoot fails closed (treated as auth missing, never follows symlink).
	outside := filepath.Join(t.TempDir(), "stolen.json")
	_ = os.WriteFile(outside, claudeJSON, 0o600)
	symDir := filepath.Join(authRoot, "claude-code", "sym")
	_ = os.MkdirAll(symDir, 0o700)
	_ = os.Symlink(outside, filepath.Join(symDir, ".credentials.json"))
	resp5, err := client.Post("http://"+GatewayHost+"/_llm/__sub_claude-code__sym/v1/messages", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp5.Body.Close()
	if resp5.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("want 503 for symlink escape, got %d", resp5.StatusCode)
	}

	// 6. Default-deny (empty policy), wildcard deny (*), and explicit deny all block subscription routes (I1 intact).
	_ = os.WriteFile(filepath.Join(claudeDir, ".credentials.json"), claudeJSON, 0o600)
	for _, rules := range [][]proto.EgressRule{
		nil,
		{{Match: "*", Action: "deny"}},
		{{Match: "127.0.0.1", Action: "deny"}},
	} {
		gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{EgressRules: rules}, nil))
		resp6, err := client.Post("http://"+GatewayHost+"/_llm/__sub_claude-code/v1/messages", "application/json", strings.NewReader(`{}`))
		if err != nil {
			t.Fatal(err)
		}
		_ = resp6.Body.Close()
		if resp6.StatusCode != http.StatusForbidden {
			t.Fatalf("want 403 for rules %+v, got %d", rules, resp6.StatusCode)
		}
	}

	// 7. Gateway never falls back to host user's personal ambient $HOME credentials.
	ambientHome := t.TempDir()
	_ = os.MkdirAll(filepath.Join(ambientHome, ".claude"), 0o700)
	_ = os.WriteFile(filepath.Join(ambientHome, ".claude", ".credentials.json"), claudeJSON, 0o600)
	t.Setenv("HOME", ambientHome)
	_ = os.Remove(filepath.Join(claudeDir, ".credentials.json"))
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1", Action: "llm_gateway"}},
	}, nil))
	resp7, err := client.Post("http://"+GatewayHost+"/_llm/__sub_claude-code/v1/messages", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp7.Body.Close()
	if resp7.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("want 503 when only ambient $HOME exists, got %d", resp7.StatusCode)
	}
}

func TestPushedClusterSubscriptionTokensAndRevocation(t *testing.T) {
	var gotClaudeAuth, gotCodexAuth, gotCodexAcct string
	claudeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotClaudeAuth = r.Header.Get("Authorization")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer claudeSrv.Close()
	codexSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotCodexAuth = r.Header.Get("Authorization")
		gotCodexAcct = r.Header.Get("chatgpt-account-id")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer codexSrv.Close()

	sock := shortUDSPath(t, "subpush.sock")
	gw := NewGateway(sock).WithSubscriptionUpstreams(map[string]string{"claude-code": claudeSrv.URL, "codex": codexSrv.URL})
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{EgressRules: []proto.EgressRule{{Match: "127.0.0.1", Action: "llm_gateway"}}}, nil))
	if err := gw.Start(); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	freshExp := time.Now().Add(time.Hour).Unix()
	codexJWT := makeTestJWT(freshExp)
	gw.SetSubscriptionTokens(map[string]proto.SubscriptionTokenProjection{
		"claude-code": {AccessToken: "sk-ant-pushed-1", ExpiresAt: freshExp},
		"codex":       {AccessToken: codexJWT, ExpiresAt: freshExp, AccountID: "acct-cluster"},
	})
	if !gw.HasSubscriptionToken("__sub_claude-code") || !gw.HasSubscriptionToken("__sub_codex") {
		t.Fatal("expected HasSubscriptionToken true for pushed claude-code & codex")
	}

	client := udsHTTPClient(sock)
	r1, err := client.Post("http://"+GatewayHost+"/_llm/__sub_claude-code/v1/messages", "application/json", strings.NewReader(`{}`))
	if err != nil || r1.StatusCode != http.StatusOK || gotClaudeAuth != "Bearer sk-ant-pushed-1" {
		t.Fatalf("pushed claude failed: err=%v resp=%v auth=%q", err, r1, gotClaudeAuth)
	}
	_ = r1.Body.Close()

	r2, err := client.Post("http://"+GatewayHost+"/_llm/__sub_codex/responses", "application/json", strings.NewReader(`{}`))
	if err != nil || r2.StatusCode != http.StatusOK || gotCodexAuth != "Bearer "+codexJWT || gotCodexAcct != "acct-cluster" {
		t.Fatalf("pushed codex failed: err=%v resp=%v auth=%q acct=%q", err, r2, gotCodexAuth, gotCodexAcct)
	}
	_ = r2.Body.Close()

	// Expired pushed token fails closed with 503.
	gw.SetSubscriptionTokens(map[string]proto.SubscriptionTokenProjection{
		"claude-code": {AccessToken: "sk-ant-expired", ExpiresAt: time.Now().Add(-time.Minute).Unix()},
	})
	r3, err := client.Post("http://"+GatewayHost+"/_llm/__sub_claude-code/v1/messages", "application/json", strings.NewReader(`{}`))
	if err != nil || r3.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 on expired pushed token, err=%v resp=%v", err, r3)
	}
	_ = r3.Body.Close()

	// Empty/nil map immediately revokes all pushed tokens.
	gw.SetSubscriptionTokens(nil)
	if gw.HasSubscriptionToken("__sub_claude-code") || gw.HasSubscriptionToken("__sub_codex") {
		t.Fatal("expected HasSubscriptionToken false after revocation")
	}
	r4, err := client.Post("http://"+GatewayHost+"/_llm/__sub_claude-code/v1/messages", "application/json", strings.NewReader(`{}`))
	if err != nil || r4.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 after revocation, err=%v resp=%v", err, r4)
	}
	_ = r4.Body.Close()
}
