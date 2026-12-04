package syncer

import (
	"context"
	"encoding/base64"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// Fetcher abstracts host-side pre-syncing of remote GitHub/GitLab/git plugins & skills
// into the read-only managed_config_dir so secrets stay strictly in host RAM (I10).
type Fetcher interface {
	SyncGit(ctx context.Context, destDir, cloneURL, ref, authHeader string) error
}

// GitFetcher performs shallow host-side git syncs using transient GIT_CONFIG_* env auth
// so credentials are NEVER written to .git/config or passed on argv (I10).
type GitFetcher struct {
	Timeout time.Duration
}

// SyncGit clones a shallow copy of cloneURL into a staging directory, strips .git metadata
// (guaranteeing zero auth config or repo bloat in the read-only sandbox mount), and swaps it into destDir.
func (f GitFetcher) SyncGit(ctx context.Context, destDir, cloneURL, ref, authHeader string) error {
	timeout := f.Timeout
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	if err := os.MkdirAll(filepath.Dir(destDir), 0o750); err != nil {
		return err
	}
	stage := destDir + ".stage"
	_ = os.RemoveAll(stage)
	defer func() { _ = os.RemoveAll(stage) }()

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
	_ = os.RemoveAll(destDir)
	return os.Rename(stage, destDir)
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
