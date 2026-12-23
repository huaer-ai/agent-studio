package proto

// SubscriptionTokenProjection carries a centrally refreshed short-lived OAuth access token
// pushed via profile.sync. It intentionally omits refresh_token so worker hosts and
// --network none sandboxes never hold long-lived refresh credentials (I1/I10).
type SubscriptionTokenProjection struct {
	AccessToken string `json:"access_token"`
	TokenType   string `json:"token_type,omitempty"`
	ExpiresAt   int64  `json:"expires_at,omitempty"` // Unix seconds (0 = unknown/JWT-derived)
	AccountID   string `json:"account_id,omitempty"` // Codex chatgpt-account-id
	Email       string `json:"email,omitempty"`      // Agy id_token_email
	AuthMethod  string `json:"auth_method,omitempty"`
}
