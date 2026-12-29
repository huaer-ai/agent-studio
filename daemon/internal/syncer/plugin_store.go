package syncer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// ErrRevocationIncomplete is returned when a new Profile committed to disk cleanly,
// but pruning/revoking one or more removed/disabled plugin directories failed and must be retried.
var ErrRevocationIncomplete = errors.New("plugin-revocation-incomplete")

type pluginCacheMeta struct {
	Name       string `json:"name"`
	SourceKind string `json:"source_kind"`
	CloneURL   string `json:"clone_url"`
	Ref        string `json:"ref"`
}

type stagedPluginPublish struct {
	assetName string
	genID     string
	genDir    string
	relTarget string
	meta      pluginCacheMeta
	fresh     bool
}

func (s *Syncer) effectiveCacheDir() string {
	if s.cacheDir != "" {
		return s.cacheDir
	}
	clean := filepath.Clean(s.managedDir)
	return filepath.Join(filepath.Dir(clean), "."+filepath.Base(clean)+"-plugin-cache")
}

// stagePluginGeneration clones a plugin into an isolated staging directory outside managedDir,
// writes its paired meta.json in the same generation directory, and moves that immutable generation
// into managedDir/plugin-store/<asset>/<genID> WITHOUT switching plugins/<asset> or pruning old gens.
func (s *Syncer) stagePluginGeneration(
	ctx context.Context,
	fetcher Fetcher,
	isGitFetcher bool,
	dirMode os.FileMode,
	pp plannedPlugin,
	authHdr string,
) (pub stagedPluginPublish, fetchErr error, commitErr error) {
	tmpRoot := filepath.Join(s.effectiveCacheDir(), ".tmp")
	if err := ensureDirMode(tmpRoot, 0o700); err != nil {
		return stagedPluginPublish{}, nil, err
	}
	stageGenDir, err := os.MkdirTemp(tmpRoot, "plugin-gen-*")
	if err != nil {
		return stagedPluginPublish{}, nil, err
	}
	defer func() { _ = os.RemoveAll(stageGenDir) }()

	stageTreeDir := filepath.Join(stageGenDir, "tree")
	fetchCtx := withAllowPrivateRFC1918(ctx, pp.spec.SourceKind == "gitlab")
	if err := fetcher.SyncGit(fetchCtx, stageTreeDir, pp.cloneURL, pp.spec.Ref, authHdr); err != nil {
		return stagedPluginPublish{}, err, nil
	}
	if !isGitFetcher {
		if err := normalizePluginTreePermissions(stageTreeDir, dirMode); err != nil {
			return stagedPluginPublish{}, nil, fmt.Errorf("normalize plugin %q permissions: %w", pp.spec.Name, err)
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
			return stagedPluginPublish{}, nil, fmt.Errorf("write plugin %q cache metadata: %w", pp.spec.Name, err)
		}
	} else if err := writeJSONAtomic(metaPath, meta); err != nil {
		return stagedPluginPublish{}, nil, fmt.Errorf("write plugin %q cache metadata: %w", pp.spec.Name, err)
	}
	if err := os.Chmod(stageGenDir, dirMode); err != nil {
		return stagedPluginPublish{}, nil, err
	}
	pub, err = s.placeGenerationInStore(stageGenDir, pp.assetName, meta, dirMode, true)
	if err != nil {
		return stagedPluginPublish{}, nil, fmt.Errorf("stage plugin %q generation: %w", pp.spec.Name, err)
	}
	return pub, nil, nil
}

func (s *Syncer) placeGenerationInStore(srcGenDir, assetName string, meta pluginCacheMeta, dirMode os.FileMode, move bool) (stagedPluginPublish, error) {
	storeRoot := filepath.Join(s.managedDir, "plugin-store")
	assetStoreDir := filepath.Join(storeRoot, assetName)
	for _, d := range []string{storeRoot, assetStoreDir} {
		if err := ensureDirMode(d, dirMode); err != nil {
			return stagedPluginPublish{}, err
		}
	}
	tok, err := randomToken(12)
	if err != nil {
		return stagedPluginPublish{}, err
	}
	genID := "g-" + tok
	genDir := filepath.Join(assetStoreDir, genID)
	if move {
		if err := os.Rename(srcGenDir, genDir); err != nil {
			if copyErr := copyDirNoSymlinkFollow(srcGenDir, genDir, dirMode); copyErr != nil {
				_ = os.RemoveAll(genDir)
				return stagedPluginPublish{}, err
			}
		}
	} else {
		if err := copyDirNoSymlinkFollow(srcGenDir, genDir, dirMode); err != nil {
			_ = os.RemoveAll(genDir)
			return stagedPluginPublish{}, err
		}
	}
	if err := os.Chmod(genDir, dirMode); err != nil {
		_ = os.RemoveAll(genDir)
		return stagedPluginPublish{}, err
	}
	if err := normalizePluginTreePermissions(filepath.Join(genDir, "tree"), dirMode); err != nil {
		_ = os.RemoveAll(genDir)
		return stagedPluginPublish{}, err
	}
	if err := os.Chmod(filepath.Join(genDir, "meta.json"), 0o640); err != nil {
		_ = os.RemoveAll(genDir)
		return stagedPluginPublish{}, err
	}
	chownTreeGroup(genDir, managedGroupID)
	return stagedPluginPublish{
		assetName: assetName,
		genID:     genID,
		genDir:    genDir,
		relTarget: filepath.Join("..", "plugin-store", assetName, genID, "tree"),
		meta:      meta,
		fresh:     move,
	}, nil
}

// stageHydrateFromHostCache hydrates an enabled plugin from the out-of-mount host cache when
// it is not currently published inside managedDir (e.g. re-enabled while temporarily offline).
func (s *Syncer) stageHydrateFromHostCache(pp plannedPlugin, dirMode os.FileMode) (stagedPluginPublish, bool) {
	cacheGen := filepath.Join(s.effectiveCacheDir(), "assets", pp.assetName)
	meta, ok := verifyGenerationDir(cacheGen, pp.spec.SourceKind, pp.cloneURL, pp.spec.Ref)
	if !ok {
		return stagedPluginPublish{}, false
	}
	pub, err := s.placeGenerationInStore(cacheGen, pp.assetName, meta, dirMode, false)
	if err != nil {
		return stagedPluginPublish{}, false
	}
	return pub, true
}

func verifyGenerationDir(genDir, sourceKind, cloneURL, ref string) (pluginCacheMeta, bool) {
	treeDir := filepath.Join(genDir, "tree")
	metaPath := filepath.Join(genDir, "meta.json")
	for _, dirPath := range []string{genDir, treeDir} {
		st, err := os.Lstat(dirPath)
		if err != nil || st.Mode()&fs.ModeSymlink != 0 || !st.IsDir() {
			return pluginCacheMeta{}, false
		}
	}
	raw, err := os.ReadFile(metaPath)
	if err != nil {
		return pluginCacheMeta{}, false
	}
	var meta pluginCacheMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		return pluginCacheMeta{}, false
	}
	if meta.SourceKind != sourceKind || meta.CloneURL != cloneURL || meta.Ref != ref {
		return pluginCacheMeta{}, false
	}
	return meta, true
}

// readVerifiedPublishedGen verifies that managedDir/plugins/<assetName> currently points to
// an immutable generation in managedDir/plugin-store/<assetName>/<gen>/tree matching (sourceKind, cloneURL, ref).
func readVerifiedPublishedGen(managedDir, assetName, sourceKind, cloneURL, ref string, dirMode os.FileMode) (string, pluginCacheMeta, bool) {
	publicPath := filepath.Join(managedDir, "plugins", assetName)
	target, err := os.Readlink(publicPath)
	if err != nil {
		return "", pluginCacheMeta{}, false
	}
	prefix := filepath.Join("..", "plugin-store", assetName) + string(filepath.Separator)
	suffix := string(filepath.Separator) + "tree"
	if !strings.HasPrefix(target, prefix) || !strings.HasSuffix(target, suffix) {
		return "", pluginCacheMeta{}, false
	}
	genID := strings.TrimSuffix(strings.TrimPrefix(target, prefix), suffix)
	if genID == "" || strings.Contains(genID, string(filepath.Separator)) || genID == "." || genID == ".." {
		return "", pluginCacheMeta{}, false
	}
	storeRoot := filepath.Join(managedDir, "plugin-store")
	assetStoreDir := filepath.Join(storeRoot, assetName)
	genDir := filepath.Join(assetStoreDir, genID)
	meta, ok := verifyGenerationDir(genDir, sourceKind, cloneURL, ref)
	if !ok {
		return "", pluginCacheMeta{}, false
	}
	for _, dirPath := range []string{filepath.Join(managedDir, "plugins"), storeRoot, assetStoreDir, genDir} {
		if err := os.Chmod(dirPath, dirMode); err != nil {
			return "", pluginCacheMeta{}, false
		}
	}
	if err := os.Chmod(filepath.Join(genDir, "meta.json"), 0o640); err != nil {
		return "", pluginCacheMeta{}, false
	}
	if err := normalizePluginTreePermissions(filepath.Join(genDir, "tree"), dirMode); err != nil {
		return "", pluginCacheMeta{}, false
	}
	chownTreeGroup(genDir, managedGroupID)
	return genID, meta, true
}

// replaceSymlinkKeepingBackup atomically replaces publicPath with a symlink to relTarget while
// keeping any replaced legacy real directory/file backed up until the caller finishes the whole commit.
func replaceSymlinkKeepingBackup(linkTmpRoot, publicPath, relTarget string) (swappedEntry, error) {
	tok, err := randomToken(8)
	if err != nil {
		return swappedEntry{}, err
	}
	tmpLink := filepath.Join(linkTmpRoot, ".link-"+tok)
	if err := os.Symlink(relTarget, tmpLink); err != nil {
		return swappedEntry{}, err
	}
	cleanupLink := true
	defer func() {
		if cleanupLink {
			_ = os.Remove(tmpLink)
		}
	}()
	st, statErr := os.Lstat(publicPath)
	if os.IsNotExist(statErr) {
		if err := os.Rename(tmpLink, publicPath); err != nil {
			return swappedEntry{}, err
		}
		cleanupLink = false
		return swappedEntry{path: publicPath, kind: prevAbsent}, nil
	}
	if statErr != nil {
		return swappedEntry{}, statErr
	}
	if st.Mode()&fs.ModeSymlink != 0 {
		oldTarget, rErr := os.Readlink(publicPath)
		if rErr != nil {
			return swappedEntry{}, rErr
		}
		if err := os.Rename(tmpLink, publicPath); err != nil {
			return swappedEntry{}, err
		}
		cleanupLink = false
		return swappedEntry{path: publicPath, kind: prevSymlink, oldTarget: oldTarget}, nil
	}
	// Legacy real directory or regular file: move to sibling backup and keep until whole-Profile commit succeeds!
	legacyBackup := filepath.Join(linkTmpRoot, ".legacy-"+tok)
	if err := os.Rename(publicPath, legacyBackup); err != nil {
		return swappedEntry{}, err
	}
	if err := os.Rename(tmpLink, publicPath); err != nil {
		_ = os.Rename(legacyBackup, publicPath)
		return swappedEntry{}, err
	}
	cleanupLink = false
	return swappedEntry{path: publicPath, kind: prevBackup, backupPath: legacyBackup}, nil
}

// mirrorGenDirToHostCache copies a verified plugin generation into the out-of-mount host cache (0700).
func (s *Syncer) mirrorGenDirToHostCache(assetName, genDir string) {
	assetsRoot := filepath.Join(s.effectiveCacheDir(), "assets")
	tmpRoot := filepath.Join(s.effectiveCacheDir(), ".tmp")
	if err := ensureDirMode(assetsRoot, 0o700); err != nil {
		return
	}
	if err := ensureDirMode(tmpRoot, 0o700); err != nil {
		return
	}
	stage, err := os.MkdirTemp(tmpRoot, "cache-mirror-*")
	if err != nil {
		return
	}
	if err := copyDirNoSymlinkFollow(genDir, stage, 0o700); err != nil {
		_ = os.RemoveAll(stage)
		return
	}
	dest := filepath.Join(assetsRoot, assetName)
	if err := swapDirectory(stage, dest); err != nil {
		_ = os.RemoveAll(stage)
	}
}

// ensureCachedGenDir ensures an already-verified generation (e.g. upgraded from pre-cache daemon)
// is mirrored to the out-of-mount host cache before any revocation deletes it from managedDir.
func (s *Syncer) ensureCachedGenDir(assetName, genDir string, meta pluginCacheMeta) {
	cacheGen := filepath.Join(s.effectiveCacheDir(), "assets", assetName)
	if _, ok := verifyGenerationDir(cacheGen, meta.SourceKind, meta.CloneURL, meta.Ref); ok {
		return
	}
	s.mirrorGenDirToHostCache(assetName, genDir)
}

// preserveUncachedAssetBeforeRevoke mirrors a verified generation from managedDir/plugin-store/<asset>
// into the out-of-mount host cache if no valid cache entry exists yet (handles upgrade -> immediate disable).
func (s *Syncer) preserveUncachedAssetBeforeRevoke(assetName, assetDir string) {
	cacheGen := filepath.Join(s.effectiveCacheDir(), "assets", assetName)
	if raw, err := os.ReadFile(filepath.Join(cacheGen, "meta.json")); err == nil {
		var cm pluginCacheMeta
		if json.Unmarshal(raw, &cm) == nil && cm.CloneURL != "" {
			if _, ok := verifyGenerationDir(cacheGen, cm.SourceKind, cm.CloneURL, cm.Ref); ok {
				return
			}
		}
	}
	// Prefer the currently published generation referenced by plugins/<assetName> when present.
	if linkTarget, err := os.Readlink(filepath.Join(s.managedDir, "plugins", assetName)); err == nil {
		prefix := filepath.Join("..", "plugin-store", assetName) + string(filepath.Separator)
		suffix := string(filepath.Separator) + "tree"
		if strings.HasPrefix(linkTarget, prefix) && strings.HasSuffix(linkTarget, suffix) {
			genID := strings.TrimSuffix(strings.TrimPrefix(linkTarget, prefix), suffix)
			genDir := filepath.Join(assetDir, genID)
			if raw, rErr := os.ReadFile(filepath.Join(genDir, "meta.json")); rErr == nil {
				var meta pluginCacheMeta
				if json.Unmarshal(raw, &meta) == nil && meta.CloneURL != "" {
					if _, ok := verifyGenerationDir(genDir, meta.SourceKind, meta.CloneURL, meta.Ref); ok {
						s.mirrorGenDirToHostCache(assetName, genDir)
						return
					}
				}
			}
		}
	}
	gens, err := os.ReadDir(assetDir)
	if err != nil {
		return
	}
	for _, g := range gens {
		if !g.IsDir() {
			continue
		}
		genDir := filepath.Join(assetDir, g.Name())
		raw, rErr := os.ReadFile(filepath.Join(genDir, "meta.json"))
		if rErr != nil {
			continue
		}
		var meta pluginCacheMeta
		if json.Unmarshal(raw, &meta) != nil || meta.CloneURL == "" {
			continue
		}
		if _, ok := verifyGenerationDir(genDir, meta.SourceKind, meta.CloneURL, meta.Ref); ok {
			s.mirrorGenDirToHostCache(assetName, genDir)
			return
		}
	}
}

func (s *Syncer) effectiveRemoveAll(path string) error {
	if s.removeAllFn != nil {
		return s.removeAllFn(path)
	}
	return os.RemoveAll(path)
}

// postCommitPruneAndRevoke runs ONLY after the entire Profile has committed cleanly:
// it mirrors verified generations to out-of-mount host cache, prunes superseded generations, and
// deletes all revoked/disabled plugins from managedDir/plugins and managedDir/plugin-store.
// Any failure enumerating or removing revoked paths is returned so callers never believe revocation succeeded.
func (s *Syncer) postCommitPruneAndRevoke(activeGens map[string]string, staged []stagedPluginPublish, reused []stagedPluginPublish) error {
	for _, pub := range staged {
		if pub.fresh {
			s.mirrorGenDirToHostCache(pub.assetName, pub.genDir)
		}
	}
	for _, r := range reused {
		s.ensureCachedGenDir(r.assetName, r.genDir, r.meta)
	}
	var revokeErrs []error
	storeRoot := filepath.Join(s.managedDir, "plugin-store")
	if assets, err := os.ReadDir(storeRoot); err != nil {
		if !os.IsNotExist(err) {
			revokeErrs = append(revokeErrs, fmt.Errorf("list plugin-store: %w", err))
		}
	} else {
		for _, asset := range assets {
			assetDir := filepath.Join(storeRoot, asset.Name())
			keepGen, keep := activeGens[asset.Name()]
			if !keep {
				s.preserveUncachedAssetBeforeRevoke(asset.Name(), assetDir)
				if rmErr := s.effectiveRemoveAll(assetDir); rmErr != nil {
					revokeErrs = append(revokeErrs, fmt.Errorf("revoke plugin-store/%s: %w", asset.Name(), rmErr))
				}
				continue
			}
			gens, gErr := os.ReadDir(assetDir)
			if gErr != nil {
				if !os.IsNotExist(gErr) {
					revokeErrs = append(revokeErrs, fmt.Errorf("list plugin-store/%s: %w", asset.Name(), gErr))
				}
				continue
			}
			for _, g := range gens {
				if g.Name() != keepGen {
					if rmErr := s.effectiveRemoveAll(filepath.Join(assetDir, g.Name())); rmErr != nil {
						revokeErrs = append(revokeErrs, fmt.Errorf("prune plugin-store/%s/%s: %w", asset.Name(), g.Name(), rmErr))
					}
				}
			}
		}
	}
	pluginsDir := filepath.Join(s.managedDir, "plugins")
	if entries, err := os.ReadDir(pluginsDir); err != nil {
		if !os.IsNotExist(err) {
			revokeErrs = append(revokeErrs, fmt.Errorf("list plugins: %w", err))
		}
	} else {
		for _, entry := range entries {
			if _, keep := activeGens[entry.Name()]; !keep {
				if rmErr := s.effectiveRemoveAll(filepath.Join(pluginsDir, entry.Name())); rmErr != nil {
					revokeErrs = append(revokeErrs, fmt.Errorf("revoke plugins/%s: %w", entry.Name(), rmErr))
				}
			}
		}
	}
	// Clean any legacy managedDir/.tmp directory left by earlier daemon versions.
	if rmErr := s.effectiveRemoveAll(filepath.Join(s.managedDir, ".tmp")); rmErr != nil && !os.IsNotExist(rmErr) {
		revokeErrs = append(revokeErrs, fmt.Errorf("clean legacy managed .tmp: %w", rmErr))
	}
	if len(revokeErrs) > 0 {
		return fmt.Errorf("%w: %w", ErrRevocationIncomplete, errors.Join(revokeErrs...))
	}
	return nil
}
