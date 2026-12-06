package syncer

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestPluginMetaWriteFailurePreservesPreviousGenerationContent(t *testing.T) {
	tmp := t.TempDir()
	repoA := filepath.Join(tmp, "repo-a")
	repoB := filepath.Join(tmp, "repo-b")
	parkedA := filepath.Join(tmp, "repo-a-parked")
	parkedB := filepath.Join(tmp, "repo-b-parked")
	initLocalPluginRepo(t, repoA, "main", map[string]struct {
		body string
		mode os.FileMode
	}{"marker.txt": {body: "MARKER_REPO_A\n", mode: 0o644}}, nil)
	initLocalPluginRepo(t, repoB, "main", map[string]struct {
		body string
		mode os.FileMode
	}{"marker.txt": {body: "MARKER_REPO_B\n", mode: 0o644}}, nil)

	managedDir := filepath.Join(tmp, "managed")
	s := New(managedDir).WithFetcher(GitFetcher{Timeout: 10 * time.Second})
	specA := proto.PluginSpec{Name: "editor", Backend: "opencode", SourceKind: "git", Source: "file://" + repoA, Ref: "main"}
	specB := proto.PluginSpec{Name: "editor", Backend: "opencode", SourceKind: "git", Source: "file://" + repoB, Ref: "main"}

	// 1. Sync A cleanly.
	if _, warnings, err := s.SyncWithSecrets(context.Background(), "p1", "d1", proto.ProfileContent{Plugins: []proto.PluginSpec{specA}}, nil); err != nil || len(warnings) != 0 {
		t.Fatalf("sync A failed: warnings=%v err=%v", warnings, err)
	}
	markerPath := filepath.Join(managedDir, "plugins/editor/marker.txt")
	if got, _ := os.ReadFile(markerPath); strings.TrimSpace(string(got)) != "MARKER_REPO_A" {
		t.Fatalf("after sync A want MARKER_REPO_A, got %q", string(got))
	}

	// 2. Update to B, injecting a meta commit failure AFTER SyncGit succeeds.
	// The live checkout MUST still contain repo A (never repo B!).
	s.writePluginMetaFn = func(string, pluginCacheMeta) error { return errors.New("injected meta write failure") }
	if _, _, err := s.SyncWithSecrets(context.Background(), "p1", "d2", proto.ProfileContent{Plugins: []proto.PluginSpec{specB}}, nil); err == nil {
		t.Fatal("expected sync B to fail when meta commit fails")
	}
	s.writePluginMetaFn = nil
	if got, _ := os.ReadFile(markerPath); strings.TrimSpace(string(got)) != "MARKER_REPO_A" {
		t.Fatalf("live checkout poisoned after failed meta commit: want MARKER_REPO_A, got %q", string(got))
	}

	// 3. Offline refresh for A MUST reuse verified A and serve MARKER_REPO_A (NEVER B).
	if err := os.Rename(repoA, parkedA); err != nil {
		t.Fatal(err)
	}
	_, warnings, err := s.SyncWithSecrets(context.Background(), "p1", "d1", proto.ProfileContent{Plugins: []proto.PluginSpec{specA}}, nil)
	if err != nil || len(warnings) == 0 {
		t.Fatalf("offline sync A expected verified cache reuse warning: warnings=%v err=%v", warnings, err)
	}
	if got := readOpencodePlugins(t, managedDir); !slices.Equal(got, []string{"/etc/agent-studio/managed/plugins/editor"}) {
		t.Fatalf("offline sync A projection = %v", got)
	}
	if got, _ := os.ReadFile(markerPath); strings.TrimSpace(string(got)) != "MARKER_REPO_A" {
		t.Fatalf("offline reused checkout MUST serve MARKER_REPO_A, got %q", string(got))
	}

	// 4. Offline refresh for B MUST NOT reuse A as B.
	if err := os.Rename(repoB, parkedB); err != nil {
		t.Fatal(err)
	}
	_, warnings, err = s.SyncWithSecrets(context.Background(), "p1", "d2", proto.ProfileContent{Plugins: []proto.PluginSpec{specB}}, nil)
	if err != nil || len(warnings) == 0 {
		t.Fatalf("offline sync B expected warning: warnings=%v err=%v", warnings, err)
	}
	if got := readOpencodePlugins(t, managedDir); len(got) != 0 {
		t.Fatalf("offline sync B must NOT reuse A or emit bare name, got: %v", got)
	}

	// 5. Leftover *.tmp directory beside manifest.json must NOT block atomic updates once B is back online.
	if err := os.Rename(parkedB, repoB); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(managedDir, "manifest.json.tmp"), 0o700); err != nil {
		t.Fatal(err)
	}
	if _, warnings, err := s.SyncWithSecrets(context.Background(), "p1", "d3", proto.ProfileContent{Plugins: []proto.PluginSpec{specB}}, nil); err != nil || len(warnings) != 0 {
		t.Fatalf("sync B with stale manifest.json.tmp failed: warnings=%v err=%v", warnings, err)
	}
	if got, _ := os.ReadFile(markerPath); strings.TrimSpace(string(got)) != "MARKER_REPO_B" {
		t.Fatalf("after sync B recovery want MARKER_REPO_B, got %q", string(got))
	}
}

func TestPluginNamespaceIsolationEditorAndMetaJsonAndLegacyDirUpgrade(t *testing.T) {
	tmp := t.TempDir()
	repoA := filepath.Join(tmp, "repo-a")
	repoB := filepath.Join(tmp, "repo-b")
	parkedA := filepath.Join(tmp, "repo-a-parked")
	parkedB := filepath.Join(tmp, "repo-b-parked")
	initLocalPluginRepo(t, repoA, "main", map[string]struct {
		body string
		mode os.FileMode
	}{"marker.txt": {body: "META_NAME_REPO_A\n", mode: 0o644}}, nil)
	initLocalPluginRepo(t, repoB, "main", map[string]struct {
		body string
		mode os.FileMode
	}{"marker.txt": {body: "EDITOR_REPO_B\n", mode: 0o644}}, nil)

	managedDir := filepath.Join(tmp, "managed")
	s := New(managedDir).WithFetcher(GitFetcher{Timeout: 10 * time.Second})
	specMeta := proto.PluginSpec{Name: "editor.meta.json", Backend: "opencode", SourceKind: "git", Source: "file://" + repoA, Ref: "main"}
	specEd := proto.PluginSpec{Name: "editor", Backend: "opencode", SourceKind: "git", Source: "file://" + repoB, Ref: "main"}

	// 1. Legacy upgrade: pre-existing real directories under plugins/ (from pre-generation layout) upgrade cleanly.
	for _, legacy := range []string{"editor.meta.json", "editor"} {
		legacyDir := filepath.Join(managedDir, "plugins", legacy)
		if err := os.MkdirAll(legacyDir, 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(legacyDir, "marker.txt"), []byte("LEGACY\n"), 0o640); err != nil {
			t.Fatal(err)
		}
	}

	// 2. Sequential switch: editor.meta.json -> editor MUST NOT collide with metadata namespace.
	if _, warnings, err := s.SyncWithSecrets(context.Background(), "p-seq", "d1", proto.ProfileContent{Plugins: []proto.PluginSpec{specMeta}}, nil); err != nil || len(warnings) != 0 {
		t.Fatalf("sync editor.meta.json failed: warnings=%v err=%v", warnings, err)
	}
	if _, warnings, err := s.SyncWithSecrets(context.Background(), "p-seq", "d2", proto.ProfileContent{Plugins: []proto.PluginSpec{specEd}}, nil); err != nil || len(warnings) != 0 {
		t.Fatalf("switch to editor failed: warnings=%v err=%v", warnings, err)
	}
	if got, _ := os.ReadFile(filepath.Join(managedDir, "plugins/editor/marker.txt")); strings.TrimSpace(string(got)) != "EDITOR_REPO_B" {
		t.Fatalf("editor marker = %q, want EDITOR_REPO_B", string(got))
	}

	// 3. Simultaneous in BOTH orders, online then offline -> both preserved with exact repo contents!
	for _, order := range [][]proto.PluginSpec{{specMeta, specEd}, {specEd, specMeta}} {
		if _, warnings, err := s.SyncWithSecrets(context.Background(), "p-both", "d3", proto.ProfileContent{Plugins: order}, nil); err != nil || len(warnings) != 0 {
			t.Fatalf("online sync both failed: warnings=%v err=%v", warnings, err)
		}
		if err := os.Rename(repoA, parkedA); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(repoB, parkedB); err != nil {
			t.Fatal(err)
		}
		_, warnings, err := s.SyncWithSecrets(context.Background(), "p-both", "d3", proto.ProfileContent{Plugins: order}, nil)
		if err != nil || len(warnings) != 2 {
			t.Fatalf("offline sync both expected 2 reuse warnings: warnings=%v err=%v", warnings, err)
		}
		gotPlugins := readOpencodePlugins(t, managedDir)
		if len(gotPlugins) != 2 {
			t.Fatalf("offline sync both lost plugin projection: %v", gotPlugins)
		}
		gotA, _ := os.ReadFile(filepath.Join(managedDir, "plugins/editor.meta.json/marker.txt"))
		gotB, _ := os.ReadFile(filepath.Join(managedDir, "plugins/editor/marker.txt"))
		if strings.TrimSpace(string(gotA)) != "META_NAME_REPO_A" || strings.TrimSpace(string(gotB)) != "EDITOR_REPO_B" {
			t.Fatalf("offline markers corrupted: meta=%q ed=%q", string(gotA), string(gotB))
		}
		if err := os.Rename(parkedA, repoA); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(parkedB, repoB); err != nil {
			t.Fatal(err)
		}
	}
}

func TestNpmPluginsBypassCheckoutCollisionAndPort443AndUnicodeFolding(t *testing.T) {
	tmp := t.TempDir()
	managedDir := filepath.Join(tmp, "managed-npm")
	s := New(managedDir).WithFetcher(GitFetcher{Timeout: 5 * time.Second})

	// 1. Non-Git npm plugins whose names normalize identically MUST be accepted without creating plugins/.
	count, warnings, err := s.SyncWithSecrets(context.Background(), "p-npm", "d-npm", proto.ProfileContent{
		Plugins: []proto.PluginSpec{
			{Name: "@acme/editor", Backend: "opencode", SourceKind: "npm"},
			{Name: "acme_editor", Backend: "opencode", SourceKind: "npm"},
		},
	}, nil)
	if err != nil || count != 2 || len(warnings) != 0 {
		t.Fatalf("npm plugins sync failed: count=%d warnings=%v err=%v", count, warnings, err)
	}
	if got := readOpencodePlugins(t, managedDir); !slices.Equal(got, []string{"@acme/editor", "acme_editor"}) {
		t.Fatalf("npm opencode projection = %v, want [@acme/editor acme_editor]", got)
	}
	if _, statErr := os.Stat(filepath.Join(managedDir, "plugins")); !os.IsNotExist(statErr) {
		t.Fatalf("npm-only profile must not create plugins checkout dir: %v", statErr)
	}

	// 2. Default HTTPS port :443 equivalence on self-hosted GitLab host + source; :8443 still distinguished.
	glRepo := filepath.Join(tmp, "gl-repos/group/sub/editor.git")
	initLocalPluginRepo(t, glRepo, "main", map[string]struct {
		body string
		mode os.FileMode
	}{"marker.txt": {body: "PORT_443_OK\n", mode: 0o644}}, nil)
	gitCfg := filepath.Join(tmp, "port443.gitconfig")
	cfgBody := "[url \"file://" + filepath.Join(tmp, "gl-repos") + "/\"]\n\tinsteadOf = https://gitlab.corp.internal/\n"
	if err := os.WriteFile(gitCfg, []byte(cfgBody), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", gitCfg)

	managedGL := filepath.Join(tmp, "managed-gl")
	sGL := New(managedGL).WithFetcher(GitFetcher{Timeout: 5 * time.Second})
	if _, warnings, err := sGL.SyncWithSecrets(context.Background(), "p-443", "d1", proto.ProfileContent{
		Plugins: []proto.PluginSpec{
			{Name: "ed-443", Backend: "opencode", SourceKind: "gitlab", Host: "gitlab.corp.internal:443", Source: "https://gitlab.corp.internal:443/group/sub/editor.git", Ref: "main"},
		},
	}, nil); err != nil || len(warnings) != 0 {
		t.Fatalf("gitlab :443 host+source sync failed: warnings=%v err=%v", warnings, err)
	}
	if got, _ := os.ReadFile(filepath.Join(managedGL, "plugins/ed-443/marker.txt")); strings.TrimSpace(string(got)) != "PORT_443_OK" {
		t.Fatalf("gitlab :443 marker = %q, want PORT_443_OK", string(got))
	}
	if _, _, err := sGL.SyncWithSecrets(context.Background(), "p-8443-conflict", "d2", proto.ProfileContent{
		Plugins: []proto.PluginSpec{
			{Name: "ed-conflict", Backend: "opencode", SourceKind: "gitlab", Host: "gitlab.corp.internal:8443", Source: "https://gitlab.corp.internal/group/sub/editor.git", Ref: "main"},
		},
	}, nil); err == nil {
		t.Fatal("expected host port conflict between :8443 and default :443")
	}

	// 3. Unicode ASCII-only folding matches schema.mjs identically: "İdea" -> "dea", "idea" -> "idea".
	if safeAssetName("İdea") != "dea" || safeAssetName("idea") != "idea" {
		t.Fatalf("unexpected ASCII asset names: İdea=%q idea=%q", safeAssetName("İdea"), safeAssetName("idea"))
	}
	repoIdea := filepath.Join(tmp, "repo-idea")
	initLocalPluginRepo(t, repoIdea, "main", map[string]struct {
		body string
		mode os.FileMode
	}{"marker.txt": {body: "LOWER_IDEA\n", mode: 0o644}}, nil)
	managedUni := filepath.Join(tmp, "managed-uni")
	sUni := New(managedUni).WithFetcher(GitFetcher{Timeout: 5 * time.Second})
	if _, warnings, err := sUni.SyncWithSecrets(context.Background(), "p-uni", "d1", proto.ProfileContent{
		Plugins: []proto.PluginSpec{
			{Name: "İdea", Backend: "opencode", SourceKind: "git", Source: "file://" + glRepo, Ref: "main"},
			{Name: "idea", Backend: "opencode", SourceKind: "git", Source: "file://" + repoIdea, Ref: "main"},
		},
	}, nil); err != nil || len(warnings) != 0 {
		t.Fatalf("İdea + idea should map to distinct dirs (dea vs idea): warnings=%v err=%v", warnings, err)
	}
	if _, _, err := sUni.SyncWithSecrets(context.Background(), "p-uni-col", "d2", proto.ProfileContent{
		Plugins: []proto.PluginSpec{
			{Name: "İdea", Backend: "opencode", SourceKind: "git", Source: "file://" + glRepo, Ref: "main"},
			{Name: "dea", Backend: "opencode", SourceKind: "git", Source: "file://" + repoIdea, Ref: "main"},
		},
	}, nil); err == nil || !strings.Contains(err.Error(), "İdea") || !strings.Contains(err.Error(), "dea") {
		t.Fatalf("expected collision between İdea and dea, got: %v", err)
	}
}

func TestWholeProfileFailureOnSecondPluginPreservesFirstPluginOldContent(t *testing.T) {
	tmp := t.TempDir()
	repoA := filepath.Join(tmp, "editor-a")
	repoB := filepath.Join(tmp, "editor-b")
	fmtV1 := filepath.Join(tmp, "formatter-1")
	fmtV2 := filepath.Join(tmp, "formatter-2")
	for _, r := range []struct{ dir, marker string }{
		{repoA, "EDITOR_A\n"},
		{repoB, "EDITOR_B\n"},
		{fmtV1, "FMT_V1\n"},
		{fmtV2, "FMT_V2\n"},
	} {
		initLocalPluginRepo(t, r.dir, "main", map[string]struct {
			body string
			mode os.FileMode
		}{"marker.txt": {body: r.marker, mode: 0o644}}, nil)
	}

	managedDir := filepath.Join(tmp, "managed")
	cacheDir := filepath.Join(tmp, "plugin-cache")
	s := New(managedDir).WithCacheDir(cacheDir).WithFetcher(GitFetcher{Timeout: 10 * time.Second})

	// 1. Publish Profile v1: editor=A + formatter=V1.
	v1 := proto.ProfileContent{
		Plugins: []proto.PluginSpec{
			{Name: "editor", Backend: "opencode", SourceKind: "git", Source: "file://" + repoA, Ref: "main"},
			{Name: "formatter", Backend: "opencode", SourceKind: "git", Source: "file://" + fmtV1, Ref: "main"},
		},
	}
	if _, warnings, err := s.SyncWithSecrets(context.Background(), "p-whole", "digest-v1", v1, nil); err != nil || len(warnings) != 0 {
		t.Fatalf("v1 sync failed: warnings=%v err=%v", warnings, err)
	}
	editorMarker := filepath.Join(managedDir, "plugins/editor/marker.txt")
	if got, _ := os.ReadFile(editorMarker); strings.TrimSpace(string(got)) != "EDITOR_A" {
		t.Fatalf("v1 editor marker = %q, want EDITOR_A", string(got))
	}

	// 2. Attempt Profile v2: editor=B + formatter=V2, injecting ENOSPC on the SECOND plugin's meta write.
	v2 := proto.ProfileContent{
		Plugins: []proto.PluginSpec{
			{Name: "editor", Backend: "opencode", SourceKind: "git", Source: "file://" + repoB, Ref: "main"},
			{Name: "formatter", Backend: "opencode", SourceKind: "git", Source: "file://" + fmtV2, Ref: "main"},
		},
	}
	s.writePluginMetaFn = func(path string, meta pluginCacheMeta) error {
		if meta.Name == "formatter" {
			return errors.New("no space left on device")
		}
		return writeJSONAtomic(path, meta)
	}
	if _, _, err := s.SyncWithSecrets(context.Background(), "p-whole", "digest-v2", v2, nil); err == nil {
		t.Fatal("expected v2 sync to fail on second plugin ENOSPC")
	}
	s.writePluginMetaFn = nil

	// Old manifest, digest, AND live editor checkout MUST still serve EDITOR_A (not B!).
	manifestRaw, _ := os.ReadFile(filepath.Join(managedDir, "manifest.json"))
	if !strings.Contains(string(manifestRaw), `"digest-v1"`) {
		t.Fatalf("failed v2 sync mutated manifest digest: %s", string(manifestRaw))
	}
	if got, _ := os.ReadFile(editorMarker); strings.TrimSpace(string(got)) != "EDITOR_A" {
		t.Fatalf("failed v2 sync leaked EDITOR_B into old config view: got %q", string(got))
	}
	// Verify no orphaned uncommitted generation leaked into plugin-store/editor/.
	edGens, err := os.ReadDir(filepath.Join(managedDir, "plugin-store/editor"))
	if err != nil || len(edGens) != 1 {
		t.Fatalf("expected only old generation in plugin-store/editor after rollback, got %v (%v)", edGens, err)
	}

	// 3. Retry v2 cleanly -> now editor serves EDITOR_B and formatter serves FMT_V2.
	if _, warnings, err := s.SyncWithSecrets(context.Background(), "p-whole", "digest-v2", v2, nil); err != nil || len(warnings) != 0 {
		t.Fatalf("v2 retry failed: warnings=%v err=%v", warnings, err)
	}
	if got, _ := os.ReadFile(editorMarker); strings.TrimSpace(string(got)) != "EDITOR_B" {
		t.Fatalf("after v2 commit editor marker = %q, want EDITOR_B", string(got))
	}
	if got, _ := os.ReadFile(filepath.Join(managedDir, "plugins/formatter/marker.txt")); strings.TrimSpace(string(got)) != "FMT_V2" {
		t.Fatalf("after v2 commit formatter marker = %q, want FMT_V2", string(got))
	}
}

func TestRemovedAndDisabledPluginsRevokedFromSandboxManagedMount(t *testing.T) {
	tmp := t.TempDir()
	const revokedMarker = "REVOKED_PRIVATE_PLUGIN_SOURCE_MARKER_9911"
	repo := filepath.Join(tmp, "private-plug")
	parkedRepo := filepath.Join(tmp, "private-plug-parked")
	initLocalPluginRepo(t, repo, "main", map[string]struct {
		body string
		mode os.FileMode
	}{"secret-src.js": {body: revokedMarker + "\n", mode: 0o644}}, nil)

	managedDir := filepath.Join(tmp, "managed")
	cacheDir := filepath.Join(tmp, "plugin-cache")
	s := New(managedDir).WithCacheDir(cacheDir).WithFetcher(GitFetcher{Timeout: 10 * time.Second})
	spec := proto.PluginSpec{Name: "private-plug", Backend: "opencode", SourceKind: "git", Source: "file://" + repo, Ref: "main"}

	// 1. Sync enabled plugin -> visible inside managedDir.
	if _, warnings, err := s.SyncWithSecrets(context.Background(), "p-rev", "d1", proto.ProfileContent{Plugins: []proto.PluginSpec{spec}}, nil); err != nil || len(warnings) != 0 {
		t.Fatalf("initial sync failed: warnings=%v err=%v", warnings, err)
	}
	if got, _ := os.ReadFile(filepath.Join(managedDir, "plugins/private-plug/secret-src.js")); !strings.Contains(string(got), revokedMarker) {
		t.Fatalf("expected marker after sync 1, got %q", string(got))
	}

	// 2. Sync empty Profile -> ZERO bytes or entries of private-plug remain anywhere in managedDir!
	if _, warnings, err := s.SyncWithSecrets(context.Background(), "p-rev", "d2", proto.ProfileContent{}, nil); err != nil || len(warnings) != 0 {
		t.Fatalf("empty profile sync failed: warnings=%v err=%v", warnings, err)
	}
	if got := readOpencodePlugins(t, managedDir); len(got) != 0 {
		t.Fatalf("expected empty opencode plugins, got %v", got)
	}
	assertMarkerAbsentUnderDir := func(label string) {
		t.Helper()
		if _, err := os.Lstat(filepath.Join(managedDir, "plugins/private-plug")); !os.IsNotExist(err) {
			t.Fatalf("%s: symlink plugins/private-plug still exists: %v", label, err)
		}
		if _, err := os.Lstat(filepath.Join(managedDir, "plugin-store/private-plug")); !os.IsNotExist(err) {
			t.Fatalf("%s: plugin-store/private-plug still exists: %v", label, err)
		}
		_ = filepath.WalkDir(managedDir, func(p string, d os.DirEntry, err error) error {
			if err != nil || d.IsDir() || d.Type()&os.ModeSymlink != 0 {
				return nil
			}
			b, _ := os.ReadFile(p)
			if strings.Contains(string(b), revokedMarker) {
				t.Fatalf("%s: revoked plugin source still readable inside sandbox mount at %s", label, p)
			}
			return nil
		})
	}
	assertMarkerAbsentUnderDir("after empty profile")

	// 3. Re-enable while repo temporarily offline -> hydrates from out-of-mount host cache!
	if err := os.Rename(repo, parkedRepo); err != nil {
		t.Fatal(err)
	}
	if _, warnings, err := s.SyncWithSecrets(context.Background(), "p-rev", "d3", proto.ProfileContent{Plugins: []proto.PluginSpec{spec}}, nil); err != nil || len(warnings) == 0 {
		t.Fatalf("expected offline hydration with warning: warnings=%v err=%v", warnings, err)
	}
	if got, _ := os.ReadFile(filepath.Join(managedDir, "plugins/private-plug/secret-src.js")); !strings.Contains(string(got), revokedMarker) {
		t.Fatalf("expected offline re-enabled plugin to hydrate from out-of-mount cache, got %q", string(got))
	}

	// 4. Disable plugin (enabled=false) -> revoked again from managedDir!
	disabled := false
	disabledSpec := spec
	disabledSpec.Enabled = &disabled
	if _, warnings, err := s.SyncWithSecrets(context.Background(), "p-rev", "d4", proto.ProfileContent{Plugins: []proto.PluginSpec{disabledSpec}}, nil); err != nil || len(warnings) != 0 {
		t.Fatalf("disabled profile sync failed: warnings=%v err=%v", warnings, err)
	}
	assertMarkerAbsentUnderDir("after disabling plugin")
}
