package syncer

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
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

func ensureDirMode(path string, mode os.FileMode) error {
	if err := os.MkdirAll(path, mode); err != nil {
		return err
	}
	return os.Chmod(path, mode)
}

func randomToken(bytesLen int) (string, error) {
	buf := make([]byte, bytesLen)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

// writeFileAtomic writes raw bytes to a unique temp file beside path with explicit 0640 permissions
// and atomically renames it into place so leftover *.tmp files or restrictive umask never fail writes.
func writeFileAtomic(path string, raw []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err = tmp.Write(raw); err == nil {
		err = tmp.Chmod(0o640)
	}
	err = errors.Join(err, tmp.Close())
	if err == nil {
		err = os.Rename(tmpName, path)
	}
	if err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

func writeJSONAtomic(path string, value any) error {
	raw, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	return writeFileAtomic(path, raw)
}

// stageAndPublishPlugin fetches a plugin checkout into a private staging generation under
// managedDir/.tmp, writes its paired meta.json inside the SAME immutable generation directory,
// commits that generation into managedDir/plugin-store/<asset>/<gen>, and performs a single
// atomic relative symlink switch at managedDir/plugins/<asset>.
//
// Because tree/ and meta.json are committed together before the public symlink switches,
// a meta-write or publish failure NEVER leaves the live checkout out of sync with its source record.
func (s *Syncer) stageAndPublishPlugin(
	ctx context.Context,
	fetcher Fetcher,
	isGitFetcher bool,
	dirMode os.FileMode,
	pp plannedPlugin,
	authHdr string,
) (fetchErr error, commitErr error) {
	tmpRoot := filepath.Join(s.managedDir, ".tmp")
	if err := ensureDirMode(tmpRoot, 0o700); err != nil {
		return nil, err
	}
	stageGenDir, err := os.MkdirTemp(tmpRoot, "plugin-gen-*")
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(stageGenDir) }()

	stageTreeDir := filepath.Join(stageGenDir, "tree")
	if err := fetcher.SyncGit(ctx, stageTreeDir, pp.cloneURL, pp.spec.Ref, authHdr); err != nil {
		return err, nil
	}
	if !isGitFetcher {
		if err := normalizePluginTreePermissions(stageTreeDir, dirMode); err != nil {
			return nil, fmt.Errorf("normalize plugin %q permissions: %w", pp.spec.Name, err)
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
			return nil, fmt.Errorf("write plugin %q cache metadata: %w", pp.spec.Name, err)
		}
	} else if err := writeJSONAtomic(metaPath, meta); err != nil {
		return nil, fmt.Errorf("write plugin %q cache metadata: %w", pp.spec.Name, err)
	}
	if err := os.Chmod(stageGenDir, dirMode); err != nil {
		return nil, err
	}

	storeRoot := filepath.Join(s.managedDir, "plugin-store")
	assetStoreDir := filepath.Join(storeRoot, pp.assetName)
	pluginsDir := filepath.Join(s.managedDir, "plugins")
	for _, d := range []string{storeRoot, assetStoreDir, pluginsDir} {
		if err := ensureDirMode(d, dirMode); err != nil {
			return nil, err
		}
	}

	tok, err := randomToken(12)
	if err != nil {
		return nil, err
	}
	genID := "g-" + tok
	genDir := filepath.Join(assetStoreDir, genID)
	if err := os.Rename(stageGenDir, genDir); err != nil {
		return nil, fmt.Errorf("commit plugin %q generation: %w", pp.spec.Name, err)
	}

	relTarget := filepath.Join("..", "plugin-store", pp.assetName, genID, "tree")
	publicPath := filepath.Join(pluginsDir, pp.assetName)
	if err := publishPluginSymlink(tmpRoot, publicPath, relTarget); err != nil {
		_ = os.RemoveAll(genDir)
		return nil, fmt.Errorf("publish plugin %q symlink: %w", pp.spec.Name, err)
	}
	pruneOldGenerations(assetStoreDir, genID)
	return nil, nil
}

// publishPluginSymlink atomically replaces publicPath with a symlink to relTarget,
// safely upgrading legacy real directories or regular files from older daemon layouts.
func publishPluginSymlink(tmpRoot, publicPath, relTarget string) error {
	tok, err := randomToken(8)
	if err != nil {
		return err
	}
	tmpLink := filepath.Join(tmpRoot, "link-"+tok)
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
		// Upgrade path: move legacy real directory out of plugins/ before atomically placing the symlink.
		legacyBackup := filepath.Join(tmpRoot, "legacy-"+tok)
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

func pruneOldGenerations(assetStoreDir, keepGenID string) {
	entries, err := os.ReadDir(assetStoreDir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.Name() == keepGenID {
			continue
		}
		_ = os.RemoveAll(filepath.Join(assetStoreDir, entry.Name()))
	}
}

// canReusePublishedPlugin verifies that managedDir/plugins/<assetName> is a committed symlink
// into managedDir/plugin-store/<assetName>/<gen>/tree whose paired <gen>/meta.json matches
// (sourceKind, cloneURL, ref). File contents and inodes are preserved intact.
func canReusePublishedPlugin(managedDir, assetName, sourceKind, cloneURL, ref string, dirMode os.FileMode) bool {
	publicPath := filepath.Join(managedDir, "plugins", assetName)
	target, err := os.Readlink(publicPath)
	if err != nil {
		return false
	}
	prefix := filepath.Join("..", "plugin-store", assetName) + string(filepath.Separator)
	suffix := string(filepath.Separator) + "tree"
	if !strings.HasPrefix(target, prefix) || !strings.HasSuffix(target, suffix) {
		return false
	}
	genID := strings.TrimSuffix(strings.TrimPrefix(target, prefix), suffix)
	if genID == "" || strings.Contains(genID, string(filepath.Separator)) || genID == "." || genID == ".." {
		return false
	}
	storeRoot := filepath.Join(managedDir, "plugin-store")
	assetStoreDir := filepath.Join(storeRoot, assetName)
	genDir := filepath.Join(assetStoreDir, genID)
	treeDir := filepath.Join(genDir, "tree")
	metaPath := filepath.Join(genDir, "meta.json")

	for _, dirPath := range []string{genDir, treeDir} {
		st, statErr := os.Lstat(dirPath)
		if statErr != nil || st.Mode()&fs.ModeSymlink != 0 || !st.IsDir() {
			return false
		}
	}
	raw, err := os.ReadFile(metaPath)
	if err != nil {
		return false
	}
	var meta pluginCacheMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		return false
	}
	if meta.SourceKind != sourceKind || meta.CloneURL != cloneURL || meta.Ref != ref {
		return false
	}
	for _, dirPath := range []string{filepath.Join(managedDir, "plugins"), storeRoot, assetStoreDir, genDir} {
		if err := os.Chmod(dirPath, dirMode); err != nil {
			return false
		}
	}
	if err := os.Chmod(metaPath, 0o640); err != nil {
		return false
	}
	return normalizePluginTreePermissions(treeDir, dirMode) == nil
}
