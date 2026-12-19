package proto

// PreviewChannelOpenParams requests the host daemon to dial the dedicated /agent-studio/preview-ws tunnel (M5-D3).
type PreviewChannelOpenParams struct {
	URL            string `json:"url,omitempty"`
	IdleTimeoutSec int    `json:"idle_timeout_sec,omitempty"`
}

// PreviewStatusResult reports preview tunnel connectivity and per-sandbox bridge readiness.
type PreviewStatusResult struct {
	Connected     bool            `json:"connected"`
	ActiveStreams int             `json:"active_streams"`
	EnvBridges    map[string]bool `json:"env_bridges"`
}

// PreviewCloseEnvParams immediately tears down a specific environment's preview.sock listener & active streams (Fail-Closed).
type PreviewCloseEnvParams struct {
	EnvID string `json:"env_id"`
}

// PreviewCloseEnvResult confirms environment preview revocation.
type PreviewCloseEnvResult struct {
	EnvID  string `json:"env_id"`
	Closed bool   `json:"closed"`
}
