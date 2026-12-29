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

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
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

func hasHeaderControl(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

func normalizeSubTokenKey(raw string) (string, bool) {
	r := strings.TrimSpace(raw)
	if strings.HasPrefix(r, SubscriptionRoutePrefix) {
		if b, inst, ok := parseSubscriptionRoute(r); ok {
			return b + ":" + inst, true
		}
		return "", false
	}
	b, inst, hasColon := strings.Cut(r, ":")
	if !hasColon {
		inst = "default"
	}
	if (b != "claude-code" && b != "codex") || !subInstanceRe.MatchString(inst) {
		return "", false
	}
	return b + ":" + inst, true
}

func normalizeSubscriptionTokens(tokens map[string]proto.SubscriptionTokenProjection) map[string]proto.SubscriptionTokenProjection {
	cp := make(map[string]proto.SubscriptionTokenProjection, len(tokens))
	for k, v := range tokens {
		canon, ok := normalizeSubTokenKey(k)
		if !ok {
			continue
		}
		v.AccessToken = strings.TrimSpace(v.AccessToken)
		v.AccountID = strings.TrimSpace(v.AccountID)
		if v.AccessToken == "" || hasHeaderControl(v.AccessToken) || hasHeaderControl(v.AccountID) {
			continue
		}
		cp[canon] = v
	}
	return cp
}

// SetSubscriptionTokens hot-swaps centrally pushed short-lived OAuth access tokens in host RAM.
// Passing nil or an empty map immediately revokes all centrally pushed tokens (I1/I10).
func (g *Gateway) SetSubscriptionTokens(tokens map[string]proto.SubscriptionTokenProjection) {
	cp := normalizeSubscriptionTokens(tokens)
	g.mu.Lock()
	g.subTokens = cp
	g.mu.Unlock()
}

// HasSubscriptionToken reports whether a centrally pushed short-lived token is active for routeName.
func (g *Gateway) HasSubscriptionToken(routeName string) bool {
	b, inst, ok := parseSubscriptionRoute(routeName)
	if !ok {
		return false
	}
	g.mu.RLock()
	tok, exists := g.subTokens[b+":"+inst]
	g.mu.RUnlock()
	return exists && tok.AccessToken != ""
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

func loadSubscriptionCredFile(authRoot, backend, instance string, relNames []string) ([]byte, bool) {
	if authRoot == "" {
		return nil, false
	}
	managedBase := filepath.Join(authRoot, backend, instance)
	for _, name := range relNames {
		if data, ok := readRegularFileUnder(managedBase, name); ok {
			return data, true
		}
	}
	return nil, false
}

// isAllowedSubscriptionRequest restricts /_llm/__sub_* strictly to inference and model-list endpoints
// so host-side subscription OAuth tokens can never be abused for account, billing, or org APIs.
func isAllowedSubscriptionRequest(backend, method, restEsc string) bool {
	if restEsc == "" || !strings.HasPrefix(restEsc, "/") || hasUnsafePathSegment(restEsc) {
		return false
	}
	clean := strings.TrimRight(restEsc, "/")
	switch backend {
	case "claude-code":
		switch method {
		case http.MethodPost:
			return clean == "/v1/messages" || clean == "/v1/messages/count_tokens"
		case http.MethodGet:
			return clean == "/v1/models"
		default:
			return false
		}
	case "codex":
		switch method {
		case http.MethodPost:
			return clean == "/responses" || clean == "/v1/responses" || clean == "/responses/compact" || clean == "/v1/responses/compact"
		case http.MethodGet:
			return clean == "/models" || clean == "/v1/models"
		default:
			return false
		}
	default:
		return false
	}
}

func (g *Gateway) allowSubscriptionPath(w http.ResponseWriter, r *http.Request, snap reverseSnapshot) bool {
	if isAllowedSubscriptionRequest(snap.subBackend, r.Method, snap.restEsc) {
		return true
	}
	g.deniedCount.Add(1)
	w.Header().Set("X-Agent-Studio-Egress", "subscription-path-denied")
	http.Error(w, "only inference endpoints are allowed on subscription routes", http.StatusForbidden)
	return false
}

// allowSubscriptionPolicy enforces I1 default-deny and wildcard deny on /_llm/__sub_* routes.
func (g *Gateway) allowSubscriptionPolicy(w http.ResponseWriter, rule *CompiledRule) bool {
	if rule != nil && rule.Raw.Action != "deny" {
		return true
	}
	g.deniedCount.Add(1)
	w.Header().Set("X-Agent-Studio-Egress", "denied")
	http.Error(w, "egress target denied by policy", http.StatusForbidden)
	return false
}

func stripLLMInboundHeaders(hdr http.Header, routeKind string) {
	hdr.Del("Authorization")
	hdr.Del("x-api-key")
	hdr.Del("x-goog-api-key")
	if routeKind == "llm" {
		hdr.Del("Cookie")
		hdr.Del("chatgpt-account-id")
	}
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

func resolveClaudeSubRoute(authRoot string, upstreams map[string]string, subTokens map[string]proto.SubscriptionTokenProjection, instance string, now time.Time) GatewayRoute {
	target := parseSubUpstreamURL(upstreams, "claude-code", defaultAnthropicSubBase)
	if pushed, ok := subTokens["claude-code:"+instance]; ok && pushed.AccessToken != "" {
		if isUnixTimestampExpired(pushed.ExpiresAt, now) {
			return GatewayRoute{TargetBase: target, MissingCredential: "subscription-token-expired:claude-code"}
		}
		return GatewayRoute{
			TargetBase: target,
			Headers:    map[string]string{"Authorization": "Bearer " + pushed.AccessToken, "anthropic-beta": claudeOAuthBetaHeader},
		}
	}
	raw, ok := loadSubscriptionCredFile(authRoot, "claude-code", instance, []string{".credentials.json", "credentials.json"})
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

func resolveCodexSubRoute(authRoot string, upstreams map[string]string, subTokens map[string]proto.SubscriptionTokenProjection, instance string, now time.Time) GatewayRoute {
	chatgptTarget := parseSubUpstreamURL(upstreams, "codex", defaultCodexChatGPTBase)
	if pushed, ok := subTokens["codex:"+instance]; ok && pushed.AccessToken != "" {
		if isUnixTimestampExpired(pushed.ExpiresAt, now) || isJWTExpired(pushed.AccessToken, now) {
			return GatewayRoute{TargetBase: chatgptTarget, MissingCredential: "subscription-token-expired:codex"}
		}
		hdrs := map[string]string{"Authorization": "Bearer " + pushed.AccessToken}
		if pushed.AccountID != "" {
			hdrs["chatgpt-account-id"] = pushed.AccountID
		}
		return GatewayRoute{TargetBase: chatgptTarget, Headers: hdrs}
	}
	raw, ok := loadSubscriptionCredFile(authRoot, "codex", instance, []string{"auth.json"})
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

func resolveSubscriptionRoute(authRoot string, upstreams map[string]string, subTokens map[string]proto.SubscriptionTokenProjection, routeName string) (GatewayRoute, bool) {
	backend, instance, ok := parseSubscriptionRoute(routeName)
	if !ok {
		return GatewayRoute{}, false
	}
	now := time.Now()
	switch backend {
	case "claude-code":
		return resolveClaudeSubRoute(authRoot, upstreams, subTokens, instance, now), true
	case "codex":
		return resolveCodexSubRoute(authRoot, upstreams, subTokens, instance, now), true
	default:
		return GatewayRoute{}, false
	}
}

func applyGatewayHeaders(dst http.Header, headers map[string]string) {
	for k, v := range headers {
		if strings.EqualFold(k, "anthropic-beta") {
			var parts []string
			has := false
			for _, raw := range dst.Values(k) {
				for _, part := range strings.Split(raw, ",") {
					trimmed := strings.TrimSpace(part)
					if trimmed == "" {
						continue
					}
					if strings.EqualFold(trimmed, strings.TrimSpace(v)) {
						has = true
					}
					parts = append(parts, trimmed)
				}
			}
			if len(parts) > 0 {
				if !has {
					parts = append(parts, strings.TrimSpace(v))
				}
				dst.Set(k, strings.Join(parts, ","))
				continue
			}
		}
		dst.Set(k, v)
	}
}
