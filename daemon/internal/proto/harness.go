package proto

import "strings"

const (
	HarnessProtocolACP    = "acp"
	HarnessProtocolNDJSON = "ndjson"
	HarnessProtocolText   = "text"
)

const HarnessBackendPrefix = "harness:"

// HarnessSpec describes a declarative M8 CLI/ACP agent harness executed by the Host Daemon
// under the same --network none + container-external Egress Gateway boundary (I10).
type HarnessSpec struct {
	ID          string            `json:"id"`
	Protocol    string            `json:"protocol"` // acp | ndjson | text
	Executable  string            `json:"executable"`
	Args        []string          `json:"args,omitempty"`
	PrintArgs   []string          `json:"print_args,omitempty"`
	ModelFlag   string            `json:"model_flag,omitempty"`
	EffortFlag  string            `json:"effort_flag,omitempty"`
	SessionFlag string            `json:"session_flag,omitempty"`
	PromptFlag  string            `json:"prompt_flag,omitempty"`
	PromptMode  string            `json:"prompt_mode,omitempty"` // acp | arg | stdin | interactive
	Env         map[string]string `json:"env,omitempty"`
}

// ValidHarnessID checks ^[a-z][a-z0-9-]{1,31}$ (2..32 chars, no trailing hyphen).
func ValidHarnessID(id string) bool {
	if len(id) < 2 || len(id) > 32 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if i == 0 {
			if c < 'a' || c > 'z' {
				return false
			}
			continue
		}
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
			return false
		}
	}
	return id[len(id)-1] != '-'
}

// IsHarnessBackend reports whether b is a valid declarative M8 harness backend ("harness:<id>").
func IsHarnessBackend(b BackendName) bool {
	s := string(b)
	if !strings.HasPrefix(s, HarnessBackendPrefix) {
		return false
	}
	return ValidHarnessID(strings.TrimPrefix(s, HarnessBackendPrefix))
}

// HarnessIDFromBackend extracts "<id>" from "harness:<id>", or "" if not a valid harness backend.
func HarnessIDFromBackend(b BackendName) string {
	if !IsHarnessBackend(b) {
		return ""
	}
	return strings.TrimPrefix(string(b), HarnessBackendPrefix)
}
