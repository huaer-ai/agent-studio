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
	"unsafe"
)

const managedContainerCodexConfig = "/etc/agent-studio/managed/backends/codex/config.toml"

func symlinkAt(target string, dirfd int, linkName string) error {
	tPtr, err := syscall.BytePtrFromString(target)
	if err != nil {
		return err
	}
	lPtr, err := syscall.BytePtrFromString(linkName)
	if err != nil {
		return err
	}
	_, _, errno := syscall.Syscall(syscall.SYS_SYMLINKAT, uintptr(unsafe.Pointer(tPtr)), uintptr(dirfd), uintptr(unsafe.Pointer(lPtr)))
	if errno != 0 {
		return errno
	}
	return nil
}

func readlinkAt(dirfd int, name string) (string, error) {
	nPtr, err := syscall.BytePtrFromString(name)
	if err != nil {
		return "", err
	}
	buf := make([]byte, 4096)
	n, _, errno := syscall.Syscall6(
		syscall.SYS_READLINKAT,
		uintptr(dirfd),
		uintptr(unsafe.Pointer(nPtr)),
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(len(buf)),
		0, 0,
	)
	if errno != 0 {
		return "", errno
	}
	return string(buf[:n]), nil
}

// ensureCodexConfigNoFollow prepares <agentStateDir>/.codex/config.toml using strictly FD-relative
// O_NOFOLLOW operations so a malicious or broken symlink placed inside the container-writable
// agent-state mount can NEVER trick the host daemon into chmodding or modifying arbitrary host paths.
func ensureCodexConfigNoFollow(agentStateDir string, stateMode os.FileMode) error {
	stateFD, err := syscall.Open(agentStateDir, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("unsafe-sandbox-state-dir: open %s without following symlinks: %w", agentStateDir, err)
	}
	defer func() { _ = syscall.Close(stateFD) }()

	if err := syscall.Fchmod(stateFD, uint32(stateMode)); err != nil {
		return fmt.Errorf("fchmod sandbox state dir: %w", err)
	}
	if err := syscall.Mkdirat(stateFD, ".codex", uint32(stateMode)); err != nil && !errors.Is(err, syscall.EEXIST) {
		return fmt.Errorf("mkdirat .codex: %w", err)
	}
	codexFD, err := syscall.Openat(stateFD, ".codex", syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("unsafe-sandbox-codex-dir: refusing symlink or non-directory .codex: %w", err)
	}
	defer func() { _ = syscall.Close(codexFD) }()

	if err := syscall.Fchmod(codexFD, uint32(stateMode)); err != nil {
		return fmt.Errorf("fchmod sandbox .codex dir: %w", err)
	}
	curTarget, err := readlinkAt(codexFD, "config.toml")
	if err == nil {
		if curTarget == managedContainerCodexConfig {
			return nil
		}
		if rmErr := syscall.Unlinkat(codexFD, "config.toml"); rmErr != nil {
			return fmt.Errorf("unlinkat stale .codex/config.toml symlink: %w", rmErr)
		}
		if lnErr := symlinkAt(managedContainerCodexConfig, codexFD, "config.toml"); lnErr != nil {
			return fmt.Errorf("symlinkat .codex/config.toml: %w", lnErr)
		}
		return nil
	}
	if errors.Is(err, syscall.ENOENT) {
		if lnErr := symlinkAt(managedContainerCodexConfig, codexFD, "config.toml"); lnErr != nil {
			return fmt.Errorf("symlinkat .codex/config.toml: %w", lnErr)
		}
		return nil
	}
	// EINVAL means config.toml exists and is a non-symlink (regular file or directory): fail closed!
	return fmt.Errorf("unsafe-sandbox-codex-config: .codex/config.toml is not a managed symlink (%w)", err)
}

// EnsureCodexConfig safely migrates or verifies <stateRoot>/sandboxes/<envID>/agent-state/.codex/config.toml
// for both newly created and pre-existing upgraded sandboxes without rebuilding the container or losing sessions.
// Enforces a bounded Docker probe timeout and fails closed when Docker identity mode cannot be determined.
func (m *Manager) EnsureCodexConfig(ctx context.Context, envID string) error {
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
		return fmt.Errorf("docker-unavailable: probe timed out before preparing sandbox codex config: %w", probeCtx.Err())
	}
	if !info.Available {
		return errors.New("docker-unavailable: cannot determine sandbox identity mode while Docker engine is unreachable")
	}
	_, stateMode, _ := bindIdentity(info.Rootless, os.Geteuid(), os.Getegid())
	agentStateDir := filepath.Join(m.stateRoot, "sandboxes", cleanID, "agent-state")
	return ensureCodexConfigNoFollow(agentStateDir, stateMode)
}
