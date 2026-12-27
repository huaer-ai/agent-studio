// Package syncer materializes non-secret Profile assets (skills, MCP descriptors, GitHub/GitLab/npm plugins,
// and gateway-backed model routes) into an isolated host managed_config_dir without polluting user dotfiles
// and without EVER writing secret values to disk (I10).
package syncer

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

// Syncer owns the isolated read-only managed_config_dir on the host.
type Syncer struct {
	mu                sync.Mutex
	managedDir        string
	cacheDir          string
	fetcher           Fetcher
	euidFn            func() int
	writePluginMetaFn func(path string, meta pluginCacheMeta) error
	removeAllFn       func(path string) error
}

// New creates a Syncer rooted at managedDir.
func New(managedDir string) *Syncer {
	return &Syncer{managedDir: managedDir}
}

// WithCacheDir configures the out-of-mount host directory for staging and offline plugin cache.
func (s *Syncer) WithCacheDir(dir string) *Syncer {
	s.cacheDir = dir
	return s
}

// WithFetcher configures host-side remote plugin/skill repository synchronization.
func (s *Syncer) WithFetcher(f Fetcher) *Syncer {
	s.fetcher = f
	return s
}

// WithRemoveAll overrides recursive path removal (used in cross-package tests to inject revocation faults).
func (s *Syncer) WithRemoveAll(fn func(path string) error) *Syncer {
	s.removeAllFn = fn
	return s
}

func (s *Syncer) effectiveDirMode() os.FileMode {
	if s.euidFn != nil {
		return managedDirModeForUID(s.euidFn())
	}
	return managedDirMode()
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
	Transport string            `json:"transport"`
	URL       string            `json:"url,omitempty"`
	Command   string            `json:"command,omitempty"`
	Args      []string          `json:"args,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
	Backends  []string          `json:"backends,omitempty"`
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
	LocalPath   string         `json:"local_path,omitempty"`
	Enabled     bool           `json:"enabled"`
	Config      map[string]any `json:"config,omitempty"`
}

// MaterializedBackendBinding records a non-secret default provider/model binding per AgentBackend.
type MaterializedBackendBinding struct {
	Provider        string `json:"provider"`
	Model           string `json:"model"`
	ReasoningEffort string `json:"reasoningEffort,omitempty"`
}

// Manifest is the atomic non-secret manifest written to managed_config_dir/manifest.json.
type Manifest struct {
	ProfileID       string                                `json:"profile_id"`
	Digest          string                                `json:"digest"`
	Env             map[string]string                     `json:"env,omitempty"`
	Skills          []string                              `json:"skills,omitempty"`
	Models          map[string]MaterializedModelRoute     `json:"models,omitempty"`
	BackendBindings map[string]MaterializedBackendBinding `json:"backend_bindings,omitempty"`
	MCPServers      map[string]MaterializedMCPServer      `json:"mcp_servers,omitempty"`
	Plugins         []MaterializedPlugin                  `json:"plugins,omitempty"`
}

func managedDirModeForUID(uid int) os.FileMode {
	if uid == 0 {
		return 0o750
	}
	return 0o700
}

func managedDirMode() os.FileMode {
	return managedDirModeForUID(syncerEffectiveUID())
}

type plannedPlugin struct {
	spec       proto.PluginSpec
	assetName  string
	enabled    bool
	host       string
	repo       string
	gitGateway string
	cloneURL   string
	fetchHost  string
}

func planPlugins(specs []proto.PluginSpec) ([]plannedPlugin, error) {
	seenGitAssets := make(map[string]string, len(specs))
	planned := make([]plannedPlugin, 0, len(specs))
	for _, pl := range specs {
		if strings.TrimSpace(pl.Name) == "" {
			return nil, fmt.Errorf("plugin name cannot be empty")
		}
		assetName := safeAssetName(pl.Name)
		if isGitPluginSource(pl.SourceKind) {
			// Only Git-backed plugins materialize checkout directories under managedDir/plugins/.
			if prev, dup := seenGitAssets[assetName]; dup {
				return nil, fmt.Errorf("plugin-name-collision: plugins %q and %q map to the same managed directory %q", prev, pl.Name, assetName)
			}
			seenGitAssets[assetName] = pl.Name
		}
		host, repo, gitGateway, cloneURL, fetchHost, err := resolvePluginSpec(pl)
		if err != nil {
			return nil, err
		}
		enabled := true
		if pl.Enabled != nil {
			enabled = *pl.Enabled
		}
		pl.Ref = strings.TrimSpace(pl.Ref)
		planned = append(planned, plannedPlugin{
			spec:       pl,
			assetName:  assetName,
			enabled:    enabled,
			host:       host,
			repo:       repo,
			gitGateway: gitGateway,
			cloneURL:   cloneURL,
			fetchHost:  fetchHost,
		})
	}
	return planned, nil
}

// SyncOutcome captures structured plugin sync metrics and failures for #48.
type SyncOutcome struct {
	PluginsSynced    int
	PluginsProjected int
	Warnings         []string
	PluginFailures   []proto.PluginSyncFailure
}

func hasPublishedPlugin(managedDir, assetName string) bool {
	_, err := os.Lstat(filepath.Join(managedDir, "plugins", assetName))
	return err == nil
}

// Sync atomically writes non-secret Profile assets into managedDir without remote fetching.
func (s *Syncer) Sync(profileID, digest string, content proto.ProfileContent) (int, []string, error) {
	return s.SyncWithSecrets(context.Background(), profileID, digest, content, nil)
}

// SyncWithSecrets atomically writes non-secret Profile assets, 5-backend config projections,
// and gateway-backed gitconfig into managedDir. resolveSecret is used strictly in host RAM for
// transient host-side git authentication and is NEVER written to disk (I10).
func (s *Syncer) SyncWithSecrets(ctx context.Context, profileID, digest string, content proto.ProfileContent, resolveSecret func(ref string) string) (int, []string, error) {
	out, err := s.SyncDetailed(ctx, profileID, digest, content, resolveSecret)
	return out.PluginsSynced, out.Warnings, err
}

// SyncDetailed performs the full atomic profile sync and returns structured plugin failures/warnings (#48).
func (s *Syncer) SyncDetailed(ctx context.Context, profileID, digest string, content proto.ProfileContent, resolveSecret func(ref string) string) (SyncOutcome, error) {
	if ctx != nil && ctx.Err() != nil {
		return SyncOutcome{}, ctx.Err()
	}
	prep, err := s.PreparePlugins(ctx, content, resolveSecret)
	if err != nil {
		return SyncOutcome{}, err
	}
	defer prep.Close()
	return s.SyncDetailedPrepared(ctx, profileID, digest, content, prep)
}

// SyncDetailedPrepared commits pre-fetched plugin generations and profile projections atomically under s.mu
// without holding locks across remote git fetches (DistSys-P1-8).
func (s *Syncer) SyncDetailedPrepared(ctx context.Context, profileID, digest string, content proto.ProfileContent, prep *PreparedPlugins) (SyncOutcome, error) {
	if ctx != nil && ctx.Err() != nil {
		return SyncOutcome{}, ctx.Err()
	}
	if prep == nil {
		var err error
		prep, err = s.PreparePlugins(ctx, content, nil)
		if err != nil {
			return SyncOutcome{}, err
		}
		defer prep.Close()
	}
	planned := prep.planned

	s.mu.Lock()
	defer s.mu.Unlock()
	if ctx != nil && ctx.Err() != nil {
		return SyncOutcome{}, ctx.Err()
	}

	dirMode := s.effectiveDirMode()
	if err := ensureDirMode(s.managedDir, dirMode); err != nil {
		return SyncOutcome{}, err
	}

	manifest := Manifest{
		ProfileID:       profileID,
		Digest:          digest,
		Env:             content.Env,
		Skills:          content.Skills,
		Models:          make(map[string]MaterializedModelRoute),
		BackendBindings: make(map[string]MaterializedBackendBinding),
		MCPServers:      make(map[string]MaterializedMCPServer),
		Plugins:         make([]MaterializedPlugin, 0, len(content.Plugins)),
	}

	var warnings []string
	if content.ModelConfig != nil {
		for route, spec := range content.ModelConfig.Providers {
			manifest.Models[route] = MaterializedModelRoute{
				API:               spec.API,
				BaseURL:           fmt.Sprintf("http://127.0.0.1:18080/_llm/%s", url.PathEscape(route)),
				PlaceholderAPIKey: placeholderKey,
				Models:            spec.Models,
			}
		}
		for backend, rawBinding := range content.ModelConfig.BackendBindings {
			var b MaterializedBackendBinding
			if json.Unmarshal(rawBinding, &b) == nil && b.Provider != "" && b.Model != "" {
				normBackend := string(proto.NormalizeBackend(proto.BackendName(backend)))
				manifest.BackendBindings[normBackend] = b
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
		if srv.Transport == "stdio" && len(srv.Env) > 0 {
			envCopy := make(map[string]string, len(srv.Env))
			for k, v := range srv.Env {
				envCopy[k] = v
			}
			entry.Env = envCopy
		}
		if srv.Transport == "stdio" && len(srv.Credentials) > 0 {
			warnings = append(warnings, fmt.Sprintf("mcp_servers.%s: stdio credentials are not materialized to disk (I10); use HTTP MCP via Egress Gateway", name))
		}
		if srv.Transport != "stdio" {
			entry.URL = fmt.Sprintf("http://127.0.0.1:18080/_mcp/%s", url.PathEscape(name))
		}
		manifest.MCPServers[name] = entry
	}

	var pluginFailures []proto.PluginSyncFailure
	var stagedPlugins []stagedPluginPublish
	var reusedPlugins []stagedPluginPublish
	var stagedFiles []stagedFile
	pluginsProjected := 0
	activeGens := make(map[string]string)
	committed := false
	defer func() {
		if committed {
			return
		}
		for _, sf := range stagedFiles {
			_ = os.Remove(sf.tmpPath)
		}
		for _, sp := range stagedPlugins {
			_ = os.RemoveAll(sp.genDir)
			_ = os.Remove(filepath.Dir(sp.genDir))
		}
	}()

	// Phase 1b: place pre-fetched plugin generations into unreferenced plugin-store/<asset>/<gen> dirs.
	// Nothing live (plugins/<asset> symlinks, old generations, or projections) changes yet.
	for i, pp := range planned {
		pl := pp.spec
		mp := MaterializedPlugin{
			Name:        pl.Name,
			Backend:     pl.Backend,
			SourceKind:  pl.SourceKind,
			Host:        pp.host,
			Repo:        pp.repo,
			Ref:         pl.Ref,
			Source:      pl.Source,
			Marketplace: pl.Marketplace,
			GitGateway:  pp.gitGateway,
			Enabled:     pp.enabled,
			Config:      pl.Config,
		}
		projected := pp.enabled
		if pp.enabled && s.fetcher != nil && pp.cloneURL != "" && !isSyntheticTestHost(pp.fetchHost) {
			res := prep.results[i]
			if res.commitErr != nil {
				return SyncOutcome{}, res.commitErr
			}
			var pub stagedPluginPublish
			fetchErr := res.fetchErr
			if fetchErr == nil && res.stageGenDir != "" {
				var placeErr error
				pub, placeErr = s.placeGenerationInStore(res.stageGenDir, pp.assetName, res.meta, dirMode, true)
				res.stageGenDir = ""
				prep.results[i] = res
				if placeErr != nil {
					return SyncOutcome{}, fmt.Errorf("stage plugin %q generation: %w", pl.Name, placeErr)
				}
			}
			if fetchErr != nil {
				if existingGen, existingMeta, ok := readVerifiedPublishedGen(s.managedDir, pp.assetName, pl.SourceKind, pp.cloneURL, pl.Ref, dirMode); ok {
					activeGens[pp.assetName] = existingGen
					reusedPlugins = append(reusedPlugins, stagedPluginPublish{
						assetName: pp.assetName,
						genID:     existingGen,
						genDir:    filepath.Join(s.managedDir, "plugin-store", pp.assetName, existingGen),
						meta:      existingMeta,
					})
					mp.LocalPath = "/etc/agent-studio/managed/plugins/" + pp.assetName
					warnings = append(warnings, fmt.Sprintf("plugin %s refresh warning (reusing verified cached checkout): %v", pl.Name, fetchErr))
					pluginFailures = append(pluginFailures, proto.PluginSyncFailure{Name: pl.Name, Reason: "cache-reused", ReusedCache: true, Error: fetchErr.Error()})
				} else if hydrated, ok := s.stageHydrateFromHostCache(pp, dirMode); ok {
					stagedPlugins = append(stagedPlugins, hydrated)
					activeGens[pp.assetName] = hydrated.genID
					mp.LocalPath = "/etc/agent-studio/managed/plugins/" + pp.assetName
					warnings = append(warnings, fmt.Sprintf("plugin %s refresh warning (hydrated from host cache): %v", pl.Name, fetchErr))
					pluginFailures = append(pluginFailures, proto.PluginSyncFailure{Name: pl.Name, Reason: "cache-reused", ReusedCache: true, Error: fetchErr.Error()})
				} else if hasPublishedPlugin(s.managedDir, pp.assetName) {
					// #48: never commit & prune a working previously-published plugin when an upgrade fetch fails.
					return SyncOutcome{}, fmt.Errorf("plugin-fetch-failed: plugin %q upgrade fetch failed (preserving existing checkout): %w", pl.Name, fetchErr)
				} else {
					projected = false
					warnings = append(warnings, fmt.Sprintf("plugin %s sync warning: %v", pl.Name, fetchErr))
					pluginFailures = append(pluginFailures, proto.PluginSyncFailure{Name: pl.Name, Reason: "fetch-failed", ReusedCache: false, Error: fetchErr.Error()})
				}
			} else {
				stagedPlugins = append(stagedPlugins, pub)
				activeGens[pp.assetName] = pub.genID
				mp.LocalPath = "/etc/agent-studio/managed/plugins/" + pp.assetName
			}
		}
		if projected {
			pluginsProjected++
		}
		manifest.Plugins = append(manifest.Plugins, mp)
	}

	// Phase 2: stage ALL projection & manifest files to disk BEFORE flipping any live symlink or file.
	skillsDir := filepath.Join(s.managedDir, "skills")
	if err := ensureDirMode(skillsDir, dirMode); err != nil {
		return SyncOutcome{}, err
	}
	sfSkills, err := stageJSONAtomic(filepath.Join(skillsDir, "index.json"), map[string]any{"skills": manifest.Skills})
	if err != nil {
		return SyncOutcome{}, err
	}
	stagedFiles = append(stagedFiles, sfSkills)
	backendStaged, err := s.stageBackendProjections(dirMode, manifest, content)
	if err != nil {
		return SyncOutcome{}, err
	}
	stagedFiles = append(stagedFiles, backendStaged...)
	for _, item := range []struct {
		name string
		val  any
	}{
		{"models.json", manifest.Models},
		{"mcp-servers.json", manifest.MCPServers},
		{"plugins.json", manifest.Plugins},
		{"manifest.json", manifest},
	} {
		sf, sErr := stageJSONAtomic(filepath.Join(s.managedDir, item.name), item.val)
		if sErr != nil {
			return SyncOutcome{}, sErr
		}
		stagedFiles = append(stagedFiles, sf)
	}

	// Commit point: abort cleanly before flipping any live symlink/file if the caller already disconnected.
	if ctx != nil && ctx.Err() != nil {
		return SyncOutcome{}, ctx.Err()
	}
	// Swap all staged plugin symlinks and staged projection files while keeping
	// backups of EVERY replaced file and legacy plugin directory until ALL swaps succeed.
	var swapped []swappedEntry
	if len(stagedPlugins) > 0 {
		pluginsDir := filepath.Join(s.managedDir, "plugins")
		if err := ensureDirMode(pluginsDir, dirMode); err != nil {
			return SyncOutcome{}, err
		}
		for _, pub := range stagedPlugins {
			pubPath := filepath.Join(pluginsDir, pub.assetName)
			prev, swapErr := replaceSymlinkKeepingBackup(pluginsDir, pubPath, pub.relTarget)
			if swapErr != nil {
				rollbackSwappedEntries(swapped)
				return SyncOutcome{}, fmt.Errorf("publish plugin %q symlink: %w", pub.assetName, swapErr)
			}
			swapped = append(swapped, prev)
		}
	}
	for _, sf := range stagedFiles {
		prev, bakErr := backupExistingRegularFile(sf.targetPath)
		if bakErr != nil {
			rollbackSwappedEntries(swapped)
			return SyncOutcome{}, bakErr
		}
		if renameErr := os.Rename(sf.tmpPath, sf.targetPath); renameErr != nil {
			if prev.kind == prevBackup && prev.backupPath != "" {
				_ = os.Remove(prev.backupPath)
			}
			rollbackSwappedEntries(swapped)
			return SyncOutcome{}, renameErr
		}
		swapped = append(swapped, prev)
	}
	committed = true
	cleanupSwappedBackups(swapped)
	// Mirror committed Codex config in-place into .live-config.toml (preserving inode for container RO bind mounts, #58)
	// and align managed tree group ownership to unprivileged studio GID 10001 when running as root.
	if mirrorErr := mirrorFileInPlace(filepath.Join(s.managedDir, "backends", "codex", "config.toml"), filepath.Join(s.managedDir, "backends", "codex", ".live-config.toml"), 0o640); mirrorErr != nil {
		warnings = append(warnings, fmt.Sprintf("codex live config mirror warning: %v", mirrorErr))
		log.Printf("agent-studio-daemon: mirror live codex config failed: %v", mirrorErr)
	}
	chownTreeGroup(s.managedDir, managedGroupID)

	out := SyncOutcome{
		PluginsSynced:    len(manifest.Plugins),
		PluginsProjected: pluginsProjected,
		Warnings:         warnings,
		PluginFailures:   pluginFailures,
	}
	// Phase 3: mirror verified gens to host cache, prune superseded gens, and revoke removed/disabled plugins.
	if revokeErr := s.postCommitPruneAndRevoke(activeGens, stagedPlugins, reusedPlugins); revokeErr != nil {
		return out, revokeErr
	}
	return out, nil
}
