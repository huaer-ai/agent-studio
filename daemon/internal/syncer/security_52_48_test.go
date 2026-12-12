package syncer

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestSecurity52RejectsUnsafeGitSourcesRefsAndHosts(t *testing.T) {
	managedDir := filepath.Join(t.TempDir(), "managed")
	s := New(managedDir).WithFetcher(GitFetcher{Timeout: 5 * time.Second})

	badPlugins := []proto.PluginSpec{
		{Name: "p-file", Backend: "opencode", SourceKind: "git", Source: "file:///etc/passwd"},
		{Name: "p-ext", Backend: "opencode", SourceKind: "git", Source: "ext::sh -c id"},
		{Name: "p-flag", Backend: "opencode", SourceKind: "git", Source: "--upload-pack=id"},
		{Name: "p-http", Backend: "opencode", SourceKind: "git", Source: "http://example.com/org/repo.git"},
		{Name: "p-loopback", Backend: "opencode", SourceKind: "git", Source: "https://127.0.0.1/org/repo.git"},
		{Name: "p-meta", Backend: "opencode", SourceKind: "git", Source: "https://169.254.169.254/org/repo.git"},
		{Name: "p-bad-ref", Backend: "opencode", SourceKind: "github", Repo: "org/repo", Ref: "--upload-pack=id"},
		{Name: "p-bad-host", Backend: "opencode", SourceKind: "gitlab", Host: "evil.com]\n[core", Repo: "org/repo"},
	}
	for _, pl := range badPlugins {
		if _, err := s.SyncDetailed(context.Background(), "p-sec", "d-1", proto.ProfileContent{Plugins: []proto.PluginSpec{pl}}, nil); err == nil {
			t.Fatalf("expected SyncDetailed to reject unsafe plugin %+v", pl)
		}
	}

	// Production GitFetcher.SyncGit (AllowFileProtocol=false) must refuse non-https URLs and leading-dash refs.
	if err := (GitFetcher{Timeout: 5 * time.Second}).SyncGit(context.Background(), filepath.Join(t.TempDir(), "dst"), "file:///tmp/repo", "main", ""); err == nil {
		t.Fatal("expected production GitFetcher to reject file:// URL")
	}
	if err := (GitFetcher{Timeout: 5 * time.Second}).SyncGit(context.Background(), filepath.Join(t.TempDir(), "dst"), "https://example.com/a/b.git", "--evil", ""); err == nil {
		t.Fatal("expected GitFetcher to reject leading-dash ref")
	}
}

func TestSecurity52GitConfigRejectsInjectionAndRewritesSSHAndUserPrefixes(t *testing.T) {
	managedDir := filepath.Join(t.TempDir(), "managed")
	s := New(managedDir)

	// Host with newline/brackets must be rejected before writing gitconfig.
	if _, err := s.SyncDetailed(context.Background(), "p-git-bad", "d-1", proto.ProfileContent{
		Git: &proto.GitConfig{Hosts: []string{"github.com]\n[core]\n\tsshCommand = id #"}},
	}, nil); err == nil {
		t.Fatal("expected gitconfig injection host to fail")
	}

	// Valid host rewrites https, git@, x-access-token@, and oauth2@ forms through container-external gateway.
	if _, err := s.SyncDetailed(context.Background(), "p-git-ok", "d-2", proto.ProfileContent{
		Git: &proto.GitConfig{Hosts: []string{"github.com"}},
	}, nil); err != nil {
		t.Fatalf("valid git sync failed: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(managedDir, "gitconfig"))
	if err != nil {
		t.Fatalf("read gitconfig: %v", err)
	}
	cfg := string(raw)
	for _, want := range []string{
		"insteadOf = https://github.com/",
		"insteadOf = git@github.com:",
		"insteadOf = ssh://git@github.com/",
		"insteadOf = https://x-access-token@github.com/",
		"insteadOf = https://oauth2@github.com/",
	} {
		if !strings.Contains(cfg, want) {
			t.Fatalf("expected gitconfig to contain %q, got:\n%s", want, cfg)
		}
	}
}

func TestIssue48ClaudeUnmaterializedGitPluginNotProjected(t *testing.T) {
	tmp := t.TempDir()
	setupLocalGitMap(t, tmp)
	managedDir := filepath.Join(tmp, "managed")
	s := New(managedDir).WithFetcher(GitFetcher{Timeout: 5 * time.Second, AllowFileProtocol: true})

	out, err := s.SyncDetailed(context.Background(), "p-48", "d-1", proto.ProfileContent{
		Plugins: []proto.PluginSpec{
			{Name: "unfetched-claude", Backend: "claude-code", SourceKind: "git", Source: "https://git.corp.internal/org/missing.git", Ref: "main"},
		},
	}, nil)
	if err != nil {
		t.Fatalf("SyncDetailed returned unexpected error: %v", err)
	}
	if out.PluginsProjected != 0 || len(out.PluginFailures) != 1 || out.PluginFailures[0].ReusedCache {
		t.Fatalf("expected unreused plugin failure with 0 projected, got: %+v", out)
	}
	raw, err := os.ReadFile(filepath.Join(managedDir, "backends/claude-code/settings.json"))
	if err != nil {
		t.Fatalf("read claude settings: %v", err)
	}
	var doc struct {
		EnabledPlugins map[string]bool `json:"enabledPlugins"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal claude settings: %v", err)
	}
	if len(doc.EnabledPlugins) != 0 {
		t.Fatalf("unfetched git plugin must not be projected into Claude enabledPlugins: %+v", doc.EnabledPlugins)
	}
}
