// Package gitguard provides shared hardened Git invocation flags, scrubbed environments,
// malicious repository config pre-scanning, Second-Line-of-Defense .git structural checks,
// upstream URL normalization, and symlink-safe directory removal (M2, I10, #54).
package gitguard

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

var (
	ErrUnsafeGitConfig       = errors.New("unsafe-git-config")
	ErrTamperedGitDir        = errors.New("tampered-git-dir")
	ErrInvalidGitRef         = errors.New("invalid-git-ref")
	ErrUpstreamHostForbidden = errors.New("worktree-upstream-host-not-allowed")
	ErrInvalidUpstreamURL    = errors.New("invalid-upstream-url")
)

var (
	filterCmdRe      = regexp.MustCompile(`(?s)^filter\..+\.(?:clean|smudge|process)$`)
	diffTextconvRe   = regexp.MustCompile(`(?s)^diff\..+\.(?:textconv|command|driver)$`)
	extensionsKeyRe  = regexp.MustCompile(`(?s)^extensions\..+$`)
	lfsUnsafeRe      = regexp.MustCompile(`(?s)^lfs\..+$`)
	alwaysUnsafeRe   = regexp.MustCompile(`(?s)^(?:include\.path|includeif\..+\.path|core\.(?:worktree|alternaterefscommand|hookspath|fsmonitor|pager|editor|sshcommand|gitproxy|askpass)|merge\..+\.driver|remote\..+\.(?:promisor|partialclonefilter|uploadpack|receivepack|vcs|proxy)|ssh\.variant|gpg(?:\.(?:openpgp|x509|ssh))?\.program|gpg\.ssh\.defaultkeycommand|submodule\.recurse|submodule\..+\.update|diff\.external|alias\..+)$`)
	strictNetworkRe  = regexp.MustCompile(`(?s)^(?:credential\.(?:.+\.)?helper|protocol\.allow|protocol\..+\.allow|http\.(?:.+\.)?(?:proxy|proxyauthmethod|sslverify|sslcainfo|sslcapath|sslbackend|schannelcheckrevoke|extraheader|cookiefile|followredirects|sslkey|sslcert)|url\..+\.(?:push)?insteadof)$`)
	allowedLFSFilter = map[string]struct{}{
		"git-lfs clean -- %f":           {},
		"git-lfs smudge -- %f":          {},
		"git-lfs smudge --skip -- %f":   {},
		"git-lfs filter-process":        {},
		"git-lfs filter-process --skip": {},
	}
)

// HardenedBaseArgs returns -c flags matching git-parse.mjs BASE_CONFIG plus strict protocol/exec lockouts.
func HardenedBaseArgs() []string {
	return []string{
		"-c", "core.hooksPath=/dev/null",
		"-c", "core.fsmonitor=false",
		"-c", "core.pager=cat",
		"-c", "core.editor=:",
		"-c", "core.alternateRefsCommand=",
		"-c", "core.sshCommand=/bin/false",
		"-c", "core.askPass=/bin/false",
		"-c", "core.gitProxy=/bin/false",
		"-c", "commit.gpgSign=false",
		"-c", "protocol.ext.allow=never",
		"-c", "credential.helper=",
		"-c", "advice.detachedHead=false",
		"-c", "color.ui=false",
		"-c", "gpg.program=false",
		"-c", "gpg.openpgp.program=false",
		"-c", "gpg.x509.program=false",
		"-c", "gpg.ssh.program=false",
		"-c", "log.showSignature=false",
		"-c", "submodule.recurse=false",
		"-c", "diff.external=",
	}
}

// HardenedHTTPSFetchArgs returns shared hardened -c flags for daemon HTTPS plugin/skill clones (M2 §3.3).
func HardenedHTTPSFetchArgs(allowFileAndHTTP bool) []string {
	args := []string{
		"-c", "protocol.allow=never",
		"-c", "protocol.https.allow=always",
		"-c", "protocol.ext.allow=never",
		"-c", "http.followRedirects=false",
		"-c", "core.hooksPath=/dev/null",
		"-c", "core.fsmonitor=false",
		"-c", "submodule.recurse=false",
		"-c", "core.symlinks=false",
		"-c", "diff.external=",
		"-c", "core.sshCommand=/bin/false",
	}
	if allowFileAndHTTP {
		return append(args, "-c", "protocol.file.allow=always", "-c", "protocol.http.allow=always")
	}
	return append(args, "-c", "protocol.file.allow=never", "-c", "protocol.http.allow=never")
}

// ScrubbedEnv builds a clean git execution environment blocking host config/hooks/credential inheritance.
func ScrubbedEnv(allowLocalFile bool) []string {
	pathVal := os.Getenv("PATH")
	if pathVal == "" {
		pathVal = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
	}
	allowProto := ""
	if allowLocalFile {
		allowProto = "file"
	}
	return []string{
		"PATH=" + pathVal,
		"HOME=/nonexistent",
		"LC_ALL=C",
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL=/dev/null",
		"GIT_TERMINAL_PROMPT=0",
		"GIT_OPTIONAL_LOCKS=0",
		"GIT_PAGER=cat",
		"GIT_EDITOR=:",
		"GIT_ASKPASS=/bin/false",
		"GIT_SSH_COMMAND=/bin/false",
		"GIT_PROXY_COMMAND=/bin/false",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES=",
		"GIT_ALLOW_PROTOCOL=" + allowProto,
	}
}

// RunGit executes git with HardenedBaseArgs, ScrubbedEnv, and optional extra environment bindings.
func RunGit(ctx context.Context, dir string, allowLocalFile bool, extraEnv []string, subArgs ...string) (string, string, error) {
	args := make([]string, 0, len(HardenedBaseArgs())+len(subArgs)+2)
	args = append(args, HardenedBaseArgs()...)
	if dir != "" {
		args = append(args, "-C", dir)
	}
	args = append(args, subArgs...)
	cmd := exec.CommandContext(ctx, "git", args...)
	env := ScrubbedEnv(allowLocalFile)
	if len(extraEnv) > 0 {
		env = append(env, extraEnv...)
	}
	cmd.Env = env
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	return stdout.String(), stderr.String(), err
}

// CheckUnsafeRepoConfig parses <gitDir>/config and <gitDir>/config.worktree with --no-includes and rejects dangerous keys (M2 §3.3, #54, S2-P0-1).
func CheckUnsafeRepoConfig(ctx context.Context, gitDir string, strictNetwork bool) error {
	for _, name := range []string{"config", "config.worktree"} {
		if err := checkUnsafeConfigFile(ctx, filepath.Join(gitDir, name), strictNetwork); err != nil {
			return err
		}
	}
	return nil
}

func checkUnsafeConfigFile(ctx context.Context, cfgPath string, strictNetwork bool) error {
	fi, err := os.Lstat(cfgPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("%w: stat %s: %v", ErrUnsafeGitConfig, cfgPath, err)
	}
	if fi.Mode()&os.ModeSymlink != 0 || !fi.Mode().IsRegular() {
		return fmt.Errorf("%w: %s must be a regular file", ErrUnsafeGitConfig, cfgPath)
	}
	cmd := exec.CommandContext(ctx, "git", "config", "--no-includes", "--file", cfgPath, "--list", "-z")
	cmd.Env = ScrubbedEnv(false)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%w: failed to parse %s: %s (%v)", ErrUnsafeGitConfig, cfgPath, strings.TrimSpace(stderr.String()), err)
	}
	var bad []string
	seen := make(map[string]struct{})
	for _, entry := range strings.Split(stdout.String(), "\x00") {
		if entry == "" {
			continue
		}
		key, val, _ := strings.Cut(entry, "\n")
		keyLower := strings.ToLower(strings.TrimSpace(key))
		valTrim := strings.TrimSpace(val)
		if keyLower == "" {
			continue
		}
		unsafe := hasControlOrLineSep(key)
		switch {
		case unsafe:
		case lfsUnsafeRe.MatchString(keyLower):
			unsafe = true
		case keyLower == "core.repositoryformatversion":
			if valTrim != "0" && valTrim != "1" {
				unsafe = true
			}
		case extensionsKeyRe.MatchString(keyLower):
			valLower := strings.ToLower(valTrim)
			if keyLower != "extensions.objectformat" || (valLower != "sha1" && valLower != "sha256") {
				unsafe = true
			}
		case filterCmdRe.MatchString(keyLower):
			if _, ok := allowedLFSFilter[valTrim]; !ok {
				unsafe = true
			}
		case diffTextconvRe.MatchString(keyLower):
			unsafe = true
		case alwaysUnsafeRe.MatchString(keyLower):
			unsafe = true
		case strictNetwork && strictNetworkRe.MatchString(keyLower):
			unsafe = true
		}
		if unsafe {
			if _, dup := seen[keyLower]; !dup {
				seen[keyLower] = struct{}{}
				bad = append(bad, keyLower)
			}
		}
	}
	if len(bad) > 0 {
		return fmt.Errorf("%w: refused unsafe repository git config keys: %s", ErrUnsafeGitConfig, strings.Join(bad, ", "))
	}
	return nil
}

func hasControlOrLineSep(s string) bool {
	for _, r := range s {
		if r <= 0x1f || r == 0x7f || r == '\u2028' || r == '\u2029' {
			return true
		}
	}
	return false
}
