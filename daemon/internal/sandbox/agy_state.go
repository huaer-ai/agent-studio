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

const managedContainerAgyToken = "/etc/agent-studio/managed/runtime-auth/agy/antigravity-oauth-token"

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
		if rmErr := syscall.Unlinkat(cliFD, "antigravity-oauth-token"); rmErr != nil {
			return fmt.Errorf("unlinkat stale agy token symlink: %w", rmErr)
		}
		if lnErr := symlinkAt(managedContainerAgyToken, cliFD, "antigravity-oauth-token"); lnErr != nil {
			return fmt.Errorf("symlinkat agy token: %w", lnErr)
		}
		return nil
	}
	if errors.Is(err, syscall.ENOENT) {
		if lnErr := symlinkAt(managedContainerAgyToken, cliFD, "antigravity-oauth-token"); lnErr != nil {
			return fmt.Errorf("symlinkat agy token: %w", lnErr)
		}
		return nil
	}
	return fmt.Errorf("unsafe-sandbox-agy-auth: .gemini/antigravity-cli/antigravity-oauth-token is not a managed symlink (%w)", err)
}

// EnsureAgyTokenProjection safely projects the read-only managed Antigravity short-lived token
// into <agentStateDir>/.gemini/antigravity-cli/antigravity-oauth-token without rebuilding the container.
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
	_, stateMode, _ := bindIdentity(info.Rootless, os.Geteuid(), os.Getegid())
	agentStateDir := filepath.Join(m.stateRoot, "sandboxes", cleanID, "agent-state")
	return ensureAgyTokenProjectionNoFollow(agentStateDir, stateMode)
}
