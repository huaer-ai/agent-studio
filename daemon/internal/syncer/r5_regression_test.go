package syncer

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestR5RootfulSyncerPrePublishGroupOwnership(t *testing.T) {
	prevIsRoot := syncerIsRoot
	prevChown := chownGroupFn
	prevChownFile := chownFileGroupFn
	t.Cleanup(func() {
		syncerIsRoot = prevIsRoot
		chownGroupFn = prevChown
		chownFileGroupFn = prevChownFile
	})

	var mu sync.Mutex
	chownedPaths := make(map[string]int)
	chownedFiles := make(map[string]int)
	var prePublishManifestOK, prePublishPluginOK, prePublishMirrorOK bool

	tmp := t.TempDir()
	managedDir := filepath.Join(tmp, "managed")
	manifestPath := filepath.Join(managedDir, "manifest.json")
	pluginLinkPath := filepath.Join(managedDir, "plugins", "demo-plug")
	liveCodexPath := filepath.Join(managedDir, "backends", "codex", ".live-config.toml")

	syncerIsRoot = func() bool { return true }
	chownGroupFn = func(path string, gid int) error {
		mu.Lock()
		chownedPaths[path] = gid
		if strings.Contains(path, string(filepath.Separator)+"plugin-store"+string(filepath.Separator)+"demo-plug"+string(filepath.Separator)) &&
			strings.HasSuffix(path, "plugin.json") {
			if _, err := os.Lstat(pluginLinkPath); os.IsNotExist(err) {
				prePublishPluginOK = true
			}
		}
		mu.Unlock()
		return nil
	}
	chownFileGroupFn = func(f *os.File, gid int) error {
		name := f.Name()
		mu.Lock()
		chownedFiles[name] = gid
		base := filepath.Base(name)
		if strings.HasPrefix(base, ".manifest.json.tmp-") {
			if _, err := os.Lstat(manifestPath); os.IsNotExist(err) {
				prePublishManifestOK = true
			}
		}
		if strings.HasPrefix(base, "..live-config.toml.tmp-") {
			if _, err := os.Lstat(liveCodexPath); os.IsNotExist(err) {
				prePublishMirrorOK = true
			}
		}
		mu.Unlock()
		return nil
	}

	// 1. ensureDirMode chowns intermediate newly created directories AND target to GID 10001.
	nested := filepath.Join(tmp, "dirs", "a", "b")
	if err := ensureDirMode(nested, 0o750); err != nil {
		t.Fatalf("ensureDirMode failed: %v", err)
	}
	for _, d := range []string{filepath.Join(tmp, "dirs"), filepath.Join(tmp, "dirs", "a"), nested} {
		if chownedPaths[d] != managedGroupID {
			t.Fatalf("ensureDirMode did not chown %s to GID %d (got %d)", d, managedGroupID, chownedPaths[d])
		}
	}

	// 2. Full SyncDetailed with plugin: verify pre-publish GID 10001 on staged manifest, plugin genDir, and .live-config.toml.
	ff := &fakeFetcher{}
	s := New(managedDir).WithFetcher(ff)
	content := proto.ProfileContent{
		Plugins: []proto.PluginSpec{
			{Name: "demo-plug", Backend: "opencode", SourceKind: "github", Repo: "org/demo-plug", Ref: "main"},
		},
	}
	if _, err := s.SyncDetailed(context.Background(), "p-r5", "d-r5-1", content, nil); err != nil {
		t.Fatalf("SyncDetailed failed: %v", err)
	}
	if !prePublishManifestOK {
		t.Fatal("staged manifest temp file was NOT chowned to GID 10001 before publish")
	}
	if !prePublishPluginOK {
		t.Fatal("plugin generation tree was NOT chowned to GID 10001 before plugins/<asset> symlink publish")
	}
	if !prePublishMirrorOK {
		t.Fatal("new .live-config.toml temp file was NOT chowned to GID 10001 before rename publish")
	}
	for _, d := range []string{
		managedDir,
		filepath.Join(managedDir, "skills"),
		filepath.Join(managedDir, "plugins"),
		filepath.Join(managedDir, "plugin-store"),
		filepath.Join(managedDir, "backends", "codex"),
	} {
		if chownedPaths[d] != managedGroupID {
			t.Fatalf("directory %s was not chowned to GID %d", d, managedGroupID)
		}
	}

	// 3. Second mirrorFileInPlace preserves existing inode AND still applies GID 10001 chown.
	beforeInfo, err := os.Stat(liveCodexPath)
	if err != nil {
		t.Fatalf("stat .live-config.toml: %v", err)
	}
	beforeIno := beforeInfo.Sys().(*syscall.Stat_t).Ino
	chownedFiles[liveCodexPath] = 0
	if err := mirrorFileInPlace(filepath.Join(managedDir, "backends", "codex", "config.toml"), liveCodexPath, 0o640); err != nil {
		t.Fatalf("second mirrorFileInPlace failed: %v", err)
	}
	afterInfo, err := os.Stat(liveCodexPath)
	if err != nil {
		t.Fatalf("stat .live-config.toml after update: %v", err)
	}
	if afterInfo.Sys().(*syscall.Stat_t).Ino != beforeIno {
		t.Fatal("second mirrorFileInPlace replaced inode instead of updating in-place")
	}
	if chownedFiles[liveCodexPath] != managedGroupID {
		t.Fatalf("in-place mirrorFileInPlace did not chown existing file to GID %d", managedGroupID)
	}
}
