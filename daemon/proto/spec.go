// Package contract embeds the canonical daemon-rpc.v1.json specification as single source of truth for Go.
package contract

import (
	_ "embed"
	"encoding/json"
	"fmt"
)

//go:embed daemon-rpc.v1.json
var SpecJSON []byte

// Spec exposes the parsed enums from daemon-rpc.v1.json.
type Spec struct {
	ProtocolVersion string `json:"protocol_version"`
	Enums           struct {
		HostArch     []string `json:"HostArch"`
		AgentBackend []string `json:"AgentBackend"`
		RunState     []string `json:"RunState"`
	} `json:"enums"`
}

// Loaded holds the parsed canonical contract loaded at init time.
var Loaded Spec

func init() {
	if err := json.Unmarshal(SpecJSON, &Loaded); err != nil {
		panic(fmt.Sprintf("invalid embedded daemon-rpc.v1.json: %v", err))
	}
}
