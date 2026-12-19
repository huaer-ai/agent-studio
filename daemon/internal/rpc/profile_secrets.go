package rpc

import (
	"encoding/json"
	"regexp"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

var validCredentialRef = regexp.MustCompile(`^AGENT_STUDIO_[A-Z0-9_]{1,100}$`)

// extractWhitelistedBusinessSecrets returns ONLY non-HTTP business secrets explicitly listed in
// Profile.secrets, strictly excluding any credential ref bound to external-only gateway/registry/plugin/backend
// paths (I10, Q9=A, #59). Returned values live strictly in daemon RAM and are never written to disk.
func extractWhitelistedBusinessSecrets(content proto.ProfileContent, resolved map[string]string) map[string]string {
	if len(content.Secrets) == 0 || len(resolved) == 0 {
		return nil
	}
	externalOnly := make(map[string]struct{})
	for _, r := range content.EgressRules {
		if ref := strings.TrimSpace(r.CredentialRef); ref != "" {
			externalOnly[ref] = struct{}{}
		}
	}
	if content.ModelConfig != nil {
		for _, spec := range content.ModelConfig.Providers {
			if ref := strings.TrimSpace(spec.APIKeyRef); ref != "" {
				externalOnly[ref] = struct{}{}
			}
		}
	}
	for _, srv := range content.MCPServers {
		for _, ref := range srv.Credentials {
			if ref = strings.TrimSpace(ref); ref != "" {
				externalOnly[ref] = struct{}{}
			}
		}
	}
	if content.Git != nil {
		for _, ref := range content.Git.Credentials {
			if ref = strings.TrimSpace(ref); ref != "" {
				externalOnly[ref] = struct{}{}
			}
		}
	}
	if content.Forge != nil {
		for _, spec := range content.Forge.Hosts {
			if ref := strings.TrimSpace(spec.TokenRef); ref != "" {
				externalOnly[ref] = struct{}{}
			}
		}
	}
	for _, pl := range content.Plugins {
		if ref := strings.TrimSpace(pl.CredentialRef); ref != "" {
			externalOnly[ref] = struct{}{}
		}
	}
	if content.SandboxSpec != nil {
		if ref := strings.TrimSpace(content.SandboxSpec.RegistryCredentialRef); ref != "" {
			externalOnly[ref] = struct{}{}
		}
	}
	for _, raw := range content.Backends {
		var entry struct {
			Credentials map[string]string `json:"credentials"`
		}
		if json.Unmarshal(raw, &entry) == nil {
			for _, ref := range entry.Credentials {
				if ref = strings.TrimSpace(ref); ref != "" {
					externalOnly[ref] = struct{}{}
				}
			}
		}
	}
	out := make(map[string]string, len(content.Secrets))
	for _, ref := range content.Secrets {
		ref = strings.TrimSpace(ref)
		if !validCredentialRef.MatchString(ref) {
			continue
		}
		if _, blocked := externalOnly[ref]; blocked {
			continue
		}
		if val := resolved[ref]; val != "" {
			out[ref] = val
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}
