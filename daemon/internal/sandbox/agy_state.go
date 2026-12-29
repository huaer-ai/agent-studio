package sandbox

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const managedContainerAgyToken = "/etc/agent-studio/agy-auth/antigravity-oauth-token"

// ensureAgyTokenProjectionNoFollow prepares <agentStateDir>/.gemini/antigravity-cli/antigravity-oauth-token
// as a symlink pointing strictly at the container read-only managed token path using FD-relative O_NOFOLLOW
// operations so a compromised container can never trick the host daemon into following symlinks or mutating
// arbitrary host files.
func ensureAgyTokenProjectionNoFollow(agentStateDir string, stateMode os.FileMode) error {
	stateFD, err := syscall.Open(agentStateDir, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("unsafe-sandbox-state-dir: open %s without following symlinks: %w", agentStateDir, err)
	}
	defer func() { _ = syscall.Close(stateFD) }()

	var stateStat syscall.Stat_t
	hasStateStat := syscall.Fstat(stateFD, &stateStat) == nil
	matchOwner := func(fd int) {
		if os.Geteuid() == 0 && hasStateStat && (stateStat.Uid > 0 || stateStat.Gid > 0) {
			_ = syscall.Fchown(fd, int(stateStat.Uid), int(stateStat.Gid))
		}
	}

	if err := syscall.Mkdirat(stateFD, ".gemini", uint32(stateMode)); err != nil && !errors.Is(err, syscall.EEXIST) {
		return fmt.Errorf("mkdirat .gemini: %w", err)
	}
	geminiFD, err := syscall.Openat(stateFD, ".gemini", syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("unsafe-sandbox-agy-auth: refusing symlink or non-directory .gemini: %w", err)
	}
	defer func() { _ = syscall.Close(geminiFD) }()
	if err := syscall.Fchmod(geminiFD, uint32(stateMode)); err != nil {
		return fmt.Errorf("fchmod sandbox .gemini dir: %w", err)
	}
	matchOwner(geminiFD)

	if err := syscall.Mkdirat(geminiFD, "antigravity-cli", uint32(stateMode)); err != nil && !errors.Is(err, syscall.EEXIST) {
		return fmt.Errorf("mkdirat .gemini/antigravity-cli: %w", err)
	}
	cliFD, err := syscall.Openat(geminiFD, "antigravity-cli", syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("unsafe-sandbox-agy-auth: refusing symlink or non-directory .gemini/antigravity-cli: %w", err)
	}
	defer func() { _ = syscall.Close(cliFD) }()
	if err := syscall.Fchmod(cliFD, uint32(stateMode)); err != nil {
		return fmt.Errorf("fchmod sandbox .gemini/antigravity-cli dir: %w", err)
	}
	matchOwner(cliFD)

	curTarget, err := readlinkAt(cliFD, "antigravity-oauth-token")
	if err == nil {
		if curTarget == managedContainerAgyToken {
			return nil
		}
		if rmErr := syscall.Unlinkat(cliFD, "antigravity-oauth-token"); rmErr != nil && !errors.Is(rmErr, syscall.ENOENT) {
			return fmt.Errorf("unlinkat stale agy token symlink: %w", rmErr)
		}
		if lnErr := symlinkAt(managedContainerAgyToken, cliFD, "antigravity-oauth-token"); lnErr != nil {
			if errors.Is(lnErr, syscall.EEXIST) {
				if cur, rerr := readlinkAt(cliFD, "antigravity-oauth-token"); rerr == nil && cur == managedContainerAgyToken {
					return nil
				}
			}
			return fmt.Errorf("symlinkat agy token: %w", lnErr)
		}
		return nil
	}
	if errors.Is(err, syscall.ENOENT) {
		if lnErr := symlinkAt(managedContainerAgyToken, cliFD, "antigravity-oauth-token"); lnErr != nil {
			if errors.Is(lnErr, syscall.EEXIST) {
				if cur, rerr := readlinkAt(cliFD, "antigravity-oauth-token"); rerr == nil && cur == managedContainerAgyToken {
					return nil
				}
			}
			return fmt.Errorf("symlinkat agy token: %w", lnErr)
		}
		return nil
	}
	return fmt.Errorf("unsafe-sandbox-agy-auth: .gemini/antigravity-cli/antigravity-oauth-token is not a managed symlink (%w)", err)
}

// agyEnvAuthDir returns the per-sandbox host directory bind-mounted :ro at /etc/agent-studio/agy-auth
// for writable sandboxes only (empty unless agy is actually run in that sandbox; never mounted on :ro Verifiers).
func agyEnvAuthDir(agentStateDir string) string {
	return filepath.Join(filepath.Dir(agentStateDir), "agy-auth")
}

func privateHostAgyTokenPath(managedConfigDir string) string {
	if strings.TrimSpace(managedConfigDir) == "" {
		return ""
	}
	return filepath.Join(filepath.Dir(filepath.Clean(managedConfigDir)), "runtime-auth-private", "agy", "antigravity-oauth-token")
}

func copyAgyTokenToEnvNoFollow(envAuthDir, srcTokenPath string, dirMode os.FileMode) error {
	if strings.TrimSpace(srcTokenPath) == "" {
		return nil
	}
	raw, err := os.ReadFile(srcTokenPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("read private agy token: %w", err)
	}
	if err := os.MkdirAll(envAuthDir, dirMode); err != nil {
		return fmt.Errorf("mkdir sandbox agy-auth dir: %w", err)
	}
	fi, lerr := os.Lstat(envAuthDir)
	if lerr != nil || !fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("unsafe-sandbox-agy-auth: refusing symlink or non-directory %s", envAuthDir)
	}
	if err := os.Chmod(envAuthDir, dirMode); err != nil {
		return fmt.Errorf("chmod sandbox agy-auth dir: %w", err)
	}
	fileMode := os.FileMode(0o600)
	if dirMode&0o070 != 0 {
		fileMode = 0o640
	}
	if os.Geteuid() == 0 {
		_ = os.Chown(envAuthDir, 0, UnprivilegedStudioGID)
	}
	target := filepath.Join(envAuthDir, "antigravity-oauth-token")
	if tfi, serr := os.Lstat(target); serr == nil && tfi.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("unsafe-sandbox-agy-auth: refusing symlink at %s", target)
	}
	tmp, err := os.CreateTemp(envAuthDir, ".antigravity-oauth-token.tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err = tmp.Write(raw); err == nil {
		err = tmp.Chmod(fileMode)
	}
	if err == nil && os.Geteuid() == 0 {
		_ = tmp.Chown(0, UnprivilegedStudioGID)
	}
	err = errors.Join(err, tmp.Close())
	if err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, target); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

// EnsureAgyTokenProjection safely projects the read-only short-lived Antigravity token
// exclusively into <stateRoot>/sandboxes/<envID>/agy-auth (never shared managedDir, never :ro Verifiers)
// and creates the container-side symlink without rebuilding the container (DAEMON-SEC-01).
func (m *Manager) EnsureAgyTokenProjection(ctx context.Context, envID string) error {
	cleanID := strings.TrimSpace(envID)
	if cleanID == "" || cleanID == "." || cleanID == ".." || strings.ContainsAny(cleanID, "/\\") {
		return fmt.Errorf("invalid sandbox env_id %q", envID)
	}
	probeCtx := ctx
	var cancel context.CancelFunc
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		probeCtx, cancel = context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
	}
	info := m.Probe(probeCtx)
	if probeCtx.Err() != nil {
		return fmt.Errorf("docker-unavailable: probe timed out before preparing sandbox agy token: %w", probeCtx.Err())
	}
	if !info.Available {
		return errors.New("docker-unavailable: cannot determine sandbox identity mode while Docker engine is unreachable")
	}
	if isRO, roErr := m.hasReadOnlyContainerForEnv(probeCtx, cleanID); roErr == nil && isRO {
		return fmt.Errorf("unsafe-sandbox-agy-auth: refusing to project agy token into read-only verifier %s", cleanID)
	}
	unlockEnv := m.lockSandboxEnv(cleanID)
	defer unlockEnv()
	_, stateMode, sharedDirMode := bindIdentity(info.Rootless, os.Geteuid(), os.Getegid())
	agentStateDir := filepath.Join(m.stateRoot, "sandboxes", cleanID, "agent-state")
	if err := copyAgyTokenToEnvNoFollow(agyEnvAuthDir(agentStateDir), privateHostAgyTokenPath(m.managedConfigDir), sharedDirMode); err != nil {
		return err
	}
	return ensureAgyTokenProjectionNoFollow(agentStateDir, stateMode)
}
