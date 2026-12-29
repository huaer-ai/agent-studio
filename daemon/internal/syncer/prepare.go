package syncer

import (
	"context"
	"fmt"
	"os"
	"path/filepath"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

type preparedPluginResult struct {
	stageGenDir string
	meta        pluginCacheMeta
	fetchErr    error
	commitErr   error
}

// PreparedPlugins holds Phase-1 remote git-fetched plugin staging directories built OUTSIDE
// Syncer.mu and Server.profileSyncMu so slow network fetches never block fast control RPCs (DistSys-P1-8).
type PreparedPlugins struct {
	planned []plannedPlugin
	dirMode os.FileMode
	results map[int]preparedPluginResult
}

// Close removes any unconsumed temporary staging directories if SyncDetailedPrepared is aborted early.
func (p *PreparedPlugins) Close() {
	if p == nil {
		return
	}
	for k, r := range p.results {
		if r.stageGenDir != "" {
			_ = os.RemoveAll(r.stageGenDir)
			r.stageGenDir = ""
			p.results[k] = r
		}
	}
}

// PreparePlugins executes Phase-1 remote plugin fetches into private `.tmp/plugin-gen-*` directories
// without holding Syncer.mu. Callers MUST defer Close() on the returned handle.
func (s *Syncer) PreparePlugins(ctx context.Context, content proto.ProfileContent, resolveSecret func(ref string) string) (*PreparedPlugins, error) {
	planned, err := planPlugins(content.Plugins)
	if err != nil {
		return nil, err
	}
	dirMode := s.effectiveDirMode()
	prep := &PreparedPlugins{
		planned: planned,
		dirMode: dirMode,
		results: make(map[int]preparedPluginResult, len(planned)),
	}
	if s.fetcher == nil {
		return prep, nil
	}
	for i, pp := range planned {
		if ctx != nil && ctx.Err() != nil {
			prep.Close()
			return nil, ctx.Err()
		}
		if !pp.enabled || pp.cloneURL == "" || isSyntheticTestHost(pp.fetchHost) {
			continue
		}
		var token string
		if resolveSecret != nil && pp.spec.CredentialRef != "" {
			token = resolveSecret(pp.spec.CredentialRef)
		}
		authHdr := buildGitAuthHeader(pp.spec.SourceKind, token)
		fetcher := s.fetcher
		isGitFetcher := false
		switch gf := fetcher.(type) {
		case GitFetcher:
			isGitFetcher = true
			if gf.DirMode == 0 {
				gf.DirMode = dirMode
				fetcher = gf
			}
		case *GitFetcher:
			isGitFetcher = true
			if gf != nil && gf.DirMode == 0 {
				cp := *gf
				cp.DirMode = dirMode
				fetcher = cp
			}
		}
		prep.results[i] = s.fetchPluginToTempDir(ctx, fetcher, isGitFetcher, dirMode, pp, authHdr)
	}
	return prep, nil
}

func (s *Syncer) fetchPluginToTempDir(
	ctx context.Context,
	fetcher Fetcher,
	isGitFetcher bool,
	dirMode os.FileMode,
	pp plannedPlugin,
	authHdr string,
) preparedPluginResult {
	tmpRoot := filepath.Join(s.effectiveCacheDir(), ".tmp")
	if err := ensureDirMode(tmpRoot, 0o700); err != nil {
		return preparedPluginResult{commitErr: err}
	}
	stageGenDir, err := os.MkdirTemp(tmpRoot, "plugin-gen-*")
	if err != nil {
		return preparedPluginResult{commitErr: err}
	}
	keep := false
	defer func() {
		if !keep {
			_ = os.RemoveAll(stageGenDir)
		}
	}()

	stageTreeDir := filepath.Join(stageGenDir, "tree")
	fetchCtx := withAllowPrivateRFC1918(ctx, pp.spec.SourceKind == "gitlab")
	if err := fetcher.SyncGit(fetchCtx, stageTreeDir, pp.cloneURL, pp.spec.Ref, authHdr); err != nil {
		return preparedPluginResult{fetchErr: err}
	}
	if !isGitFetcher {
		if err := normalizePluginTreePermissions(stageTreeDir, dirMode); err != nil {
			return preparedPluginResult{commitErr: fmt.Errorf("normalize plugin %q permissions: %w", pp.spec.Name, err)}
		}
	}
	meta := pluginCacheMeta{
		Name:       pp.spec.Name,
		SourceKind: pp.spec.SourceKind,
		CloneURL:   pp.cloneURL,
		Ref:        pp.spec.Ref,
	}
	metaPath := filepath.Join(stageGenDir, "meta.json")
	if s.writePluginMetaFn != nil {
		if err := s.writePluginMetaFn(metaPath, meta); err != nil {
			return preparedPluginResult{commitErr: fmt.Errorf("write plugin %q cache metadata: %w", pp.spec.Name, err)}
		}
	} else if err := writeJSONAtomic(metaPath, meta); err != nil {
		return preparedPluginResult{commitErr: fmt.Errorf("write plugin %q cache metadata: %w", pp.spec.Name, err)}
	}
	if err := os.Chmod(stageGenDir, dirMode); err != nil {
		return preparedPluginResult{commitErr: err}
	}
	keep = true
	return preparedPluginResult{stageGenDir: stageGenDir, meta: meta}
}
