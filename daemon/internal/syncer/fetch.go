package syncer

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

var gitHostRe = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$`)

// Fetcher abstracts host-side pre-syncing of remote GitHub/GitLab/git plugins & skills
// into the read-only managed_config_dir so secrets stay strictly in host RAM (I10).
type Fetcher interface {
	SyncGit(ctx context.Context, destDir, cloneURL, ref, authHeader string) error
}

// GitFetcher performs shallow host-side git syncs using transient GIT_CONFIG_* env auth
// so credentials are NEVER written to .git/config or passed on argv (I10).
type GitFetcher struct {
	Timeout time.Duration
	// DirMode optionally overrides the target directory mode (defaults to managedDirMode()).
	DirMode os.FileMode
}

// SyncGit clones a shallow copy of cloneURL into a staging directory, strips .git metadata
// (guaranteeing zero auth config or repo bloat in the read-only sandbox mount), normalizes
// group-mapped permissions without following symlinks, and atomically swaps it into destDir.
func (f GitFetcher) SyncGit(ctx context.Context, destDir, cloneURL, ref, authHeader string) error {
	timeout := f.Timeout
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	dirMode := f.DirMode
	if dirMode == 0 {
		dirMode = managedDirMode()
	}
	pluginsDir := filepath.Dir(destDir)
	if err := os.MkdirAll(pluginsDir, dirMode); err != nil {
		return err
	}
	if err := os.Chmod(pluginsDir, dirMode); err != nil {
		return err
	}
	tmpRoot, err := os.MkdirTemp(pluginsDir, "."+filepath.Base(destDir)+".stage-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(tmpRoot) }()
	stage := filepath.Join(tmpRoot, "tree")

	args := []string{"clone", "--depth", "1", "--single-branch"}
	if ref != "" {
		args = append(args, "--branch", ref)
	}
	args = append(args, cloneURL, stage)

	cmd := exec.CommandContext(runCtx, "git", args...)
	env := append([]string{}, os.Environ()...)
	env = append(env, "GIT_TERMINAL_PROMPT=0", "GIT_ASKPASS=/bin/false")
	if authHeader != "" {
		env = append(env,
			"GIT_CONFIG_COUNT=1",
			"GIT_CONFIG_KEY_0=http.extraHeader",
			"GIT_CONFIG_VALUE_0="+authHeader,
		)
	}
	cmd.Env = env
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("git clone %s failed: %s (%w)", cloneURL, strings.TrimSpace(string(out)), err)
	}
	// Strip .git so the read-only sandbox mount never contains git config or extra metadata.
	_ = os.RemoveAll(filepath.Join(stage, ".git"))
	// Normalize permissions BEFORE publishing so group-mapped sandboxes (10001:<egid>) can traverse
	// and read checked-out files even under UMask=0077, while never following symlinks.
	if err := normalizePluginTreePermissions(stage, dirMode); err != nil {
		return fmt.Errorf("normalize plugin permissions: %w", err)
	}
	return swapDirectory(stage, destDir)
}

func swapDirectory(stage, destDir string) error {
	if _, err := os.Lstat(destDir); err == nil {
		backup := filepath.Join(filepath.Dir(destDir), "."+filepath.Base(destDir)+".prev-"+strconv.FormatInt(time.Now().UnixNano(), 36))
		if err := os.Rename(destDir, backup); err != nil {
			return err
		}
		if err := os.Rename(stage, destDir); err != nil {
			_ = os.Rename(backup, destDir)
			return err
		}
		_ = os.RemoveAll(backup)
		return nil
	}
	return os.Rename(stage, destDir)
}

// normalizePluginTreePermissions enforces deterministic permissions on daemon-managed plugin trees:
// dirs get dirMode (0750 for root daemon, 0700 otherwise); regular files get 0640 or 0750 if owner-executable.
// Symlinks are NEVER followed or chmodded.
func normalizePluginTreePermissions(root string, dirMode os.FileMode) error {
	rootInfo, err := os.Lstat(root)
	if err != nil {
		return err
	}
	if rootInfo.Mode()&fs.ModeSymlink != 0 || !rootInfo.IsDir() {
		return nil
	}
	return filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.Type()&fs.ModeSymlink != 0 {
			return nil
		}
		info, err := os.Lstat(path)
		if err != nil {
			return err
		}
		if info.Mode()&fs.ModeSymlink != 0 {
			return nil
		}
		if info.IsDir() {
			return os.Chmod(path, dirMode)
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		fileMode := os.FileMode(0o640)
		if info.Mode()&0o100 != 0 {
			fileMode = 0o750
		}
		return os.Chmod(path, fileMode)
	})
}

type pluginCacheMeta struct {
	Name       string `json:"name"`
	SourceKind string `json:"source_kind"`
	CloneURL   string `json:"clone_url"`
	Ref        string `json:"ref"`
}

func pluginMetaPath(managedDir, assetName string) string {
	return filepath.Join(managedDir, "plugins", assetName+".meta.json")
}

func canReuseCachedPlugin(destDir, metaPath, sourceKind, cloneURL, ref string) bool {
	info, err := os.Lstat(destDir)
	if err != nil || info.Mode()&fs.ModeSymlink != 0 || !info.IsDir() {
		return false
	}
	raw, err := os.ReadFile(metaPath)
	if err != nil {
		return false
	}
	var meta pluginCacheMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		return false
	}
	return meta.SourceKind == sourceKind && meta.CloneURL == cloneURL && meta.Ref == ref
}

func isGitPluginSource(sourceKind string) bool {
	return sourceKind == "github" || sourceKind == "gitlab" || sourceKind == "git"
}

func normalizeGitRepoPath(raw, sourceKind string) (string, error) {
	cleaned := strings.TrimSpace(raw)
	cleaned = strings.TrimPrefix(cleaned, "/")
	cleaned = strings.TrimSuffix(cleaned, "/")
	if strings.HasSuffix(strings.ToLower(cleaned), ".git") {
		cleaned = cleaned[:len(cleaned)-4]
	}
	parts := strings.Split(cleaned, "/")
	if len(parts) < 2 {
		return "", fmt.Errorf("invalid repository path %q: expected owner/repo", raw)
	}
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." || strings.ContainsAny(seg, " \t\r\n?#:\\@") {
			return "", fmt.Errorf("invalid repository path segment %q in %q", seg, raw)
		}
	}
	if sourceKind == "github" && len(parts) != 2 {
		return "", fmt.Errorf("invalid github repository path %q: expected owner/repo", raw)
	}
	if sourceKind == "gitlab" {
		for _, seg := range parts {
			if seg == "-" {
				return "", fmt.Errorf("invalid gitlab repository path %q: web UI paths are not clone URLs", raw)
			}
		}
	}
	return strings.Join(parts, "/"), nil
}

func parseGitHubOrGitLabSourceURL(raw, sourceKind string) (string, string, error) {
	trimmed := strings.TrimSpace(raw)
	if !strings.HasPrefix(strings.ToLower(trimmed), "https://") {
		return "", "", fmt.Errorf("github/gitlab plugin source %q must be an https://<host>/<owner>/<repo>[.git] URL", raw)
	}
	u, err := url.Parse(trimmed)
	if err != nil || !strings.EqualFold(u.Scheme, "https") {
		return "", "", fmt.Errorf("invalid github/gitlab plugin source URL %q", raw)
	}
	if u.User != nil {
		return "", "", fmt.Errorf("plugin source URL must not embed credentials; use credential_ref")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return "", "", fmt.Errorf("plugin source URL %q must not include query string or fragment", raw)
	}
	host := strings.TrimSuffix(strings.ToLower(u.Host), ":443")
	if !gitHostRe.MatchString(host) {
		return "", "", fmt.Errorf("invalid git host %q in plugin source URL", host)
	}
	repo, err := normalizeGitRepoPath(u.Path, sourceKind)
	if err != nil {
		return "", "", err
	}
	return host, repo, nil
}

func resolvePluginSpec(pl proto.PluginSpec) (host, repo, gitGateway, cloneURL, fetchHost string, err error) {
	host = strings.ToLower(strings.TrimSpace(pl.Host))
	if host != "" && !gitHostRe.MatchString(host) {
		return "", "", "", "", "", fmt.Errorf("plugin %q has invalid host %q", pl.Name, pl.Host)
	}
	switch pl.SourceKind {
	case "github", "gitlab":
		hasRepo := strings.TrimSpace(pl.Repo) != ""
		hasSource := strings.TrimSpace(pl.Source) != ""
		if !hasRepo && !hasSource {
			return "", "", "", "", "", fmt.Errorf("plugin %q (%s) requires repo (owner/name) or https source URL", pl.Name, pl.SourceKind)
		}
		if hasRepo {
			repo, err = normalizeGitRepoPath(pl.Repo, pl.SourceKind)
			if err != nil {
				return "", "", "", "", "", fmt.Errorf("plugin %q: %w", pl.Name, err)
			}
		}
		if hasSource {
			srcHost, srcRepo, srcErr := parseGitHubOrGitLabSourceURL(pl.Source, pl.SourceKind)
			if srcErr != nil {
				return "", "", "", "", "", fmt.Errorf("plugin %q: %w", pl.Name, srcErr)
			}
			if host != "" && host != srcHost {
				return "", "", "", "", "", fmt.Errorf("plugin %q host %q conflicts with source host %q", pl.Name, host, srcHost)
			}
			if repo != "" && repo != srcRepo {
				return "", "", "", "", "", fmt.Errorf("plugin %q repo %q conflicts with source repo %q", pl.Name, repo, srcRepo)
			}
			host = srcHost
			repo = srcRepo
		}
		if host == "" {
			if pl.SourceKind == "github" {
				host = "github.com"
			} else {
				host = "gitlab.com"
			}
		}
		gitGateway = fmt.Sprintf("http://127.0.0.1:18080/_git/%s/%s.git", host, repo)
		cloneURL = fmt.Sprintf("https://%s/%s.git", host, repo)
		return host, repo, gitGateway, cloneURL, host, nil
	case "git":
		src := strings.TrimSpace(pl.Source)
		if src == "" {
			return "", "", "", "", "", fmt.Errorf("plugin %q (git) requires non-empty source", pl.Name)
		}
		if u, uErr := url.Parse(src); uErr == nil {
			if u.User != nil {
				return "", "", "", "", "", errors.New("git plugin source must not embed credentials; use credential_ref")
			}
			fetchHost = strings.ToLower(u.Hostname())
		}
		return host, strings.TrimSpace(pl.Repo), "", src, fetchHost, nil
	default:
		return host, strings.TrimSpace(pl.Repo), "", "", host, nil
	}
}

func buildGitAuthHeader(sourceKind, token string) string {
	if token == "" {
		return ""
	}
	if sourceKind == "gitlab" {
		return "PRIVATE-TOKEN: " + token
	}
	cred := base64.StdEncoding.EncodeToString([]byte("x-access-token:" + token))
	return "Authorization: Basic " + cred
}

func safeAssetName(raw string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	res := strings.Trim(b.String(), "._")
	if res == "" {
		return "asset"
	}
	return res
}

func isSyntheticTestHost(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	return strings.HasSuffix(h, ".invalid") || h == "example.com" || strings.HasSuffix(h, ".example.com")
}
