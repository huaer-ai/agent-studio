package egress

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	// SubscriptionRoutePrefix identifies host-side OAuth subscription reverse-proxy routes under /_llm/.
	SubscriptionRoutePrefix = "__sub_"
	defaultAnthropicSubBase = "https://api.anthropic.com"
	defaultCodexChatGPTBase = "https://chatgpt.com/backend-api/codex"
	defaultCodexOpenAIBase  = "https://api.openai.com/v1"
	claudeOAuthBetaHeader   = "oauth-2025-04-20"
	tokenExpirySkew         = 30 * time.Second
)

var subInstanceRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)

// WithAuthRoot configures the host-only isolated auth root (<stateDir>/auth) used by /_llm/__sub_* routes.
// Auth files stay strictly on the host outside --network none sandboxes (I1).
func (g *Gateway) WithAuthRoot(authRoot string) *Gateway {
	g.mu.Lock()
	g.authRoot = strings.TrimSpace(authRoot)
	g.mu.Unlock()
	return g
}

// WithSubscriptionUpstreams overrides default upstream base URLs for subscription routes (used by tests).
func (g *Gateway) WithSubscriptionUpstreams(upstreams map[string]string) *Gateway {
	cp := make(map[string]string, len(upstreams))
	for k, v := range upstreams {
		cp[k] = v
	}
	g.mu.Lock()
	g.subUpstreams = cp
	g.mu.Unlock()
	return g
}

func parseSubscriptionRoute(routeName string) (backend, instance string, ok bool) {
	if !strings.HasPrefix(routeName, SubscriptionRoutePrefix) {
		return "", "", false
	}
	rest := strings.TrimPrefix(routeName, SubscriptionRoutePrefix)
	instance = "default"
	if idx := strings.Index(rest, "__"); idx >= 0 {
		backend = rest[:idx]
		instance = rest[idx+2:]
	} else {
		backend = rest
	}
	if backend != "claude-code" && backend != "codex" {
		return "", "", false
	}
	if !subInstanceRe.MatchString(instance) {
		return "", "", false
	}
	return backend, instance, true
}

func readRegularFileUnder(baseDir, relPath string) ([]byte, bool) {
	if strings.TrimSpace(baseDir) == "" {
		return nil, false
	}
	realBase, err := filepath.EvalSymlinks(baseDir)
	if err != nil {
		return nil, false
	}
	candidate := filepath.Join(baseDir, relPath)
	st, err := os.Lstat(candidate)
	if err != nil || st.IsDir() || (st.Mode()&os.ModeSymlink) != 0 {
		return nil, false
	}
	realTarget, err := filepath.EvalSymlinks(candidate)
	if err != nil {
		return nil, false
	}
	rel, err := filepath.Rel(realBase, realTarget)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return nil, false
	}
	data, err := os.ReadFile(realTarget)
	if err != nil {
		return nil, false
	}
	return data, true
}

func loadSubscriptionCredFile(authRoot, backend, instance string, relNames []string, ambientDir, ambientFile string) ([]byte, bool) {
	if authRoot != "" {
		managedBase := filepath.Join(authRoot, backend, instance)
		for _, name := range relNames {
			if data, ok := readRegularFileUnder(managedBase, name); ok {
				return data, true
			}
		}
	}
	if instance == "default" && ambientDir != "" && ambientFile != "" {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			if data, ok := readRegularFileUnder(filepath.Join(home, ambientDir), ambientFile); ok {
				return data, true
			}
		}
	}
	return nil, false
}

func isUnixTimestampExpired(raw int64, now time.Time) bool {
	if raw <= 0 {
		return false
	}
	var exp time.Time
	if raw > 1_000_000_000_000 {
		exp = time.UnixMilli(raw)
	} else {
		exp = time.Unix(raw, 0)
	}
	return !exp.After(now.Add(tokenExpirySkew))
}

func isJWTExpired(tok string, now time.Time) bool {
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		return false
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return false
	}
	var claims struct {
		Exp int64 `json:"exp"`
	}
	if json.Unmarshal(raw, &claims) != nil || claims.Exp <= 0 {
		return false
	}
	return isUnixTimestampExpired(claims.Exp, now)
}

func parseSubUpstreamURL(upstreams map[string]string, key, fallback string) *url.URL {
	raw := fallback
	if upstreams != nil {
		if v := strings.TrimSpace(upstreams[key]); v != "" {
			raw = v
		}
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return nil
	}
	return u
}

func resolveClaudeSubRoute(authRoot string, upstreams map[string]string, instance string, now time.Time) GatewayRoute {
	target := parseSubUpstreamURL(upstreams, "claude-code", defaultAnthropicSubBase)
	raw, ok := loadSubscriptionCredFile(authRoot, "claude-code", instance, []string{".credentials.json", "credentials.json"}, ".claude", ".credentials.json")
	if !ok {
		return GatewayRoute{TargetBase: target, MissingCredential: "subscription-auth-missing:claude-code"}
	}
	var doc struct {
		ClaudeAiOauth *struct {
			AccessToken string `json:"accessToken"`
			ExpiresAt   int64  `json:"expiresAt"`
		} `json:"claudeAiOauth"`
		AccessToken string `json:"accessToken"`
		OAuthToken  string `json:"oauth_token"`
		ExpiresAt   int64  `json:"expiresAt"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return GatewayRoute{TargetBase: target, MissingCredential: "subscription-auth-invalid:claude-code"}
	}
	tok, exp := "", doc.ExpiresAt
	if doc.ClaudeAiOauth != nil && strings.TrimSpace(doc.ClaudeAiOauth.AccessToken) != "" {
		tok = strings.TrimSpace(doc.ClaudeAiOauth.AccessToken)
		exp = doc.ClaudeAiOauth.ExpiresAt
	} else if strings.TrimSpace(doc.AccessToken) != "" {
		tok = strings.TrimSpace(doc.AccessToken)
	} else if strings.TrimSpace(doc.OAuthToken) != "" {
		tok = strings.TrimSpace(doc.OAuthToken)
	}
	if tok == "" {
		return GatewayRoute{TargetBase: target, MissingCredential: "subscription-auth-missing:claude-code"}
	}
	if isUnixTimestampExpired(exp, now) {
		return GatewayRoute{TargetBase: target, MissingCredential: "subscription-token-expired:claude-code"}
	}
	return GatewayRoute{
		TargetBase: target,
		Headers: map[string]string{
			"Authorization":  "Bearer " + tok,
			"anthropic-beta": claudeOAuthBetaHeader,
		},
	}
}

func resolveCodexSubRoute(authRoot string, upstreams map[string]string, instance string, now time.Time) GatewayRoute {
	chatgptTarget := parseSubUpstreamURL(upstreams, "codex", defaultCodexChatGPTBase)
	raw, ok := loadSubscriptionCredFile(authRoot, "codex", instance, []string{"auth.json"}, ".codex", "auth.json")
	if !ok {
		return GatewayRoute{TargetBase: chatgptTarget, MissingCredential: "subscription-auth-missing:codex"}
	}
	var doc struct {
		Tokens *struct {
			AccessToken string `json:"access_token"`
			AccountID   string `json:"account_id"`
		} `json:"tokens"`
		OpenAIAPIKey string `json:"OPENAI_API_KEY"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return GatewayRoute{TargetBase: chatgptTarget, MissingCredential: "subscription-auth-invalid:codex"}
	}
	if doc.Tokens != nil && strings.TrimSpace(doc.Tokens.AccessToken) != "" {
		tok := strings.TrimSpace(doc.Tokens.AccessToken)
		if isJWTExpired(tok, now) {
			return GatewayRoute{TargetBase: chatgptTarget, MissingCredential: "subscription-token-expired:codex"}
		}
		hdrs := map[string]string{"Authorization": "Bearer " + tok}
		if acct := strings.TrimSpace(doc.Tokens.AccountID); acct != "" {
			hdrs["chatgpt-account-id"] = acct
		}
		return GatewayRoute{TargetBase: chatgptTarget, Headers: hdrs}
	}
	if key := strings.TrimSpace(doc.OpenAIAPIKey); key != "" {
		openAITarget := parseSubUpstreamURL(upstreams, "codex-api", defaultCodexOpenAIBase)
		if openAITarget == nil {
			openAITarget = chatgptTarget
		}
		return GatewayRoute{TargetBase: openAITarget, Headers: map[string]string{"Authorization": "Bearer " + key}}
	}
	return GatewayRoute{TargetBase: chatgptTarget, MissingCredential: "subscription-auth-missing:codex"}
}

func resolveSubscriptionRoute(authRoot string, upstreams map[string]string, routeName string) (GatewayRoute, bool) {
	backend, instance, ok := parseSubscriptionRoute(routeName)
	if !ok {
		return GatewayRoute{}, false
	}
	now := time.Now()
	switch backend {
	case "claude-code":
		return resolveClaudeSubRoute(authRoot, upstreams, instance, now), true
	case "codex":
		return resolveCodexSubRoute(authRoot, upstreams, instance, now), true
	default:
		return GatewayRoute{}, false
	}
}

func applyGatewayHeaders(dst http.Header, headers map[string]string) {
	for k, v := range headers {
		if strings.EqualFold(k, "anthropic-beta") {
			existing := strings.TrimSpace(dst.Get(k))
			if existing != "" {
				has := false
				for _, part := range strings.Split(existing, ",") {
					if strings.EqualFold(strings.TrimSpace(part), strings.TrimSpace(v)) {
						has = true
						break
					}
				}
				if !has {
					dst.Set(k, existing+","+v)
				}
				continue
			}
		}
		dst.Set(k, v)
	}
}
