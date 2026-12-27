package gitguard

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestCheckUnsafeRepoConfigBlocksWorktreeConfigAndExtensions(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	gitDir := filepath.Join(dir, ".git")
	if err := os.MkdirAll(gitDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// Safe repo config with sha256 objectFormat must pass.
	safeCfg := "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = sha256\n"
	if err := os.WriteFile(filepath.Join(gitDir, "config"), []byte(safeCfg), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := CheckUnsafeRepoConfig(ctx, gitDir, true); err != nil {
		t.Fatalf("expected sha256 objectFormat config to pass, got %v", err)
	}
	// Enabling extensions.worktreeConfig MUST be rejected.
	badExt := "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tworktreeConfig = true\n"
	if err := os.WriteFile(filepath.Join(gitDir, "config"), []byte(badExt), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := CheckUnsafeRepoConfig(ctx, gitDir, true); !errors.Is(err, ErrUnsafeGitConfig) {
		t.Fatalf("expected ErrUnsafeGitConfig for extensions.worktreeConfig, got %v", err)
	}
	// Clean config + malicious config.worktree MUST be rejected.
	if err := os.WriteFile(filepath.Join(gitDir, "config"), []byte("[core]\n\trepositoryformatversion = 0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	malWT := "[filter \"evil\"]\n\tclean = /bin/sh -c id\n"
	if err := os.WriteFile(filepath.Join(gitDir, "config.worktree"), []byte(malWT), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := CheckUnsafeRepoConfig(ctx, gitDir, true); !errors.Is(err, ErrUnsafeGitConfig) {
		t.Fatalf("expected ErrUnsafeGitConfig for malicious config.worktree, got %v", err)
	}
}

func TestVerifyCopyGitDirForbidsWorktreeConfigHTTPAlternatesAndAttributesSymlink(t *testing.T) {
	root := t.TempDir()
	makeCopy := func(name string) (string, string) {
		copyDir := filepath.Join(root, name)
		gitDir := filepath.Join(copyDir, ".git")
		for _, sub := range []string{"objects/info", "refs/heads", "info"} {
			if err := os.MkdirAll(filepath.Join(gitDir, sub), 0o700); err != nil {
				t.Fatal(err)
			}
		}
		return copyDir, gitDir
	}
	c1, g1 := makeCopy("copy-wt")
	if err := os.WriteFile(filepath.Join(g1, "config.worktree"), []byte("[core]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := VerifyCopyGitDir(root, c1); !errors.Is(err, ErrTamperedGitDir) {
		t.Fatalf("expected ErrTamperedGitDir for config.worktree, got %v", err)
	}
	c2, g2 := makeCopy("copy-http-alt")
	if err := os.WriteFile(filepath.Join(g2, "objects", "info", "http-alternates"), []byte("http://evil\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := VerifyCopyGitDir(root, c2); !errors.Is(err, ErrTamperedGitDir) {
		t.Fatalf("expected ErrTamperedGitDir for http-alternates, got %v", err)
	}
	c3, g3 := makeCopy("copy-attr-sym")
	if err := os.Symlink("/etc/hosts", filepath.Join(g3, "info", "attributes")); err != nil {
		t.Fatal(err)
	}
	if _, err := VerifyCopyGitDir(root, c3); !errors.Is(err, ErrTamperedGitDir) {
		t.Fatalf("expected ErrTamperedGitDir for info/attributes symlink, got %v", err)
	}
}
