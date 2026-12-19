package proto

// ForgeHostSpec declares one code-hosting platform endpoint managed by the host-side Egress Gateway (M4-D1).
// Credentials are referenced by CredentialRef only and resolved strictly in host daemon memory (I10).
type ForgeHostSpec struct {
	Provider         string   `json:"provider"`                    // github | gitlab
	APIBase          string   `json:"api_base,omitempty"`          // optional https:// override (e.g. GHE or self-hosted GitLab)
	TokenRef         string   `json:"token_ref,omitempty"`         // optional AGENT_STUDIO_* ref (read-only least-privilege PAT)
	APIRoute         string   `json:"api_route,omitempty"`         // host_egress (default) | central_direct
	TrustedReviewers []string `json:"trusted_reviewers,omitempty"` // explicit reviewer login allowlist (M4-D2)
}

// ForgeConfig holds optional code-forge host specifications inside ProfileContent.
type ForgeConfig struct {
	Hosts map[string]ForgeHostSpec `json:"hosts,omitempty"`
}

// ForgeRequestParams is the request payload of host-side read-only daemon_rpc `forge.request` (M4-D1).
type ForgeRequestParams struct {
	Provider    string `json:"provider"`               // github | gitlab
	Host        string `json:"host"`                   // canonical forge host (e.g. github.com, gitlab.internal.corp)
	Method      string `json:"method,omitempty"`       // GET (default) | HEAD
	Path        string `json:"path"`                   // allowlisted REST API path
	Query       string `json:"query,omitempty"`        // optional allowlisted query string (without leading '?')
	IfNoneMatch string `json:"if_none_match,omitempty"` // optional ETag for conditional 304 polling
	TimeoutSec  int    `json:"timeout_sec,omitempty"`  // default 15, clamped 1..30
	MaxBytes    int    `json:"max_bytes,omitempty"`    // default 524288 (512 KiB), clamped 1024..524288
}

// ForgeRequestResult is the bounded response of `forge.request`.
type ForgeRequestResult struct {
	Status             int    `json:"status"`
	ETag               string `json:"etag,omitempty"`
	ContentType        string `json:"content_type,omitempty"`
	Body               string `json:"body"`
	Truncated          bool   `json:"truncated,omitempty"`
	RateLimitRemaining string `json:"rate_limit_remaining,omitempty"`
	RateLimitReset     string `json:"rate_limit_reset,omitempty"`
	RetryAfter         string `json:"retry_after,omitempty"`
	Redirected         bool   `json:"redirected,omitempty"`
}
