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
	var claudeAuth, claudeAPIKey, claudeBeta, claudePath string
	claudeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		claudeAuth = r.Header.Get("Authorization")
		claudeAPIKey = r.Header.Get("x-api-key")
		claudeBeta = r.Header.Get("anthropic-beta")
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
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1", Action: "direct"}},
	}, nil))
	if err := gw.Start(); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	client := udsHTTPClient(sock)

	// 1. Claude subscription request strips container placeholder x-api-key and injects Bearer + oauth beta.
	req, _ := http.NewRequest("POST", "http://"+GatewayHost+"/_llm/__sub_claude-code/v1/messages", strings.NewReader(`{}`))
	req.Header.Set("x-api-key", "agent-studio-subscription-managed")
	req.Header.Set("Authorization", "Bearer container-fake")
	req.Header.Set("anthropic-beta", "prompt-caching-2024-07-31")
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
	if claudeAPIKey != "" {
		t.Fatalf("expected x-api-key stripped, got %q", claudeAPIKey)
	}
	if !strings.Contains(claudeBeta, "prompt-caching-2024-07-31") || !strings.Contains(claudeBeta, claudeOAuthBetaHeader) {
		t.Fatalf("expected merged anthropic-beta, got %q", claudeBeta)
	}
	if claudePath != "/v1/messages" {
		t.Fatalf("unexpected upstream path: %q", claudePath)
	}

	// 2. Named Codex subscription instance (__sub_codex__work) injects Bearer + chatgpt-account-id.
	req2, _ := http.NewRequest("POST", "http://"+GatewayHost+"/_llm/__sub_codex__work/responses", strings.NewReader(`{}`))
	req2.Header.Set("Authorization", "Bearer agent-studio-subscription-managed")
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
	resp3, err := client.Get("http://" + GatewayHost + "/_llm/__sub_claude-code__..%2Fetc/v1/messages")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp3.Body.Close()
	if resp3.StatusCode != http.StatusForbidden {
		t.Fatalf("want 403 for invalid instance, got %d", resp3.StatusCode)
	}

	// 4. Expired Claude token fails closed with 503 credential-missing.
	expiredJSON, _ := json.Marshal(map[string]any{
		"claudeAiOauth": map[string]any{"accessToken": "sk-expired", "expiresAt": time.Now().Add(-5 * time.Minute).UnixMilli()},
	})
	if err := os.WriteFile(filepath.Join(claudeDir, ".credentials.json"), expiredJSON, 0o600); err != nil {
		t.Fatal(err)
	}
	resp4, err := client.Get("http://" + GatewayHost + "/_llm/__sub_claude-code/v1/messages")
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
	resp5, err := client.Get("http://" + GatewayHost + "/_llm/__sub_claude-code__sym/v1/messages")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp5.Body.Close()
	if resp5.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("want 503 for symlink escape, got %d", resp5.StatusCode)
	}

	// 6. Explicit deny rule blocks subscription route even with valid token (I1 intact).
	_ = os.WriteFile(filepath.Join(claudeDir, ".credentials.json"), claudeJSON, 0o600)
	gw.UpdatePolicy(BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1", Action: "deny"}},
	}, nil))
	resp6, err := client.Get("http://" + GatewayHost + "/_llm/__sub_claude-code/v1/messages")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp6.Body.Close()
	if resp6.StatusCode != http.StatusForbidden {
		t.Fatalf("want 403 when target host explicitly denied, got %d", resp6.StatusCode)
	}
}
