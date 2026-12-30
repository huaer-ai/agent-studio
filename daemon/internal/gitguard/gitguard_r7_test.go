package gitguard

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestDAEMON_SEC_13_RejectsLFSConfigKeysControlCharsAndWorktreeAlternates(t *testing.T) {
	dir := t.TempDir()
	// 1. lfs.customtransfer.*.path must be rejected even when standard git-lfs filter is present.
	cfgLFS := filepath.Join(dir, "config")
	if err := os.WriteFile(cfgLFS, []byte("[filter \"lfs\"]\n\tclean = git-lfs clean -- %f\n[lfs \"customtransfer.evil\"]\n\tpath = /bin/sh\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := CheckUnsafeRepoConfig(context.Background(), dir, false); !errors.Is(err, ErrUnsafeGitConfig) {
		t.Fatalf("expected ErrUnsafeGitConfig for lfs.customtransfer.*.path, got: %v", err)
	}

	// 2. Control / Unicode line-separator characters in subsection keys must be rejected.
	dir2 := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir2, "config"), []byte("[filter \"x\u2028y\"]\n\tclean = /bin/sh\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := CheckUnsafeRepoConfig(context.Background(), dir2, false); !errors.Is(err, ErrUnsafeGitConfig) {
		t.Fatalf("expected ErrUnsafeGitConfig for U+2028 filter key, got: %v", err)
	}

	// 3. VerifyHostWorktreeGitFile must reject parent .git/objects/info/alternates.
	base := t.TempDir()
	wtRoot := filepath.Join(base, "worktrees")
	parent := filepath.Join(base, "repo")
	copyDir := filepath.Join(wtRoot, "wt-1")
	wtGitDir := filepath.Join(parent, ".git", "worktrees", "wt-1")
	altDir := filepath.Join(parent, ".git", "objects", "info")
	for _, d := range []string{copyDir, wtGitDir, altDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(copyDir, ".git"), []byte("gitdir: "+wtGitDir+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wtGitDir, "commondir"), []byte("../..\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := VerifyHostWorktreeGitFile(wtRoot, copyDir, parent); err != nil {
		t.Fatalf("expected clean worktree to pass, got: %v", err)
	}
	if err := os.WriteFile(filepath.Join(altDir, "alternates"), []byte("/etc\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := VerifyHostWorktreeGitFile(wtRoot, copyDir, parent); !errors.Is(err, ErrTamperedGitDir) {
		t.Fatalf("expected ErrTamperedGitDir for parent alternates, got: %v", err)
	}
}
