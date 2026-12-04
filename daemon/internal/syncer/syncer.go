// Package syncer materializes non-secret Profile assets (skills, MCP descriptors, GitHub/GitLab/npm plugins,
// and gateway-backed model routes) into an isolated host managed_config_dir without polluting user dotfiles
// and without EVER writing secret values to disk (I10).
package syncer

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

// Syncer owns the isolated read-only managed_config_dir on the host.
type Syncer struct {
	managedDir string
}

// New creates a Syncer rooted at managedDir.
func New(managedDir string) *Syncer {
	return &Syncer{managedDir: managedDir}
}

// ManagedDir returns the host path mounted read-only into sandboxes.
func (s *Syncer) ManagedDir() string { return s.managedDir }

// MaterializedModelRoute is the sanitized container-visible provider entry pointing at local UDS bridge.
type MaterializedModelRoute struct {
	API     string `json:"api"`
	BaseURL string `json:"baseURL"`
	// PlaceholderAPIKey instructs container CLIs to send a harmless marker; Egress Gateway replaces it externally.
	PlaceholderAPIKey string `json:"placeholderApiKey"`
	Models            []any  `json:"models,omitempty"`
}

// MaterializedMCPServer is the sanitized MCP descriptor visible to sandboxed agents.
type MaterializedMCPServer struct {
	Transport string   `json:"transport"`
	URL       string   `json:"url,omitempty"`
	Command   string   `json:"command,omitempty"`
	Args      []string `json:"args,omitempty"`
	Backends  []string `json:"backends,omitempty"`
}

// MaterializedPlugin records one synced execution-side agent plugin (GitHub, GitLab/self-hosted, git, npm, marketplace).
type MaterializedPlugin struct {
	Name        string         `json:"name"`
	Backend     string         `json:"backend,omitempty"`
	SourceKind  string         `json:"source_kind,omitempty"`
	Host        string         `json:"host,omitempty"`
	Repo        string         `json:"repo,omitempty"`
	Ref         string         `json:"ref,omitempty"`
	Source      string         `json:"source,omitempty"`
	Marketplace string         `json:"marketplace,omitempty"`
	GitGateway  string         `json:"git_gateway_url,omitempty"`
	Enabled     bool           `json:"enabled"`
	Config      map[string]any `json:"config,omitempty"`
}

// Manifest is the atomic non-secret manifest written to managed_config_dir/manifest.json.
type Manifest struct {
	ProfileID  string                            `json:"profile_id"`
	Digest     string                            `json:"digest"`
	Env        map[string]string                 `json:"env,omitempty"`
	Skills     []string                          `json:"skills,omitempty"`
	Models     map[string]MaterializedModelRoute `json:"models,omitempty"`
	MCPServers map[string]MaterializedMCPServer  `json:"mcp_servers,omitempty"`
	Plugins    []MaterializedPlugin              `json:"plugins,omitempty"`
}

// Sync atomically writes non-secret Profile assets into managedDir.
// Resolved secrets are deliberately NOT accepted here so secrets can NEVER leak onto disk (I10).
func (s *Syncer) Sync(profileID, digest string, content proto.ProfileContent) (int, []string, error) {
	dirMode := os.FileMode(0o700)
	if os.Geteuid() == 0 {
		dirMode = 0o750
	}
	if err := os.MkdirAll(s.managedDir, dirMode); err != nil {
		return 0, nil, err
	}
	if err := os.Chmod(s.managedDir, dirMode); err != nil {
		return 0, nil, err
	}

	manifest := Manifest{
		ProfileID:  profileID,
		Digest:     digest,
		Env:        content.Env,
		Skills:     content.Skills,
		Models:     make(map[string]MaterializedModelRoute),
		MCPServers: make(map[string]MaterializedMCPServer),
		Plugins:    make([]MaterializedPlugin, 0, len(content.Plugins)),
	}

	if content.ModelConfig != nil {
		for route, spec := range content.ModelConfig.Providers {
			manifest.Models[route] = MaterializedModelRoute{
				API:               spec.API,
				BaseURL:           fmt.Sprintf("http://127.0.0.1:18080/_llm/%s", route),
				PlaceholderAPIKey: "agent-studio-egress-managed",
				Models:            spec.Models,
			}
		}
	}

	for name, srv := range content.MCPServers {
		entry := MaterializedMCPServer{
			Transport: srv.Transport,
			Command:   srv.Command,
			Args:      srv.Args,
			Backends:  srv.Backends,
		}
		if srv.Transport != "stdio" {
			entry.URL = fmt.Sprintf("http://127.0.0.1:18080/_mcp/%s", name)
		}
		manifest.MCPServers[name] = entry
	}

	var warnings []string
	for _, pl := range content.Plugins {
		enabled := true
		if pl.Enabled != nil {
			enabled = *pl.Enabled
		}
		host := pl.Host
		if host == "" {
			switch pl.SourceKind {
			case "github":
				host = "github.com"
			case "gitlab":
				host = "gitlab.com"
			}
		}
		mp := MaterializedPlugin{
			Name:        pl.Name,
			Backend:     pl.Backend,
			SourceKind:  pl.SourceKind,
			Host:        host,
			Repo:        pl.Repo,
			Ref:         pl.Ref,
			Source:      pl.Source,
			Marketplace: pl.Marketplace,
			Enabled:     enabled,
			Config:      pl.Config,
		}
		// Route GitHub & GitLab (including self-hosted GitLab) plugin repos through container-external Egress Gateway.
		if (pl.SourceKind == "github" || pl.SourceKind == "gitlab") && host != "" && pl.Repo != "" {
			mp.GitGateway = fmt.Sprintf("http://127.0.0.1:18080/_git/%s/%s.git", strings.ToLower(host), strings.TrimPrefix(pl.Repo, "/"))
		}
		manifest.Plugins = append(manifest.Plugins, mp)
	}

	if err := writeJSONAtomic(filepath.Join(s.managedDir, "manifest.json"), manifest); err != nil {
		return 0, nil, err
	}
	if err := writeJSONAtomic(filepath.Join(s.managedDir, "models.json"), manifest.Models); err != nil {
		return 0, nil, err
	}
	if err := writeJSONAtomic(filepath.Join(s.managedDir, "mcp-servers.json"), manifest.MCPServers); err != nil {
		return 0, nil, err
	}
	if err := writeJSONAtomic(filepath.Join(s.managedDir, "plugins.json"), manifest.Plugins); err != nil {
		return 0, nil, err
	}
	return len(manifest.Plugins), warnings, nil
}

func writeJSONAtomic(path string, value any) error {
	raw, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o640); err != nil {
		return err
	}
	// Explicitly chmod so restrictive umask (e.g. 0077) cannot strip group read in group-mapped mode.
	if err := os.Chmod(tmp, 0o640); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}
