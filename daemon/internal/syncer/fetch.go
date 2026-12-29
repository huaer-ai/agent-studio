package syncer

import (
	"context"
	"encoding/base64"
	"fmt"
	"io/fs"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/gitguard"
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
	// AllowFileProtocol is strictly for unit tests using local git repositories; production leaves it false (#52).
	AllowFileProtocol bool
	// LookupIPAddr overrides DNS resolution for SSRF testing (defaults to net.DefaultResolver.LookupIPAddr).
	LookupIPAddr func(ctx context.Context, host string) ([]net.IPAddr, error)
}

// SyncGit clones a shallow copy of cloneURL into a staging directory, strips .git metadata
// (guaranteeing zero auth config or repo bloat in the read-only sandbox mount), normalizes
// group-mapped permissions without following symlinks, and swaps it into destDir.
func (f GitFetcher) SyncGit(ctx context.Context, destDir, cloneURL, ref, authHeader string) error {
	trimmedURL := strings.TrimSpace(cloneURL)
	if trimmedURL == "" || strings.HasPrefix(trimmedURL, "-") {
		return fmt.Errorf("invalid git clone URL %q", cloneURL)
	}
	if !f.AllowFileProtocol && !strings.HasPrefix(strings.ToLower(trimmedURL), "https://") {
		return fmt.Errorf("git clone URL must use https:// (got %q)", cloneURL)
	}
	if ref != "" && (strings.HasPrefix(ref, "-") || strings.ContainsAny(ref, " \t\r\n\x00")) {
		return fmt.Errorf("invalid git ref %q", ref)
	}
	timeout := f.Timeout
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	if !f.AllowFileProtocol {
		u, uerr := url.Parse(trimmedURL)
		if uerr != nil || !strings.EqualFold(u.Scheme, "https") || u.Host == "" || u.User != nil {
			return fmt.Errorf("invalid https git clone URL %q", cloneURL)
		}
		if err := checkGitCloneHostDNS(runCtx, u.Host, isAllowPrivateRFC1918(ctx), f.LookupIPAddr); err != nil {
			return err
		}
	}

	dirMode := f.DirMode
	if dirMode == 0 {
		dirMode = managedDirMode()
	}
	parentDir := filepath.Dir(destDir)
	if err := ensureDirMode(parentDir, dirMode); err != nil {
		return err
	}
	tmpRoot, err := os.MkdirTemp(parentDir, "."+filepath.Base(destDir)+".stage-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(tmpRoot) }()
	stage := filepath.Join(tmpRoot, "tree")

	args := gitguard.HardenedHTTPSFetchArgs(f.AllowFileProtocol)
	args = append(args, "clone", "--depth", "1", "--single-branch")
	if ref != "" {
		args = append(args, "--branch", ref)
	}
	args = append(args, "--", trimmedURL, stage)

	cmd := exec.CommandContext(runCtx, "git", args...)
	env := scrubbedGitEnv(f.AllowFileProtocol)
	if authHeader != "" {
		origin, ok := gitOriginScope(trimmedURL)
		if !ok {
			return fmt.Errorf("refusing to send git credentials to non-HTTP(S) URL %q", cloneURL)
		}
		if f.AllowFileProtocol {
			if rewritten, rok := resolveTestInsteadOfOrigin(trimmedURL); rok {
				origin = rewritten
			}
		}
		env = append(env,
			"GIT_CONFIG_COUNT=1",
			"GIT_CONFIG_KEY_0=http."+origin+".extraHeader",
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

func gitOriginScope(rawURL string) (string, bool) {
	u, err := url.Parse(rawURL)
	if err != nil || u.Host == "" {
		return "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return "", false
	}
	return scheme + "://" + u.Host + "/", true
}

// resolveTestInsteadOfOrigin maps test-only GIT_CONFIG_GLOBAL url.*.insteadOf rewrites
// so AllowFileProtocol tests still scope http.<origin>.extraHeader strictly to the rewritten origin.
func resolveTestInsteadOfOrigin(rawURL string) (string, bool) {
	cfg := os.Getenv("GIT_CONFIG_GLOBAL")
	if cfg == "" || cfg == "/dev/null" {
		return "", false
	}
	out, err := exec.Command("git", "config", "--file", cfg, "--get-regexp", `^url\..*\.insteadof$`).Output()
	if err != nil {
		return "", false
	}
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		key, val, ok := strings.Cut(line, " ")
		if !ok || val == "" || !strings.HasPrefix(rawURL, val) {
			continue
		}
		target := strings.TrimSuffix(strings.TrimPrefix(key, "url."), ".insteadof")
		if origin, ok := gitOriginScope(target); ok {
			return origin, true
		}
	}
	return "", false
}

var gitSubprocessEnvAllowlist = map[string]struct{}{
	"PATH":          {},
	"HOME":          {},
	"USER":          {},
	"LOGNAME":       {},
	"TMPDIR":        {},
	"LANG":          {},
	"LC_ALL":        {},
	"LC_CTYPE":      {},
	"TZ":            {},
	"SSL_CERT_FILE": {},
	"SSL_CERT_DIR":  {},
	"HTTP_PROXY":    {},
	"HTTPS_PROXY":   {},
	"ALL_PROXY":     {},
	"NO_PROXY":      {},
	"http_proxy":    {},
	"https_proxy":   {},
	"all_proxy":     {},
	"no_proxy":      {},
}

// scrubbedGitEnv builds a minimal allowlisted environment for host-side git fetches so host secrets
// (e.g. AGENT_STUDIO_HOST_TOKEN, cloud/LLM credentials) and git trace/config overrides are never inherited (DAEMON-SEC-05).
func scrubbedGitEnv(allowGlobalConfig bool) []string {
	out := make([]string, 0, len(gitSubprocessEnvAllowlist)+5)
	for _, kv := range os.Environ() {
		k, _, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		if allowGlobalConfig && k == "GIT_CONFIG_GLOBAL" {
			out = append(out, kv)
			continue
		}
		if _, allowed := gitSubprocessEnvAllowlist[k]; allowed {
			out = append(out, kv)
		}
	}
	out = append(out,
		"GIT_TERMINAL_PROMPT=0",
		"GIT_ASKPASS=/bin/false",
		"GIT_CONFIG_NOSYSTEM=1",
	)
	if !allowGlobalConfig {
		out = append(out, "GIT_CONFIG_GLOBAL=/dev/null")
	}
	return out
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

func isGitPluginSource(sourceKind string) bool {
	return sourceKind == "github" || sourceKind == "gitlab" || sourceKind == "git"
}

func canonicalHttpsHost(raw string) (string, error) {
	lower := strings.ToLower(strings.TrimSpace(raw))
	if lower == "" {
		return "", nil
	}
	if !gitHostRe.MatchString(lower) {
		return "", fmt.Errorf("invalid git host %q", raw)
	}
	colon := strings.LastIndexByte(lower, ':')
	if colon == -1 {
		return lower, nil
	}
	port, err := strconv.Atoi(lower[colon+1:])
	if err != nil || port < 1 || port > 65535 {
		return "", fmt.Errorf("invalid port in git host %q", raw)
	}
	if port == 443 {
		return lower[:colon], nil
	}
	return fmt.Sprintf("%s:%d", lower[:colon], port), nil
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
		if seg == "" || seg == "." || seg == ".." || strings.ContainsAny(seg, " \t\r\n?#:\\@%") {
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
	if strings.Contains(u.RawPath, "%") || strings.Contains(trimmed, "%") {
		return "", "", fmt.Errorf("plugin source URL %q must not contain percent-encoded path segments", raw)
	}
	host, hostErr := canonicalHttpsHost(u.Host)
	if hostErr != nil || host == "" {
		return "", "", fmt.Errorf("invalid git host %q in plugin source URL", u.Host)
	}
	repo, err := normalizeGitRepoPath(u.Path, sourceKind)
	if err != nil {
		return "", "", err
	}
	return host, repo, nil
}

func resolvePluginSpec(pl proto.PluginSpec) (host, repo, gitGateway, cloneURL, fetchHost string, err error) {
	rawHost := strings.ToLower(strings.TrimSpace(pl.Host))
	if rawHost != "" && !gitHostRe.MatchString(rawHost) {
		return "", "", "", "", "", fmt.Errorf("plugin %q has invalid host %q", pl.Name, pl.Host)
	}
	if pl.Ref != "" && (strings.HasPrefix(strings.TrimSpace(pl.Ref), "-") || strings.ContainsAny(pl.Ref, " \t\r\n\x00")) {
		return "", "", "", "", "", fmt.Errorf("plugin %q has invalid ref %q", pl.Name, pl.Ref)
	}
	switch pl.SourceKind {
	case "github", "gitlab":
		host, err = canonicalHttpsHost(rawHost)
		if err != nil {
			return "", "", "", "", "", fmt.Errorf("plugin %q: %w", pl.Name, err)
		}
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
		if pl.SourceKind == "github" && isPrivateOrLoopbackHost(host) {
			return "", "", "", "", "", fmt.Errorf("plugin %q host %q must not target loopback or private IP literals", pl.Name, host)
		}
		if pl.SourceKind == "gitlab" && isLoopbackOrMetadataHost(host) {
			return "", "", "", "", "", fmt.Errorf("plugin %q host %q must not target loopback or metadata IP literals", pl.Name, host)
		}
		gitGateway = fmt.Sprintf("http://127.0.0.1:18080/_git/%s/%s.git", host, repo)
		cloneURL = fmt.Sprintf("https://%s/%s.git", host, repo)
		return host, repo, gitGateway, cloneURL, host, nil
	case "git":
		src := strings.TrimSpace(pl.Source)
		if src == "" || strings.HasPrefix(src, "-") {
			return "", "", "", "", "", fmt.Errorf("plugin %q (git) requires a valid https:// source URL", pl.Name)
		}
		srcHost, srcRepo, srcErr := parseGitHubOrGitLabSourceURL(src, "git")
		if srcErr != nil {
			return "", "", "", "", "", fmt.Errorf("plugin %q: %w", pl.Name, srcErr)
		}
		if isPrivateOrLoopbackHost(srcHost) {
			return "", "", "", "", "", fmt.Errorf("plugin %q host %q must not target loopback or private IP literals", pl.Name, srcHost)
		}
		return srcHost, srcRepo, "", fmt.Sprintf("https://%s/%s.git", srcHost, srcRepo), srcHost, nil
	default:
		return rawHost, strings.TrimSpace(pl.Repo), "", "", rawHost, nil
	}
}

func buildGitAuthHeader(sourceKind, token string) string {
	if token == "" {
		return ""
	}
	// Both GitHub and GitLab Git-over-HTTPS require HTTP Basic authentication (not REST PRIVATE-TOKEN).
	username := "x-access-token"
	if sourceKind == "gitlab" {
		username = "oauth2"
	}
	cred := base64.StdEncoding.EncodeToString([]byte(username + ":" + token))
	return "Authorization: Basic " + cred
}

// safeAssetName maps any plugin name to a safe ASCII directory segment using locale- and
// Unicode-case-table-independent ASCII folding (matching schema.mjs pluginAssetName identically).
func safeAssetName(raw string) string {
	var b strings.Builder
	for _, r := range raw {
		if r >= 'A' && r <= 'Z' {
			r += 'a' - 'A'
		}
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
