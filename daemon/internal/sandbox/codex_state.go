package sandbox

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const (
	managedContainerCodexConfig = "/etc/agent-studio/managed/backends/codex/config.toml"
	codexROMountSentinel        = "codex-ro-mount"
	codexStateDirName           = "codex-state"
)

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
		if rmErr := syscall.Unlinkat(codexFD, "config.toml"); rmErr != nil && !errors.Is(rmErr, syscall.ENOENT) {
			return fmt.Errorf("unlinkat stale .codex/config.toml symlink: %w", rmErr)
		}
		if lnErr := symlinkAt(managedContainerCodexConfig, codexFD, "config.toml"); lnErr != nil {
			if errors.Is(lnErr, syscall.EEXIST) {
				if cur, rerr := readlinkAt(codexFD, "config.toml"); rerr == nil && cur == managedContainerCodexConfig {
					return nil
				}
			}
			return fmt.Errorf("symlinkat .codex/config.toml: %w", lnErr)
		}
		return nil
	}
	if errors.Is(err, syscall.ENOENT) {
		if lnErr := symlinkAt(managedContainerCodexConfig, codexFD, "config.toml"); lnErr != nil {
			if errors.Is(lnErr, syscall.EEXIST) {
				if cur, rerr := readlinkAt(codexFD, "config.toml"); rerr == nil && cur == managedContainerCodexConfig {
					return nil
				}
			}
			return fmt.Errorf("symlinkat .codex/config.toml: %w", lnErr)
		}
		return nil
	}
	// EINVAL means config.toml exists and is a non-symlink (regular file or directory): fail closed!
	return fmt.Errorf("unsafe-sandbox-codex-config: .codex/config.toml is not a managed symlink (%w)", err)
}

// prepareCodexMountpointNoFollow prepares both <agentStateDir>/.codex (directory mountpoint for codex-state)
// and <envRoot>/codex-state/config.toml (0-byte 0444 regular file mountpoint for RO managed config.toml)
// using strictly O_NOFOLLOW FD ops + O_NONBLOCK so symlinks or FIFOs can never escape or hang the daemon (#58, #215).
func prepareCodexMountpointNoFollow(agentStateDir string, stateMode os.FileMode, chownUID, chownGID int) error {
	_, err := prepareCodexMountpointWithStat(agentStateDir, stateMode, chownUID, chownGID)
	return err
}

func prepareCodexMountpointWithStat(agentStateDir string, stateMode os.FileMode, chownUID, chownGID int) (syscall.Stat_t, error) {
	stateFD, err := syscall.Open(agentStateDir, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return syscall.Stat_t{}, fmt.Errorf("unsafe-sandbox-state-dir: open %s without following symlinks: %w", agentStateDir, err)
	}
	defer func() { _ = syscall.Close(stateFD) }()
	if err := syscall.Fchmod(stateFD, uint32(stateMode)); err != nil {
		return syscall.Stat_t{}, fmt.Errorf("fchmod sandbox state dir: %w", err)
	}
	if chownUID > 0 && chownGID > 0 {
		_ = syscall.Fchown(stateFD, chownUID, chownGID)
	}
	if err := syscall.Mkdirat(stateFD, ".codex", uint32(stateMode)); err != nil && !errors.Is(err, syscall.EEXIST) {
		return syscall.Stat_t{}, fmt.Errorf("mkdirat .codex: %w", err)
	}
	codexMountDirFD, err := syscall.Openat(stateFD, ".codex", syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return syscall.Stat_t{}, fmt.Errorf("unsafe-sandbox-codex-dir: refusing symlink or non-directory .codex: %w", err)
	}
	defer func() { _ = syscall.Close(codexMountDirFD) }()
	if err := syscall.Fchmod(codexMountDirFD, uint32(stateMode)); err != nil {
		return syscall.Stat_t{}, fmt.Errorf("fchmod sandbox .codex dir: %w", err)
	}
	if chownUID > 0 && chownGID > 0 {
		_ = syscall.Fchown(codexMountDirFD, chownUID, chownGID)
	}

	envRoot := filepath.Dir(agentStateDir)
	envRootFD, err := syscall.Open(envRoot, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return syscall.Stat_t{}, fmt.Errorf("unsafe-sandbox-state-dir: open %s without following symlinks: %w", envRoot, err)
	}
	defer func() { _ = syscall.Close(envRootFD) }()
	if err := syscall.Mkdirat(envRootFD, codexStateDirName, uint32(stateMode)); err != nil && !errors.Is(err, syscall.EEXIST) {
		return syscall.Stat_t{}, fmt.Errorf("mkdirat %s: %w", codexStateDirName, err)
	}
	codexStateFD, err := syscall.Openat(envRootFD, codexStateDirName, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return syscall.Stat_t{}, fmt.Errorf("unsafe-sandbox-codex-dir: refusing symlink or non-directory %s: %w", codexStateDirName, err)
	}
	defer func() { _ = syscall.Close(codexStateFD) }()
	if err := syscall.Fchmod(codexStateFD, uint32(stateMode)); err != nil {
		return syscall.Stat_t{}, fmt.Errorf("fchmod sandbox %s dir: %w", codexStateDirName, err)
	}
	if chownUID > 0 && chownGID > 0 {
		_ = syscall.Fchown(codexStateFD, chownUID, chownGID)
	}
	if _, linkErr := readlinkAt(codexStateFD, "config.toml"); linkErr == nil {
		if rmErr := syscall.Unlinkat(codexStateFD, "config.toml"); rmErr != nil {
			return syscall.Stat_t{}, fmt.Errorf("unlinkat legacy %s/config.toml symlink: %w", codexStateDirName, rmErr)
		}
	}
	fd, err := syscall.Openat(codexStateFD, "config.toml", syscall.O_CREAT|syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC|syscall.O_NONBLOCK, 0o444)
	if err != nil {
		return syscall.Stat_t{}, fmt.Errorf("unsafe-sandbox-codex-config: create mountpoint %s/config.toml: %w", codexStateDirName, err)
	}
	defer func() { _ = syscall.Close(fd) }()
	var st syscall.Stat_t
	if err := syscall.Fstat(fd, &st); err != nil || (st.Mode&syscall.S_IFMT) != syscall.S_IFREG {
		return syscall.Stat_t{}, fmt.Errorf("unsafe-sandbox-codex-config: %s/config.toml is not a regular file mountpoint", codexStateDirName)
	}
	if st.Size != 0 {
		return syscall.Stat_t{}, fmt.Errorf("unsafe-sandbox-codex-config: %s/config.toml mountpoint stub must be empty (got %d bytes)", codexStateDirName, st.Size)
	}
	if err := syscall.Fchmod(fd, 0o444); err != nil {
		return syscall.Stat_t{}, fmt.Errorf("fchmod %s/config.toml mountpoint: %w", codexStateDirName, err)
	}
	if err := syscall.Fstat(fd, &st); err != nil {
		return syscall.Stat_t{}, fmt.Errorf("fstat %s/config.toml mountpoint: %w", codexStateDirName, err)
	}
	return st, nil
}

func formatCodexMountSentinel(st syscall.Stat_t) string {
	return fmt.Sprintf("v2:%d:%d\n", uint64(st.Dev), uint64(st.Ino))
}

func parseCodexSentinelV2(raw string) (dev, ino uint64, isV2 bool, err error) {
	trimmed := strings.TrimSpace(raw)
	if !strings.HasPrefix(trimmed, "v2:") {
		return 0, 0, false, nil
	}
	parts := strings.Split(strings.TrimPrefix(trimmed, "v2:"), ":")
	if len(parts) != 2 {
		return 0, 0, true, errors.New("unsafe-sandbox-codex-config: malformed v2 mount sentinel")
	}
	dev, err1 := strconv.ParseUint(parts[0], 10, 64)
	ino, err2 := strconv.ParseUint(parts[1], 10, 64)
	if err1 != nil || err2 != nil {
		return 0, 0, true, errors.New("unsafe-sandbox-codex-config: malformed v2 mount sentinel metadata")
	}
	return dev, ino, true, nil
}

func verifyCodexStubFile(dirFD int, checkInode bool, wantDev, wantIno uint64) error {
	fd, err := syscall.Openat(dirFD, "config.toml", syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC|syscall.O_NONBLOCK, 0)
	if err != nil {
		return fmt.Errorf("unsafe-sandbox-codex-config: .codex/config.toml mountpoint missing or symlink: %w", err)
	}
	defer func() { _ = syscall.Close(fd) }()
	var st syscall.Stat_t
	if err := syscall.Fstat(fd, &st); err != nil || (st.Mode&syscall.S_IFMT) != syscall.S_IFREG {
		return fmt.Errorf("unsafe-sandbox-codex-config: .codex/config.toml is not a regular file")
	}
	if st.Size != 0 {
		return fmt.Errorf("unsafe-sandbox-codex-config: .codex/config.toml mountpoint stub was tampered (%d bytes)", st.Size)
	}
	if (st.Mode & 0o222) != 0 {
		return fmt.Errorf("unsafe-sandbox-codex-config: .codex/config.toml mountpoint stub has writable mode %04o", st.Mode&0o777)
	}
	if checkInode && (uint64(st.Dev) != wantDev || uint64(st.Ino) != wantIno) {
		return fmt.Errorf("unsafe-sandbox-codex-config: .codex/config.toml mountpoint inode mismatch")
	}
	return nil
}

// verifyCodexMountpointNoFollow verifies a container created with the RO file bind-mount sentinel (#58, #215).
func verifyCodexMountpointNoFollow(agentStateDir string, stateMode os.FileMode) error {
	envRoot := filepath.Dir(agentStateDir)
	if raw, err := os.ReadFile(filepath.Join(envRoot, codexROMountSentinel)); err == nil {
		return verifyCodexMountpointWithSentinel(agentStateDir, stateMode, string(raw))
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("unsafe-sandbox-codex-config: read mount sentinel: %w", err)
	}
	// Direct helper callers without sentinel file: prefer codex-state if present and legacy stub absent.
	if _, err := os.Lstat(filepath.Join(envRoot, codexStateDirName, "config.toml")); err == nil {
		if _, legacyErr := os.Lstat(filepath.Join(agentStateDir, ".codex", "config.toml")); errors.Is(legacyErr, os.ErrNotExist) {
			return verifyCodexMountpointDirs(agentStateDir, true, false, 0, 0)
		}
	}
	return verifyCodexMountpointDirs(agentStateDir, false, false, 0, 0)
}

func verifyCodexMountpointWithSentinel(agentStateDir string, stateMode os.FileMode, sentinel string) error {
	_ = stateMode
	wantDev, wantIno, isV2, parseErr := parseCodexSentinelV2(sentinel)
	if parseErr != nil {
		return parseErr
	}
	return verifyCodexMountpointDirs(agentStateDir, isV2, isV2, wantDev, wantIno)
}

func verifyCodexMountpointDirs(agentStateDir string, useCodexState, checkInode bool, wantDev, wantIno uint64) error {
	stateFD, err := syscall.Open(agentStateDir, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("unsafe-sandbox-state-dir: open %s without following symlinks: %w", agentStateDir, err)
	}
	defer func() { _ = syscall.Close(stateFD) }()
	codexFD, err := syscall.Openat(stateFD, ".codex", syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("unsafe-sandbox-codex-dir: refusing symlink or non-directory .codex: %w", err)
	}
	defer func() { _ = syscall.Close(codexFD) }()
	if !useCodexState {
		return verifyCodexStubFile(codexFD, checkInode, wantDev, wantIno)
	}
	envRoot := filepath.Dir(agentStateDir)
	envRootFD, err := syscall.Open(envRoot, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("unsafe-sandbox-state-dir: open %s without following symlinks: %w", envRoot, err)
	}
	defer func() { _ = syscall.Close(envRootFD) }()
	codexStateFD, err := syscall.Openat(envRootFD, codexStateDirName, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("unsafe-sandbox-codex-dir: refusing symlink or non-directory %s: %w", codexStateDirName, err)
	}
	defer func() { _ = syscall.Close(codexStateFD) }()
	return verifyCodexStubFile(codexStateFD, checkInode, wantDev, wantIno)
}

// prepareLiveCodexConfig ensures managedConfigDir/backends/codex/.live-config.toml exists as a regular file
// with stable inode and atomically seeded content (#58, #215, #225).
func prepareLiveCodexConfig(managedConfigDir string, sharedDirMode os.FileMode) error {
	backendsDir := filepath.Join(managedConfigDir, "backends")
	codexDir := filepath.Join(backendsDir, "codex")
	if err := os.MkdirAll(codexDir, sharedDirMode); err != nil {
		return fmt.Errorf("prepare live codex dir: %w", err)
	}
	if err := os.Chmod(backendsDir, sharedDirMode); err != nil {
		return fmt.Errorf("chmod managed backends dir: %w", err)
	}
	if err := os.Chmod(codexDir, sharedDirMode); err != nil {
		return fmt.Errorf("chmod managed codex dir: %w", err)
	}
	if os.Geteuid() == 0 {
		_ = os.Chown(backendsDir, 0, UnprivilegedStudioGID)
		_ = os.Chown(codexDir, 0, UnprivilegedStudioGID)
	}
	liveCfg := filepath.Join(codexDir, ".live-config.toml")
	srcCfg := filepath.Join(codexDir, "config.toml")
	body, rErr := os.ReadFile(srcCfg)
	if rErr != nil {
		body = []byte("# Generated by agent-studio-daemon\n")
	}
	tmp, err := os.CreateTemp(codexDir, ".live-config.toml.tmp-*")
	if err != nil {
		return fmt.Errorf("create temp live codex config: %w", err)
	}
	tmpPath := tmp.Name()
	defer func() { _ = os.Remove(tmpPath) }()
	if _, err := tmp.Write(body); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp live codex config: %w", err)
	}
	if err := tmp.Chmod(0o640); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod temp live codex config: %w", err)
	}
	if os.Geteuid() == 0 {
		_ = tmp.Chown(0, UnprivilegedStudioGID)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp live codex config: %w", err)
	}
	// Publish atomically via hard-link so readers never observe a 0-byte file and existing inodes are never clobbered.
	if linkErr := os.Link(tmpPath, liveCfg); linkErr != nil && !errors.Is(linkErr, os.ErrExist) {
		return fmt.Errorf("publish live codex config: %w", linkErr)
	}
	_ = os.Remove(tmpPath)
	fi, err := os.Lstat(liveCfg)
	if err != nil {
		return fmt.Errorf("stat live codex config: %w", err)
	}
	if !fi.Mode().IsRegular() {
		return fmt.Errorf("unsafe-live-codex-config: %s is not a regular file", liveCfg)
	}
	if err := os.Chmod(liveCfg, 0o640); err != nil {
		return fmt.Errorf("chmod live codex config: %w", err)
	}
	if os.Geteuid() == 0 {
		_ = os.Chown(liveCfg, 0, UnprivilegedStudioGID)
	}
	return nil
}

// EnsureCodexConfig safely migrates or verifies Codex mountpoints for both newly created
// (codex-state + RO config.toml mount) and pre-existing upgraded sandboxes without rebuilding the container.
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
	unlockEnv := m.lockSandboxEnv(cleanID)
	defer unlockEnv()
	_, stateMode, _ := bindIdentity(info.Rootless, os.Geteuid(), os.Getegid())
	envRoot := filepath.Join(m.stateRoot, "sandboxes", cleanID)
	agentStateDir := filepath.Join(envRoot, "agent-state")
	raw, err := os.ReadFile(filepath.Join(envRoot, codexROMountSentinel))
	if err == nil {
		return verifyCodexMountpointWithSentinel(agentStateDir, stateMode, string(raw))
	}
	if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("unsafe-sandbox-codex-config: read mount sentinel: %w", err)
	}
	return ensureCodexConfigNoFollow(agentStateDir, stateMode)
}
