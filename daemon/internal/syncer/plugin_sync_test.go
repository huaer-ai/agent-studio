package syncer

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func setupLocalGitMap(t *testing.T, baseDir string) {
	t.Helper()
	gitCfg := filepath.Join(baseDir, "local-map.gitconfig")
	cfgBody := "[url \"file://" + baseDir + "/\"]\n\tinsteadOf = https://git.corp.internal/\n"
	if err := os.WriteFile(gitCfg, []byte(cfgBody), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", gitCfg)
}

func initLocalPluginRepo(t *testing.T, dir, branch string, files map[string]struct {
	body string
	mode os.FileMode
}, symlinks map[string]string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	runGit := func(args ...string) {
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=test", "GIT_AUTHOR_EMAIL=test@example.invalid",
			"GIT_COMMITTER_NAME=test", "GIT_COMMITTER_EMAIL=test@example.invalid",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %s (%v)", args, string(out), err)
		}
	}
	runGit("init", "-b", branch)
	for rel, spec := range files {
		full := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(spec.body), spec.mode); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(full, spec.mode); err != nil {
			t.Fatal(err)
		}
	}
	for rel, target := range symlinks {
		full := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, full); err != nil {
			t.Fatal(err)
		}
	}
	runGit("add", "-A")
	runGit("commit", "-m", "initial")
}

func readOpencodePlugins(t *testing.T, managedDir string) []string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(managedDir, "backends/opencode/opencode.json"))
	if err != nil {
		t.Fatalf("read opencode.json: %v", err)
	}
	var doc struct {
		Plugin []string `json:"plugin"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal opencode.json: %v", err)
	}
	return doc.Plugin
}

// assertMappedGroupCanReadAndExec verifies every path component from managedDir down to target
// (including across relative symlinks into managedDir/plugin-store/...) grants traversal/read
// (and execute when wantExec is true) to a mapped non-root UID (10001) sharing only the daemon's
// primary GID (mirroring rootful root-daemon container 10001:<egid>).
func assertMappedGroupCanReadAndExec(t *testing.T, managedDir, target string, wantExec bool) {
	t.Helper()
	checkChain := func(root, leaf string) {
		rel, err := filepath.Rel(root, leaf)
		if err != nil || strings.HasPrefix(rel, "..") {
			t.Fatalf("target %q escapes managedDir %q: %v", leaf, root, err)
		}
		cur := root
		parts := strings.Split(rel, string(filepath.Separator))
		for i, part := range append([]string{""}, parts...) {
			if part != "" {
				cur = filepath.Join(cur, part)
			}
			st, err := os.Lstat(cur)
			if err != nil {
				t.Fatalf("lstat %s: %v", cur, err)
			}
			if st.Mode()&os.ModeSymlink != 0 {
				continue
			}
			perm := st.Mode().Perm()
			if i < len(parts) {
				if perm&0o050 != 0o050 {
					t.Fatalf("dir %s mode %04o lacks group r-x required by 10001:<egid>", cur, perm)
				}
				continue
			}
			if perm&0o040 == 0 {
				t.Fatalf("file %s mode %04o lacks group read required by 10001:<egid>", cur, perm)
			}
			if wantExec && perm&0o010 == 0 {
				t.Fatalf("executable %s mode %04o lost group execute bit", cur, perm)
			}
			if !wantExec && perm&0o111 != 0 {
				t.Fatalf("non-executable %s mode %04o unexpectedly executable", cur, perm)
			}
		}
	}
	checkChain(managedDir, target)
	resolvedManaged, err := filepath.EvalSymlinks(managedDir)
	if err != nil {
		t.Fatalf("eval symlinks for managedDir %s: %v", managedDir, err)
	}
	resolved, err := filepath.EvalSymlinks(target)
	if err != nil {
		t.Fatalf("eval symlinks for %s: %v", target, err)
	}
	checkChain(resolvedManaged, resolved)

	// When running as root, actually open & read the file as mapped UID 10001:<egid> (zero supplementary groups).
	if os.Geteuid() == 0 {
		cmd := exec.Command("/bin/sh", "-ec", `cat "$1" >/dev/null`, "sh", target)
		if wantExec {
			cmd = exec.Command("/bin/sh", "-ec", `test -r "$1" && test -x "$1"`, "sh", target)
		}
		cmd.SysProcAttr = &syscall.SysProcAttr{
			Credential: &syscall.Credential{Uid: 10001, Gid: uint32(os.Getegid())},
		}
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("mapped UID 10001:<egid> failed accessing %s: %s (%v)", target, string(out), err)
		}
	}
}

func TestPluginSyncGroupPermissionsUnderStrictUmask0077AndNoSymlinkFollow(t *testing.T) {
	// Under root, place the test root directly in /tmp with 0755 traversal ONLY on the test
	// ancestor (mirroring a container bind-mount root at /etc/agent-studio/managed) without
	// relaxing any daemon-managed permissions.
	var tmp string
	if os.Geteuid() == 0 {
		var err error
		tmp, err = os.MkdirTemp("/tmp", "as-syncer-umask-*")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(tmp) })
		if err := os.Chmod(tmp, 0o755); err != nil {
			t.Fatal(err)
		}
	} else {
		tmp = t.TempDir()
	}

	outsideDir := filepath.Join(tmp, "outside-private")
	if err := os.MkdirAll(outsideDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(outsideDir, 0o700); err != nil {
		t.Fatal(err)
	}
	outsideSecret := filepath.Join(outsideDir, "outside-secret.txt")
	if err := os.WriteFile(outsideSecret, []byte("private-host-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(outsideSecret, 0o600); err != nil {
		t.Fatal(err)
	}

	repoDir := filepath.Join(tmp, "org/plugin-repo.git")
	initLocalPluginRepo(t, repoDir, "main", map[string]struct {
		body string
		mode os.FileMode
	}{
		"index.js":         {body: "export const marker = 'UMASK_OK';\n", mode: 0o644},
		"nested/entry.mjs": {body: "export const nested = true;\n", mode: 0o644},
		"bin/run.sh":       {body: "#!/bin/sh\necho ok\n", mode: 0o755},
	}, map[string]string{
		"escape-link": outsideSecret,
	})
	setupLocalGitMap(t, tmp)

	oldUmask := syscall.Umask(0o077)
	defer syscall.Umask(oldUmask)

	managedDir := filepath.Join(tmp, "managed")
	s := New(managedDir).WithFetcher(GitFetcher{Timeout: 10 * time.Second, AllowFileProtocol: true})
	// Exercise root-daemon group-mapped mode (10001:<egid>) deterministically even on unprivileged CI runners.
	s.euidFn = func() int { return 0 }

	count, warnings, err := s.SyncWithSecrets(context.Background(), "p-umask", "d-1", proto.ProfileContent{
		Plugins: []proto.PluginSpec{
			{Name: "umask-plug", Backend: "opencode", SourceKind: "git", Source: "https://git.corp.internal/org/plugin-repo.git", Ref: "main"},
		},
	}, nil)
	if err != nil || count != 1 || len(warnings) != 0 {
		t.Fatalf("SyncWithSecrets failed: count=%d warnings=%v err=%v", count, warnings, err)
	}

	ocPlugins := readOpencodePlugins(t, managedDir)
	if len(ocPlugins) != 1 || ocPlugins[0] != "/etc/agent-studio/managed/plugins/umask-plug" {
		t.Fatalf("unexpected opencode plugin projection: %v", ocPlugins)
	}
	hostPluginRoot := filepath.Join(managedDir, strings.TrimPrefix(ocPlugins[0], "/etc/agent-studio/managed/"))

	assertMappedGroupCanReadAndExec(t, managedDir, filepath.Join(managedDir, "backends/opencode/opencode.json"), false)
	assertMappedGroupCanReadAndExec(t, managedDir, filepath.Join(hostPluginRoot, "index.js"), false)
	assertMappedGroupCanReadAndExec(t, managedDir, filepath.Join(hostPluginRoot, "nested/entry.mjs"), false)
	assertMappedGroupCanReadAndExec(t, managedDir, filepath.Join(hostPluginRoot, "bin/run.sh"), true)

	// Open the projected plugin entry file directly and verify contents.
	body, err := os.ReadFile(filepath.Join(hostPluginRoot, "index.js"))
	if err != nil || !strings.Contains(string(body), "UMASK_OK") {
		t.Fatalf("read projected plugin index.js failed: %q err=%v", string(body), err)
	}
	// Symlink target outside daemon-managed tree MUST remain untouched (0600).
	if st, err := os.Stat(outsideSecret); err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("external symlink target mode mutated! want 0600, got %v (%v)", st, err)
	}
}

func TestPluginNameCollisionRejectedBeforeDiskWriteAndDistinctReposIsolated(t *testing.T) {
	tmp := t.TempDir()
	repoA := filepath.Join(tmp, "org/repo-a.git")
	repoB := filepath.Join(tmp, "org/repo-b.git")
	initLocalPluginRepo(t, repoA, "main", map[string]struct {
		body string
		mode os.FileMode
	}{"marker.txt": {body: "MARKER_REPO_A\n", mode: 0o644}}, nil)
	initLocalPluginRepo(t, repoB, "main", map[string]struct {
		body string
		mode os.FileMode
	}{"marker.txt": {body: "MARKER_REPO_B\n", mode: 0o644}}, nil)
	setupLocalGitMap(t, tmp)

	managedDir := filepath.Join(tmp, "managed")
	s := New(managedDir).WithFetcher(GitFetcher{Timeout: 10 * time.Second, AllowFileProtocol: true})

	// 1. Colliding case variants MUST be rejected BEFORE writing anything to disk, naming both plugins.
	for _, pair := range [][2]string{{"TeamTools", "teamtools"}, {"teamtools", "TeamTools"}, {"foo/bar", "foo_bar"}} {
		_, _, err := s.SyncWithSecrets(context.Background(), "p-col", "d-col", proto.ProfileContent{
			Plugins: []proto.PluginSpec{
				{Name: pair[0], Backend: "opencode", SourceKind: "git", Source: "https://git.corp.internal/org/repo-a.git", Ref: "main"},
				{Name: pair[1], Backend: "opencode", SourceKind: "git", Source: "https://git.corp.internal/org/repo-b.git", Ref: "main"},
			},
		}, nil)
		if err == nil || !strings.Contains(err.Error(), pair[0]) || !strings.Contains(err.Error(), pair[1]) {
			t.Fatalf("expected collision error naming %q and %q, got: %v", pair[0], pair[1], err)
		}
		if _, statErr := os.Stat(managedDir); !os.IsNotExist(statErr) {
			t.Fatalf("collision must fail BEFORE creating managedDir on disk: %v", statErr)
		}
	}

	// 2. Non-colliding names MUST each materialize their own repo contents cleanly.
	count, warnings, err := s.SyncWithSecrets(context.Background(), "p-ok", "d-ok", proto.ProfileContent{
		Plugins: []proto.PluginSpec{
			{Name: "team-tools-a", Backend: "opencode", SourceKind: "git", Source: "https://git.corp.internal/org/repo-a.git", Ref: "main"},
			{Name: "team-tools-b", Backend: "opencode", SourceKind: "git", Source: "https://git.corp.internal/org/repo-b.git", Ref: "main"},
		},
	}, nil)
	if err != nil || count != 2 || len(warnings) != 0 {
		t.Fatalf("distinct plugins sync failed: count=%d warnings=%v err=%v", count, warnings, err)
	}
	ocPlugins := readOpencodePlugins(t, managedDir)
	if !slices.Equal(ocPlugins, []string{"/etc/agent-studio/managed/plugins/team-tools-a", "/etc/agent-studio/managed/plugins/team-tools-b"}) {
		t.Fatalf("unexpected distinct plugin projections: %v", ocPlugins)
	}
	gotA, _ := os.ReadFile(filepath.Join(managedDir, "plugins/team-tools-a/marker.txt"))
	gotB, _ := os.ReadFile(filepath.Join(managedDir, "plugins/team-tools-b/marker.txt"))
	if strings.TrimSpace(string(gotA)) != "MARKER_REPO_A" || strings.TrimSpace(string(gotB)) != "MARKER_REPO_B" {
		t.Fatalf("distinct checkouts mixed markers: A=%q B=%q", string(gotA), string(gotB))
	}
}

func TestGitHubAndGitLabSourceURLNormalizedAndFetchedAndUnsupportedRejected(t *testing.T) {
	tmp := t.TempDir()
	ghRepo := filepath.Join(tmp, "gh-repos/review-fixture/editor.git")
	glRepo := filepath.Join(tmp, "gl-repos/group/sub/gl-editor.git")
	initLocalPluginRepo(t, ghRepo, "main", map[string]struct {
		body string
		mode os.FileMode
	}{"marker.txt": {body: "GITHUB_SOURCE_MARKER\n", mode: 0o644}}, nil)
	initLocalPluginRepo(t, glRepo, "main", map[string]struct {
		body string
		mode os.FileMode
	}{"marker.txt": {body: "GITLAB_SOURCE_MARKER\n", mode: 0o644}}, nil)

	// Route https://github.com/ and https://gitlab.corp.internal:8443/ to local file:// repos offline.
	gitCfg := filepath.Join(tmp, "test.gitconfig")
	cfgBody := "[url \"file://" + filepath.Join(tmp, "gh-repos") + "/\"]\n\tinsteadOf = https://github.com/\n" +
		"[url \"file://" + filepath.Join(tmp, "gl-repos") + "/\"]\n\tinsteadOf = https://gitlab.corp.internal:8443/\n"
	if err := os.WriteFile(gitCfg, []byte(cfgBody), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", gitCfg)

	managedDir := filepath.Join(tmp, "managed")
	s := New(managedDir).WithFetcher(GitFetcher{Timeout: 10 * time.Second, AllowFileProtocol: true})

	count, warnings, err := s.SyncWithSecrets(context.Background(), "p-src", "d-src", proto.ProfileContent{
		Plugins: []proto.PluginSpec{
			{Name: "editor-tools", Backend: "opencode", SourceKind: "github", Source: "https://github.com/review-fixture/editor.git", Ref: "main"},
			{Name: "gl-editor", Backend: "opencode", SourceKind: "gitlab", Source: "https://gitlab.corp.internal:8443/group/sub/gl-editor/", Ref: "main"},
		},
	}, nil)
	if err != nil || count != 2 || len(warnings) != 0 {
		t.Fatalf("github/gitlab source URL sync failed: count=%d warnings=%v err=%v", count, warnings, err)
	}

	ocPlugins := readOpencodePlugins(t, managedDir)
	if !slices.Equal(ocPlugins, []string{"/etc/agent-studio/managed/plugins/editor-tools", "/etc/agent-studio/managed/plugins/gl-editor"}) {
		t.Fatalf("expected local checkout paths for source URLs, got: %v", ocPlugins)
	}
	gotGH, _ := os.ReadFile(filepath.Join(managedDir, "plugins/editor-tools/marker.txt"))
	gotGL, _ := os.ReadFile(filepath.Join(managedDir, "plugins/gl-editor/marker.txt"))
	if strings.TrimSpace(string(gotGH)) != "GITHUB_SOURCE_MARKER" || strings.TrimSpace(string(gotGL)) != "GITLAB_SOURCE_MARKER" {
		t.Fatalf("unexpected source URL checkout markers: gh=%q gl=%q", string(gotGH), string(gotGL))
	}

	// Unsupported source URLs or missing repo/source MUST error (never silently skipped or counted).
	for _, bad := range []proto.PluginSpec{
		{Name: "bad-ssh", Backend: "opencode", SourceKind: "github", Source: "ssh://git@github.com/org/repo.git"},
		{Name: "bad-http", Backend: "opencode", SourceKind: "gitlab", Source: "http://gitlab.com/org/repo.git"},
		{Name: "bad-scp", Backend: "opencode", SourceKind: "github", Source: "git@github.com:org/repo.git"},
		{Name: "bad-gh-web", Backend: "opencode", SourceKind: "github", Source: "https://github.com/org/repo/tree/main"},
		{Name: "bad-gl-web", Backend: "opencode", SourceKind: "gitlab", Source: "https://gitlab.com/group/repo/-/tree/main"},
		{Name: "bad-missing", Backend: "opencode", SourceKind: "github"},
		{Name: "bad-host-mismatch", Backend: "opencode", SourceKind: "gitlab", Host: "gitlab.a.internal", Source: "https://gitlab.b.internal/org/repo.git"},
		{Name: "bad-git-empty", Backend: "opencode", SourceKind: "git"},
	} {
		n, _, badErr := s.SyncWithSecrets(context.Background(), "p-bad", "d-bad", proto.ProfileContent{Plugins: []proto.PluginSpec{bad}}, nil)
		if badErr == nil || n != 0 {
			t.Fatalf("expected rejection for %+v, got count=%d err=%v", bad, n, badErr)
		}
	}
}

func TestGitPluginRefreshFailurePreservesVerifiedCacheAndNeverFallsBackToBareName(t *testing.T) {
	tmp := t.TempDir()
	repoDir := filepath.Join(tmp, "org/offline-repo.git")
	parkedDir := filepath.Join(tmp, "org/offline-repo-parked")
	initLocalPluginRepo(t, repoDir, "main", map[string]struct {
		body string
		mode os.FileMode
	}{"entry.js": {body: "REV_1\n", mode: 0o644}}, nil)
	setupLocalGitMap(t, tmp)

	managedDir := filepath.Join(tmp, "managed")
	s := New(managedDir).WithFetcher(GitFetcher{Timeout: 5 * time.Second, AllowFileProtocol: true})
	spec := proto.PluginSpec{
		Name:       "offline-review-plugin",
		Backend:    "opencode",
		SourceKind: "git",
		Source:     "https://git.corp.internal/org/offline-repo.git",
		Ref:        "main",
	}

	// 1. Repo available -> local path projected, zero warnings.
	_, warnings, err := s.SyncWithSecrets(context.Background(), "p-off", "d-1", proto.ProfileContent{Plugins: []proto.PluginSpec{spec}}, nil)
	if err != nil || len(warnings) != 0 {
		t.Fatalf("sync 1 failed: warnings=%v err=%v", warnings, err)
	}
	wantPath := "/etc/agent-studio/managed/plugins/offline-review-plugin"
	if got := readOpencodePlugins(t, managedDir); !slices.Equal(got, []string{wantPath}) {
		t.Fatalf("sync 1 projection = %v, want [%s]", got, wantPath)
	}
	entryPath := filepath.Join(managedDir, "plugins/offline-review-plugin/entry.js")
	st1, err := os.Stat(entryPath)
	if err != nil {
		t.Fatalf("stat entry.js after sync 1: %v", err)
	}
	ino1 := st1.Sys().(*syscall.Stat_t).Ino

	// 2. Repo temporarily unavailable (same source & ref) -> warning emitted, verified cache & inode preserved!
	if err := os.Rename(repoDir, parkedDir); err != nil {
		t.Fatal(err)
	}
	_, warnings, err = s.SyncWithSecrets(context.Background(), "p-off", "d-1", proto.ProfileContent{Plugins: []proto.PluginSpec{spec}}, nil)
	if err != nil || len(warnings) == 0 {
		t.Fatalf("sync 2 expected warning without fatal error: warnings=%v err=%v", warnings, err)
	}
	if got := readOpencodePlugins(t, managedDir); !slices.Equal(got, []string{wantPath}) {
		t.Fatalf("sync 2 must preserve verified local path instead of bare name, got: %v", got)
	}
	st2, err := os.Stat(entryPath)
	if err != nil || st2.Sys().(*syscall.Stat_t).Ino != ino1 {
		t.Fatalf("sync 2 must keep cached entry.js inode intact: err=%v ino1=%d ino2=%v", err, ino1, st2)
	}

	// 3. #48: Repo unavailable AND ref changed -> MUST abort before commit/prune so working main checkout is preserved!
	changedRef := spec
	changedRef.Ref = "v2"
	if _, _, err = s.SyncWithSecrets(context.Background(), "p-off", "d-2", proto.ProfileContent{Plugins: []proto.PluginSpec{changedRef}}, nil); err == nil || !strings.Contains(err.Error(), "plugin-fetch-failed") {
		t.Fatalf("sync 3 expected plugin-fetch-failed error preserving working checkout, got err=%v", err)
	}
	if got := readOpencodePlugins(t, managedDir); !slices.Equal(got, []string{wantPath}) {
		t.Fatalf("sync 3 must preserve previously published working plugin, got: %v", got)
	}
	if gotBody, _ := os.ReadFile(entryPath); strings.TrimSpace(string(gotBody)) != "REV_1" {
		t.Fatalf("sync 3 must preserve REV_1 checkout on disk, got %q", string(gotBody))
	}

	// 4. First-time unreachable Git plugin (no cache) -> structured failure + zero projection, never bare name!
	brandNew := proto.PluginSpec{Name: "never-cloned", Backend: "opencode", SourceKind: "git", Source: "https://git.corp.internal/org/missing-repo.git", Ref: "main"}
	out4, err := s.SyncDetailed(context.Background(), "p-new", "d-new", proto.ProfileContent{Plugins: []proto.PluginSpec{brandNew}}, nil)
	if err != nil || len(out4.Warnings) == 0 || out4.PluginsProjected != 0 || len(out4.PluginFailures) != 1 || out4.PluginFailures[0].ReusedCache {
		t.Fatalf("sync 4 expected unreused structured failure: out=%+v err=%v", out4, err)
	}
	if got := readOpencodePlugins(t, managedDir); len(got) != 0 {
		t.Fatalf("sync 4 unreachable git plugin must NOT emit bare display name, got: %v", got)
	}

	// 5. Repo recovers with new commit -> fresh clone updates checkout & clears warnings.
	if err := os.Rename(parkedDir, repoDir); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "entry.js"), []byte("REV_2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("git", "-C", repoDir, "commit", "-am", "rev2")
	cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=test", "GIT_AUTHOR_EMAIL=test@example.invalid", "GIT_COMMITTER_NAME=test", "GIT_COMMITTER_EMAIL=test@example.invalid")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git commit rev2 failed: %s (%v)", string(out), err)
	}
	_, warnings, err = s.SyncWithSecrets(context.Background(), "p-off", "d-3", proto.ProfileContent{Plugins: []proto.PluginSpec{spec}}, nil)
	if err != nil || len(warnings) != 0 {
		t.Fatalf("sync 5 recovery failed: warnings=%v err=%v", warnings, err)
	}
	if got := readOpencodePlugins(t, managedDir); !slices.Equal(got, []string{wantPath}) {
		t.Fatalf("sync 5 projection = %v, want [%s]", got, wantPath)
	}
	gotBody, _ := os.ReadFile(entryPath)
	if strings.TrimSpace(string(gotBody)) != "REV_2" {
		t.Fatalf("sync 5 expected refreshed REV_2, got %q", string(gotBody))
	}
}
