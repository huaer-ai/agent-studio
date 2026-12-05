package syncer

import (
	"context"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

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
	if err := fetcher.SyncGit(ctx, stageTreeDir, pp.cloneURL, pp.spec.Ref, authHdr); err != nil {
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
func readVerifiedPublishedGen(managedDir, assetName, sourceKind, cloneURL, ref string, dirMode os.FileMode) (string, bool) {
	publicPath := filepath.Join(managedDir, "plugins", assetName)
	target, err := os.Readlink(publicPath)
	if err != nil {
		return "", false
	}
	prefix := filepath.Join("..", "plugin-store", assetName) + string(filepath.Separator)
	suffix := string(filepath.Separator) + "tree"
	if !strings.HasPrefix(target, prefix) || !strings.HasSuffix(target, suffix) {
		return "", false
	}
	genID := strings.TrimSuffix(strings.TrimPrefix(target, prefix), suffix)
	if genID == "" || strings.Contains(genID, string(filepath.Separator)) || genID == "." || genID == ".." {
		return "", false
	}
	storeRoot := filepath.Join(managedDir, "plugin-store")
	assetStoreDir := filepath.Join(storeRoot, assetName)
	genDir := filepath.Join(assetStoreDir, genID)
	if _, ok := verifyGenerationDir(genDir, sourceKind, cloneURL, ref); !ok {
		return "", false
	}
	for _, dirPath := range []string{filepath.Join(managedDir, "plugins"), storeRoot, assetStoreDir, genDir} {
		if err := os.Chmod(dirPath, dirMode); err != nil {
			return "", false
		}
	}
	if err := os.Chmod(filepath.Join(genDir, "meta.json"), 0o640); err != nil {
		return "", false
	}
	if err := normalizePluginTreePermissions(filepath.Join(genDir, "tree"), dirMode); err != nil {
		return "", false
	}
	return genID, true
}

// publishPluginSymlink atomically replaces publicPath with a symlink to relTarget,
// safely upgrading legacy real directories or regular files from older daemon layouts.
func publishPluginSymlink(linkTmpRoot, publicPath, relTarget string) error {
	tok, err := randomToken(8)
	if err != nil {
		return err
	}
	tmpLink := filepath.Join(linkTmpRoot, ".link-"+tok)
	if err := os.Symlink(relTarget, tmpLink); err != nil {
		return err
	}
	cleanupLink := true
	defer func() {
		if cleanupLink {
			_ = os.Remove(tmpLink)
		}
	}()
	if st, err := os.Lstat(publicPath); err == nil && st.Mode()&fs.ModeSymlink == 0 && st.IsDir() {
		legacyBackup := filepath.Join(linkTmpRoot, ".legacy-"+tok)
		if err := os.Rename(publicPath, legacyBackup); err != nil {
			return err
		}
		if err := os.Rename(tmpLink, publicPath); err != nil {
			_ = os.Rename(legacyBackup, publicPath)
			return err
		}
		cleanupLink = false
		_ = os.RemoveAll(legacyBackup)
		return nil
	}
	if err := os.Rename(tmpLink, publicPath); err != nil {
		return err
	}
	cleanupLink = false
	return nil
}

// mirrorToHostCache copies a committed plugin generation into the out-of-mount host cache (0700).
func (s *Syncer) mirrorToHostCache(pub stagedPluginPublish) {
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
	if err := copyDirNoSymlinkFollow(pub.genDir, stage, 0o700); err != nil {
		_ = os.RemoveAll(stage)
		return
	}
	dest := filepath.Join(assetsRoot, pub.assetName)
	if err := swapDirectory(stage, dest); err != nil {
		_ = os.RemoveAll(stage)
	}
}

// postCommitPruneAndRevoke runs ONLY after the entire Profile has committed cleanly:
// it prunes superseded generations for active plugins and deletes all revoked/disabled plugins
// from managedDir/plugins and managedDir/plugin-store so sandboxes can never read old source code.
func (s *Syncer) postCommitPruneAndRevoke(activeGens map[string]string, staged []stagedPluginPublish) {
	for _, pub := range staged {
		if pub.fresh {
			s.mirrorToHostCache(pub)
		}
	}
	pluginsDir := filepath.Join(s.managedDir, "plugins")
	if entries, err := os.ReadDir(pluginsDir); err == nil {
		for _, entry := range entries {
			if _, keep := activeGens[entry.Name()]; !keep {
				_ = os.RemoveAll(filepath.Join(pluginsDir, entry.Name()))
			}
		}
	}
	storeRoot := filepath.Join(s.managedDir, "plugin-store")
	if assets, err := os.ReadDir(storeRoot); err == nil {
		for _, asset := range assets {
			assetDir := filepath.Join(storeRoot, asset.Name())
			keepGen, keep := activeGens[asset.Name()]
			if !keep {
				_ = os.RemoveAll(assetDir)
				continue
			}
			if gens, gErr := os.ReadDir(assetDir); gErr == nil {
				for _, g := range gens {
					if g.Name() != keepGen {
						_ = os.RemoveAll(filepath.Join(assetDir, g.Name()))
					}
				}
			}
		}
	}
	// Clean any legacy managedDir/.tmp directory left by earlier daemon versions.
	_ = os.RemoveAll(filepath.Join(s.managedDir, ".tmp"))
}
