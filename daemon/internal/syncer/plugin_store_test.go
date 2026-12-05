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
