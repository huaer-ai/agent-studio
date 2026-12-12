package syncer

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestLateFileSwapFailureRollsBackAllFilesAndLegacyPluginDir(t *testing.T) {
	tmp := t.TempDir()
	repoA := filepath.Join(tmp, "org/editor-a.git")
	repoB := filepath.Join(tmp, "org/editor-b.git")
	for _, r := range []struct{ dir, marker string }{
		{repoA, "EDITOR_A\n"},
		{repoB, "EDITOR_B\n"},
	} {
		initLocalPluginRepo(t, r.dir, "main", map[string]struct {
			body string
			mode os.FileMode
		}{"marker.txt": {body: r.marker, mode: 0o644}}, nil)
	}
	setupLocalGitMap(t, tmp)

	managedDir := filepath.Join(tmp, "managed")
	cacheDir := filepath.Join(tmp, "plugin-cache")
	s := New(managedDir).WithCacheDir(cacheDir).WithFetcher(GitFetcher{Timeout: 10 * time.Second, AllowFileProtocol: true})

	// 1. Publish v1 cleanly (skills=skill-v1, APP_MODE=v1, editor=A).
	v1 := proto.ProfileContent{
		Skills: []string{"skill-v1"},
		Env:    map[string]string{"APP_MODE": "v1"},
		Plugins: []proto.PluginSpec{
			{Name: "editor", Backend: "opencode", SourceKind: "git", Source: "https://git.corp.internal/org/editor-a.git", Ref: "main"},
		},
	}
	if _, warnings, err := s.SyncWithSecrets(context.Background(), "p-atomic", "digest-v1", v1, nil); err != nil || len(warnings) != 0 {
		t.Fatalf("v1 sync failed: warnings=%v err=%v", warnings, err)
	}
	// Also seed a legacy real-directory plugin under plugins/legacy-plug to verify legacy upgrades roll back intact too!
	legacyDir := filepath.Join(managedDir, "plugins", "legacy-plug")
	if err := os.MkdirAll(legacyDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacyDir, "legacy.txt"), []byte("LEGACY_V1\n"), 0o640); err != nil {
		t.Fatal(err)
	}

	// 2. Replace managedDir/plugins.json (which commits AFTER skills/index.json and backends/claude-code/settings.json)
	// with a non-empty directory so os.Rename fails mid-commit after earlier files have already been swapped!
	pluginsJSONPath := filepath.Join(managedDir, "plugins.json")
	if err := os.Remove(pluginsJSONPath); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(pluginsJSONPath, "blocker"), 0o700); err != nil {
		t.Fatal(err)
	}

	v2 := proto.ProfileContent{
		Skills: []string{"skill-v2"},
		Env:    map[string]string{"APP_MODE": "v2"},
		Plugins: []proto.PluginSpec{
			{Name: "editor", Backend: "opencode", SourceKind: "git", Source: "https://git.corp.internal/org/editor-b.git", Ref: "main"},
			{Name: "legacy-plug", Backend: "opencode", SourceKind: "git", Source: "https://git.corp.internal/org/editor-b.git", Ref: "main"},
		},
	}
	if _, _, err := s.SyncWithSecrets(context.Background(), "p-atomic", "digest-v2", v2, nil); err == nil {
		t.Fatal("expected v2 sync to fail when plugins.json is blocked by non-empty directory")
	}

	// Every single file & plugin MUST still reflect v1 (zero half-committed v2 config!).
	manifestRaw, _ := os.ReadFile(filepath.Join(managedDir, "manifest.json"))
	if !strings.Contains(string(manifestRaw), `"digest-v1"`) {
		t.Fatalf("manifest changed after failed v2 commit: %s", string(manifestRaw))
	}
	skillsRaw, _ := os.ReadFile(filepath.Join(managedDir, "skills/index.json"))
	if !strings.Contains(string(skillsRaw), `"skill-v1"`) || strings.Contains(string(skillsRaw), `"skill-v2"`) {
		t.Fatalf("skills/index.json leaked v2 after failed commit: %s", string(skillsRaw))
	}
	claudeRaw, _ := os.ReadFile(filepath.Join(managedDir, "backends/claude-code/settings.json"))
	var claudeDoc struct {
		Env map[string]string `json:"env"`
	}
	if err := json.Unmarshal(claudeRaw, &claudeDoc); err != nil || claudeDoc.Env["APP_MODE"] != "v1" {
		t.Fatalf("claude settings leaked v2 after failed commit: %s (%v)", string(claudeRaw), err)
	}
	if got, _ := os.ReadFile(filepath.Join(managedDir, "plugins/editor/marker.txt")); strings.TrimSpace(string(got)) != "EDITOR_A" {
		t.Fatalf("editor plugin leaked B after failed commit: %q", string(got))
	}
	// Legacy real directory MUST still exist at plugins/legacy-plug with its original contents!
	stLegacy, err := os.Lstat(legacyDir)
	if err != nil || stLegacy.Mode()&fs.ModeSymlink != 0 || !stLegacy.IsDir() {
		t.Fatalf("legacy real directory vanished or stayed symlink after rollback: st=%v err=%v", stLegacy, err)
	}
	if got, _ := os.ReadFile(filepath.Join(legacyDir, "legacy.txt")); strings.TrimSpace(string(got)) != "LEGACY_V1" {
		t.Fatalf("legacy directory content lost after rollback: %q", string(got))
	}

	// 3. Remove the blocker and retry v2 -> EVERYTHING cleanly switches to v2!
	if err := os.RemoveAll(pluginsJSONPath); err != nil {
		t.Fatal(err)
	}
	if _, warnings, err := s.SyncWithSecrets(context.Background(), "p-atomic", "digest-v2", v2, nil); err != nil || len(warnings) != 0 {
		t.Fatalf("v2 retry failed: warnings=%v err=%v", warnings, err)
	}
	if got, _ := os.ReadFile(filepath.Join(managedDir, "skills/index.json")); !strings.Contains(string(got), `"skill-v2"`) {
		t.Fatalf("skills/index.json did not commit v2 on retry: %s", string(got))
	}
	if got, _ := os.ReadFile(filepath.Join(managedDir, "backends/claude-code/settings.json")); !strings.Contains(string(got), `"v2"`) {
		t.Fatalf("claude settings did not commit v2 on retry: %s", string(got))
	}
	if got, _ := os.ReadFile(filepath.Join(managedDir, "plugins/editor/marker.txt")); strings.TrimSpace(string(got)) != "EDITOR_B" {
		t.Fatalf("editor did not switch to B on retry: %q", string(got))
	}
	if got, _ := os.ReadFile(filepath.Join(managedDir, "plugins/legacy-plug/marker.txt")); strings.TrimSpace(string(got)) != "EDITOR_B" {
		t.Fatalf("legacy-plug did not upgrade to B on retry: %q", string(got))
	}
}

func TestUpgradedLegacyPublishedPluginSurvivesOfflineDisableAndReenable(t *testing.T) {
	seedPreCacheLayout := func(t *testing.T, managedDir, cloneURL, marker string) {
		t.Helper()
		genDir := filepath.Join(managedDir, "plugin-store", "editor", "g-legacy-378d0e4")
		treeDir := filepath.Join(genDir, "tree")
		if err := os.MkdirAll(treeDir, 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(treeDir, "marker.txt"), []byte(marker+"\n"), 0o640); err != nil {
			t.Fatal(err)
		}
		meta := pluginCacheMeta{Name: "editor", SourceKind: "git", CloneURL: cloneURL, Ref: "main"}
		if err := writeJSONAtomic(filepath.Join(genDir, "meta.json"), meta); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(managedDir, "plugins"), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Join("..", "plugin-store", "editor", "g-legacy-378d0e4", "tree"), filepath.Join(managedDir, "plugins", "editor")); err != nil {
			t.Fatal(err)
		}
	}

	// Subcase 1: upgraded 378d0e4 layout (no host cache) -> offline enabled sync -> disable -> offline re-enable.
	t.Run("offline enabled sync then disable then re-enable", func(t *testing.T) {
		tmp := t.TempDir()
		setupLocalGitMap(t, tmp)
		managedDir := filepath.Join(tmp, "managed")
		cacheDir := filepath.Join(tmp, "plugin-cache")
		offlineURL := "https://git.corp.internal/org/offline-repo-does-not-exist.git"
		seedPreCacheLayout(t, managedDir, offlineURL, "UPGRADED_MARKER_1")

		s := New(managedDir).WithCacheDir(cacheDir).WithFetcher(GitFetcher{Timeout: 5 * time.Second, AllowFileProtocol: true})
		spec := proto.PluginSpec{Name: "editor", Backend: "opencode", SourceKind: "git", Source: offlineURL, Ref: "main"}

		if _, warnings, err := s.SyncWithSecrets(context.Background(), "p-up", "d1", proto.ProfileContent{Plugins: []proto.PluginSpec{spec}}, nil); err != nil || len(warnings) == 0 {
			t.Fatalf("first offline sync should reuse published gen with warning: warnings=%v err=%v", warnings, err)
		}
		if got := readOpencodePlugins(t, managedDir); !slices.Equal(got, []string{"/etc/agent-studio/managed/plugins/editor"}) {
			t.Fatalf("expected opencode plugin after offline sync 1, got %v", got)
		}

		disabled := false
		disSpec := spec
		disSpec.Enabled = &disabled
		if _, _, err := s.SyncWithSecrets(context.Background(), "p-up", "d2", proto.ProfileContent{Plugins: []proto.PluginSpec{disSpec}}, nil); err != nil {
			t.Fatalf("disable sync failed: %v", err)
		}
		if _, err := os.Lstat(filepath.Join(managedDir, "plugin-store/editor")); !os.IsNotExist(err) {
			t.Fatalf("disabled plugin must be removed from managedDir/plugin-store: %v", err)
		}

		// Re-enable while STILL offline -> MUST hydrate from out-of-mount host cache!
		if _, warnings, err := s.SyncWithSecrets(context.Background(), "p-up", "d3", proto.ProfileContent{Plugins: []proto.PluginSpec{spec}}, nil); err != nil || len(warnings) == 0 {
			t.Fatalf("offline re-enable failed: warnings=%v err=%v", warnings, err)
		}
		if got := readOpencodePlugins(t, managedDir); !slices.Equal(got, []string{"/etc/agent-studio/managed/plugins/editor"}) {
			t.Fatalf("expected opencode plugin restored after offline re-enable, got %v", got)
		}
		if got, _ := os.ReadFile(filepath.Join(managedDir, "plugins/editor/marker.txt")); strings.TrimSpace(string(got)) != "UPGRADED_MARKER_1" {
			t.Fatalf("unexpected marker after offline re-enable: %q", string(got))
		}
	})

	// Subcase 2: upgraded 378d0e4 layout (no host cache) -> immediate disable -> offline re-enable.
	t.Run("immediate disable after upgrade then offline re-enable", func(t *testing.T) {
		tmp := t.TempDir()
		setupLocalGitMap(t, tmp)
		managedDir := filepath.Join(tmp, "managed")
		cacheDir := filepath.Join(tmp, "plugin-cache")
		offlineURL := "https://git.corp.internal/org/offline-repo-2.git"
		seedPreCacheLayout(t, managedDir, offlineURL, "UPGRADED_MARKER_2")

		s := New(managedDir).WithCacheDir(cacheDir).WithFetcher(GitFetcher{Timeout: 5 * time.Second, AllowFileProtocol: true})
		spec := proto.PluginSpec{Name: "editor", Backend: "opencode", SourceKind: "git", Source: offlineURL, Ref: "main"}

		if _, _, err := s.SyncWithSecrets(context.Background(), "p-up2", "d1", proto.ProfileContent{}, nil); err != nil {
			t.Fatalf("immediate remove sync failed: %v", err)
		}
		if _, err := os.Lstat(filepath.Join(managedDir, "plugin-store/editor")); !os.IsNotExist(err) {
			t.Fatalf("removed plugin must be absent from managedDir/plugin-store: %v", err)
		}
		if _, warnings, err := s.SyncWithSecrets(context.Background(), "p-up2", "d2", proto.ProfileContent{Plugins: []proto.PluginSpec{spec}}, nil); err != nil || len(warnings) == 0 {
			t.Fatalf("offline re-enable after immediate disable failed: warnings=%v err=%v", warnings, err)
		}
		if got, _ := os.ReadFile(filepath.Join(managedDir, "plugins/editor/marker.txt")); strings.TrimSpace(string(got)) != "UPGRADED_MARKER_2" {
			t.Fatalf("unexpected marker after immediate disable + offline re-enable: %q", string(got))
		}
	})
}

func TestRevocationCleanupFailureSurfacesErrorAndCompletesOnRetry(t *testing.T) {
	tmp := t.TempDir()
	const secretMarker = "PRIVATE_SOURCE_MUST_NOT_SILENTLY_STAY_8842"
	repo := filepath.Join(tmp, "org/priv-repo.git")
	initLocalPluginRepo(t, repo, "main", map[string]struct {
		body string
		mode os.FileMode
	}{"src.js": {body: secretMarker + "\n", mode: 0o644}}, nil)
	setupLocalGitMap(t, tmp)

	managedDir := filepath.Join(tmp, "managed")
	cacheDir := filepath.Join(tmp, "plugin-cache")
	s := New(managedDir).WithCacheDir(cacheDir).WithFetcher(GitFetcher{Timeout: 10 * time.Second, AllowFileProtocol: true})
	spec := proto.PluginSpec{Name: "priv-plug", Backend: "opencode", SourceKind: "git", Source: "https://git.corp.internal/org/priv-repo.git", Ref: "main"}

	if _, _, err := s.SyncWithSecrets(context.Background(), "p-err", "d1", proto.ProfileContent{Plugins: []proto.PluginSpec{spec}}, nil); err != nil {
		t.Fatalf("initial sync failed: %v", err)
	}

	// Inject deletion failure on plugin-store/priv-plug during revocation.
	storeAssetDir := filepath.Join(managedDir, "plugin-store", "priv-plug")
	s.removeAllFn = func(p string) error {
		if p == storeAssetDir {
			return errors.New("simulated EBUSY removing revoked plugin store")
		}
		return os.RemoveAll(p)
	}
	if _, _, err := s.SyncWithSecrets(context.Background(), "p-err", "d2", proto.ProfileContent{}, nil); err == nil || !strings.Contains(err.Error(), "plugin-revocation-incomplete") {
		t.Fatalf("expected plugin-revocation-incomplete error when store deletion fails, got: %v", err)
	}

	// Retry once transient deletion fault clears -> succeeds and zero bytes remain in managedDir.
	s.removeAllFn = nil
	if _, _, err := s.SyncWithSecrets(context.Background(), "p-err", "d2", proto.ProfileContent{}, nil); err != nil {
		t.Fatalf("retry revocation sync failed: %v", err)
	}
	if _, err := os.Lstat(storeAssetDir); !os.IsNotExist(err) {
		t.Fatalf("expected plugin-store/priv-plug removed after retry: %v", err)
	}
	_ = filepath.WalkDir(managedDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || d.Type()&fs.ModeSymlink != 0 {
			return nil
		}
		b, _ := os.ReadFile(p)
		if strings.Contains(string(b), secretMarker) {
			t.Fatalf("revoked source still present in managedDir at %s", p)
		}
		return nil
	})
}
