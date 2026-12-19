package gitguard

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCheckUnsafeRepoConfigBlocksAllMaliciousKeys(t *testing.T) {
	ctx := context.Background()
	cases := []struct {
		name          string
		cfg           string
		strictNetwork bool
		wantErr       bool
	}{
		{name: "clean repo", cfg: "[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote \"origin\"]\n\turl = https://github.com/org/repo.git\n", strictNetwork: true, wantErr: false},
		{name: "git-lfs filter allowed", cfg: "[filter \"lfs\"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n", strictNetwork: true, wantErr: false},
		{name: "malicious core.fsmonitor", cfg: "[core]\n\tfsmonitor = touch /tmp/pwned\n", strictNetwork: false, wantErr: true},
		{name: "malicious core.hooksPath", cfg: "[core]\n\thooksPath = .evil-hooks\n", strictNetwork: false, wantErr: true},
		{name: "malicious core.sshCommand", cfg: "[core]\n\tsshCommand = sh -c id\n", strictNetwork: false, wantErr: true},
		{name: "malicious include.path", cfg: "[include]\n\tpath = /etc/passwd\n", strictNetwork: false, wantErr: true},
		{name: "malicious includeIf", cfg: "[includeIf \"gitdir:/\"]\n\tpath = /tmp/evil.cfg\n", strictNetwork: false, wantErr: true},
		{name: "malicious filter clean", cfg: "[filter \"evil\"]\n\tclean = sh -c pwn\n", strictNetwork: false, wantErr: true},
		{name: "malicious diff textconv", cfg: "[diff \"evil\"]\n\ttextconv = sh -c pwn\n", strictNetwork: false, wantErr: true},
		{name: "malicious diff.external", cfg: "[diff]\n\texternal = sh -c pwn\n", strictNetwork: false, wantErr: true},
		{name: "malicious merge driver", cfg: "[merge \"evil\"]\n\tdriver = sh -c pwn\n", strictNetwork: false, wantErr: true},
		{name: "malicious alias", cfg: "[alias]\n\tstatus = !sh -c pwn\n", strictNetwork: false, wantErr: true},
		{name: "strict blocks url insteadOf", cfg: "[url \"https://evil.example/\"]\n\tinsteadOf = https://github.com/\n", strictNetwork: true, wantErr: true},
		{name: "strict blocks credential helper", cfg: "[credential]\n\thelper = !sh -c pwn\n", strictNetwork: true, wantErr: true},
		{name: "strict blocks http.extraHeader", cfg: "[http]\n\textraHeader = Authorization: Basic secret\n", strictNetwork: true, wantErr: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gitDir := filepath.Join(t.TempDir(), ".git")
			if err := os.MkdirAll(gitDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(gitDir, "config"), []byte(tc.cfg), 0o600); err != nil {
				t.Fatal(err)
			}
			err := CheckUnsafeRepoConfig(ctx, gitDir, tc.strictNetwork)
			if tc.wantErr && !errors.Is(err, ErrUnsafeGitConfig) {
				t.Fatalf("expected ErrUnsafeGitConfig, got %v", err)
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
		})
	}

	// Symlinked .git/config must be rejected before running git config.
	t.Run("symlink config rejected", func(t *testing.T) {
		tmp := t.TempDir()
		target := filepath.Join(tmp, "outside.cfg")
		_ = os.WriteFile(target, []byte("[core]\n\tbare = false\n"), 0o600)
		gitDir := filepath.Join(tmp, ".git")
		_ = os.MkdirAll(gitDir, 0o700)
		_ = os.Symlink(target, filepath.Join(gitDir, "config"))
		if err := CheckUnsafeRepoConfig(ctx, gitDir, false); !errors.Is(err, ErrUnsafeGitConfig) {
			t.Fatalf("expected ErrUnsafeGitConfig for symlinked config, got %v", err)
		}
	})
}

func TestVerifyCopyGitDirRejectsTampering(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	_ = os.MkdirAll(filepath.Join(outside, ".git"), 0o700)

	// 1. Clean copy passes.
	clean := filepath.Join(root, "env-clean")
	_ = os.MkdirAll(filepath.Join(clean, ".git", "objects", "info"), 0o700)
	_ = os.MkdirAll(filepath.Join(clean, ".git", "refs"), 0o700)
	env, err := VerifyCopyGitDir(root, clean)
	if err != nil {
		t.Fatalf("clean copy rejected: %v", err)
	}
	if len(env) != 4 || !strings.HasPrefix(env[0], "GIT_DIR=") {
		t.Fatalf("unexpected locked env: %v", env)
	}

	// 2. .git symlink rejected.
	sym := filepath.Join(root, "env-sym")
	_ = os.MkdirAll(sym, 0o700)
	_ = os.Symlink(filepath.Join(outside, ".git"), filepath.Join(sym, ".git"))
	if _, err := VerifyCopyGitDir(root, sym); !errors.Is(err, ErrTamperedGitDir) {
		t.Fatalf("expected ErrTamperedGitDir for .git symlink, got %v", err)
	}

	// 3. .git regular gitfile rejected.
	gf := filepath.Join(root, "env-gitfile")
	_ = os.MkdirAll(gf, 0o700)
	_ = os.WriteFile(filepath.Join(gf, ".git"), []byte("gitdir: "+filepath.Join(outside, ".git")+"\n"), 0o600)
	if _, err := VerifyCopyGitDir(root, gf); !errors.Is(err, ErrTamperedGitDir) {
		t.Fatalf("expected ErrTamperedGitDir for .git gitfile, got %v", err)
	}

	// 4. alternates rejected.
	alt := filepath.Join(root, "env-alt")
	_ = os.MkdirAll(filepath.Join(alt, ".git", "objects", "info"), 0o700)
	_ = os.WriteFile(filepath.Join(alt, ".git", "objects", "info", "alternates"), []byte(filepath.Join(outside, ".git", "objects")+"\n"), 0o600)
	if _, err := VerifyCopyGitDir(root, alt); !errors.Is(err, ErrTamperedGitDir) {
		t.Fatalf("expected ErrTamperedGitDir for alternates, got %v", err)
	}

	// 5. commondir rejected.
	cd := filepath.Join(root, "env-commondir")
	_ = os.MkdirAll(filepath.Join(cd, ".git"), 0o700)
	_ = os.WriteFile(filepath.Join(cd, ".git", "commondir"), []byte(filepath.Join(outside, ".git")+"\n"), 0o600)
	if _, err := VerifyCopyGitDir(root, cd); !errors.Is(err, ErrTamperedGitDir) {
		t.Fatalf("expected ErrTamperedGitDir for commondir, got %v", err)
	}
}

func TestNormalizeUpstreamURL(t *testing.T) {
	u, h, ok, err := NormalizeUpstreamURL("git@github.com:huaer-ai/agent-studio.git", []string{"github.com"}, true)
	if err != nil || !ok || u != "https://github.com/huaer-ai/agent-studio.git" || h != "github.com" {
		t.Fatalf("scp ssh rewrite failed: u=%q h=%q ok=%v err=%v", u, h, ok, err)
	}
	u, h, ok, err = NormalizeUpstreamURL("ssh://git@gitlab.internal/team/app.git", []string{"gitlab.internal"}, true)
	if err != nil || !ok || u != "https://gitlab.internal/team/app.git" || h != "gitlab.internal" {
		t.Fatalf("ssh:// rewrite failed: u=%q h=%q ok=%v err=%v", u, h, ok, err)
	}
	// Disallowed host rejected when enforceAllowlist=true.
	if _, _, _, err := NormalizeUpstreamURL("git@evil.example:a/b.git", []string{"github.com"}, true); !errors.Is(err, ErrUpstreamHostForbidden) {
		t.Fatalf("expected ErrUpstreamHostForbidden, got %v", err)
	}
	// Local path or empty -> no upstream.
	if _, _, ok, err := NormalizeUpstreamURL("/srv/repos/demo", []string{"github.com"}, true); err != nil || ok {
		t.Fatalf("expected local path to be hasUpstream=false, got ok=%v err=%v", ok, err)
	}
	if _, _, ok, err := NormalizeUpstreamURL("", nil, false); err != nil || ok {
		t.Fatalf("expected empty URL to be hasUpstream=false, got ok=%v err=%v", ok, err)
	}
	// Unsupported protocols / embedded password rejected.
	for _, bad := range []string{"http://github.com/a/b", "ext::sh -c id", "https://user:pass@github.com/a/b", "--upload-pack=evil"} {
		if _, _, _, err := NormalizeUpstreamURL(bad, nil, false); !errors.Is(err, ErrInvalidUpstreamURL) {
			t.Fatalf("expected ErrInvalidUpstreamURL for %q, got %v", bad, err)
		}
	}
}

func TestRemoveDirNoFollowNeverFollowsSymlinksAndHandlesReadOnly(t *testing.T) {
	root := t.TempDir()
	victim := t.TempDir()
	sentinel := filepath.Join(victim, "keep.txt")
	if err := os.WriteFile(sentinel, []byte("precious"), 0o600); err != nil {
		t.Fatal(err)
	}

	target := filepath.Join(root, "env-1")
	roDir := filepath.Join(target, ".git", "objects", "pack")
	if err := os.MkdirAll(roDir, 0o700); err != nil {
		t.Fatal(err)
	}
	roFile := filepath.Join(roDir, "pack-1.idx")
	_ = os.WriteFile(roFile, []byte("ro"), 0o400)
	_ = os.Chmod(roDir, 0o500)
	// Symlink inside target pointing to victim directory.
	if err := os.Symlink(victim, filepath.Join(target, "escape")); err != nil {
		t.Fatal(err)
	}

	if err := RemoveDirNoFollow(root, target); err != nil {
		t.Fatalf("RemoveDirNoFollow failed: %v", err)
	}
	if _, err := os.Lstat(target); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("target still exists: %v", err)
	}
	data, err := os.ReadFile(sentinel)
	if err != nil || string(data) != "precious" {
		t.Fatalf("victim file was damaged through symlink! err=%v data=%q", err, string(data))
	}
}
