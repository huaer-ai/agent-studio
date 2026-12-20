package hostfs

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const maxVersionHashBytes = 16 * 1024 * 1024

func versionOf(fi os.FileInfo) string {
	var dev, ino uint64
	if st, ok := fi.Sys().(*syscall.Stat_t); ok && st != nil {
		dev = uint64(st.Dev)
		ino = uint64(st.Ino)
	}
	return fmt.Sprintf("%d:%d:%d:%d", dev, ino, fi.ModTime().UnixNano(), fi.Size())
}

// versionOfBytes appends a 64-bit SHA-256 content fingerprint for regular files <= 16 MiB
// so in-place equal-length external edits with preserved mtime still invalidate CAS (#45).
func versionOfBytes(fi os.FileInfo, data []byte) string {
	base := versionOf(fi)
	if !fi.Mode().IsRegular() || fi.Size() > maxVersionHashBytes {
		return base
	}
	sum := sha256.Sum256(data)
	return base + ":" + hex.EncodeToString(sum[:8])
}

func versionOfOpenFile(f *os.File, fi os.FileInfo) string {
	base := versionOf(fi)
	if !fi.Mode().IsRegular() || fi.Size() > maxVersionHashBytes {
		return base
	}
	h := sha256.New()
	sr := io.NewSectionReader(f, 0, fi.Size())
	if _, err := io.Copy(h, sr); err != nil {
		return base
	}
	return base + ":" + hex.EncodeToString(h.Sum(nil)[:8])
}

func versionOfPath(path string, fi os.FileInfo) string {
	base := versionOf(fi)
	if !fi.Mode().IsRegular() || fi.Size() > maxVersionHashBytes {
		return base
	}
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return base
	}
	defer func() { _ = f.Close() }()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Size() > maxVersionHashBytes {
		return base
	}
	return versionOfOpenFile(f, st)
}

func mtimeMsOf(fi os.FileInfo) float64 {
	t := fi.ModTime()
	return float64(t.Unix())*1e3 + float64(t.Nanosecond())/1e6
}

func kindOf(fi os.FileInfo, follow bool) string {
	m := fi.Mode()
	if !follow && m&os.ModeSymlink != 0 {
		return "symlink"
	}
	if fi.IsDir() {
		return "directory"
	}
	if m.IsRegular() {
		return "file"
	}
	return "other"
}

func infoOf(fi os.FileInfo, follow bool) *Info {
	k := kindOf(fi, follow)
	out := &Info{Version: versionOf(fi), Type: k, MtimeMs: mtimeMsOf(fi)}
	if k == "file" {
		sz := fi.Size()
		out.Size = &sz
	}
	return out
}

func infoOfWithVersion(fi os.FileInfo, follow bool, version string) *Info {
	out := infoOf(fi, follow)
	if version != "" {
		out.Version = version
	}
	return out
}

func infoOfPath(path string, fi os.FileInfo, follow bool) *Info {
	out := infoOf(fi, follow)
	if out.Type == "file" {
		out.Version = versionOfPath(path, fi)
	}
	return out
}

func mapOS(err error) error {
	if err == nil {
		return nil
	}
	var fe *FSError
	if errors.As(err, &fe) {
		return err
	}
	if strings.Contains(err.Error(), "escapes from parent") {
		return fsErr("FS_PERMISSION_DENIED", err.Error())
	}
	if errors.Is(err, os.ErrNotExist) {
		return fsErr("FS_NOT_FOUND", err.Error())
	}
	if errors.Is(err, os.ErrPermission) {
		return fsErr("FS_PERMISSION_DENIED", err.Error())
	}
	if errors.Is(err, os.ErrExist) {
		return fsErr("FS_ALREADY_EXISTS", err.Error())
	}
	return fsErr("FS_IO_ERROR", err.Error())
}

// readBoundedText reads up to maxBytes of a regular file without blocking on FIFOs/devices (#65).
func readBoundedText(path string, maxBytes int64) (string, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return "", mapOS(err)
	}
	defer func() { _ = f.Close() }()
	fi, serr := f.Stat()
	if serr != nil {
		return "", mapOS(serr)
	}
	if fi.IsDir() {
		return "", fsErr("FS_IS_DIRECTORY", "target is a directory")
	}
	if !fi.Mode().IsRegular() {
		return "", fsErr("not-a-file", "expected a regular file")
	}
	if fi.Size() > maxBytes {
		return "", fsErr("FS_TOO_LARGE", fmt.Sprintf("file exceeds %d byte text RPC limit", maxBytes))
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return "", mapOS(err)
	}
	if int64(len(data)) > maxBytes {
		return "", fsErr("FS_TOO_LARGE", fmt.Sprintf("file exceeds %d byte text RPC limit", maxBytes))
	}
	return string(data), nil
}

// atomicWriteFile replaces path via a same-directory temp file, fsync, and atomic rename.
// Callers must hold lockPath(path). When noReplace is true, atomic RENAME_NOREPLACE maps EEXIST
// to FS_ALREADY_EXISTS; mtime and FileInfo are captured on the temp FD prior to rename (#7, #216).
func atomicWriteFile(path string, data []byte, perm os.FileMode, prevModTime time.Time, noReplace bool) (os.FileInfo, error) {
	clean := filepath.Clean(path)
	dir := filepath.Dir(clean)
	base := filepath.Base(clean)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, mapOS(err)
	}
	parentFD, err := os.OpenFile(dir, os.O_RDONLY|syscall.O_DIRECTORY, 0)
	if err != nil {
		return nil, mapOS(err)
	}
	defer func() { _ = parentFD.Close() }()

	tmpBase := ".as-write-" + randHex(8)
	tmp, err := openatNewFile(int(parentFD.Fd()), tmpBase, perm)
	if err != nil {
		return nil, mapOS(err)
	}
	cleaned := false
	cleanupTmp := func() {
		if !cleaned {
			cleaned = true
			_ = unlinkatFile(int(parentFD.Fd()), tmpBase)
		}
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		cleanupTmp()
		return nil, mapOS(err)
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		cleanupTmp()
		return nil, mapOS(err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		cleanupTmp()
		return nil, mapOS(err)
	}
	if !prevModTime.IsZero() {
		if st, serr := tmp.Stat(); serr == nil && st.ModTime().UnixNano() <= prevModTime.UnixNano() {
			_ = setFileMtime(tmp, prevModTime.Add(time.Millisecond))
		}
	}
	fi, err := tmp.Stat()
	if err != nil {
		_ = tmp.Close()
		cleanupTmp()
		return nil, mapOS(err)
	}
	if err := tmp.Close(); err != nil {
		cleanupTmp()
		return nil, mapOS(err)
	}
	if noReplace {
		err = renameatNoReplace(int(parentFD.Fd()), tmpBase, int(parentFD.Fd()), base)
		if errors.Is(err, syscall.EEXIST) {
			cleanupTmp()
			return nil, fsErr("FS_ALREADY_EXISTS", "file already exists")
		}
	} else {
		err = syscall.Renameat(int(parentFD.Fd()), tmpBase, int(parentFD.Fd()), base)
	}
	if err != nil {
		cleanupTmp()
		return nil, mapOS(err)
	}
	cleaned = true
	return fi, nil
}

// afterMoveCreateDirHook is nil in production and used only by package tests to deterministically
// exercise concurrent path-reuse after MoveFile creates a missing destination directory (#21).
var afterMoveCreateDirHook func()

// moveFileCreateDstDir handles MoveFile when the destination parent directory does not yet exist:
//  1. Acquires the source lock and validates source existence, expectedSrcVersion, readability,
//     and expectedDst != replaceIfVersion BEFORE creating any destination directory (#20).
//  2. Creates the missing destination parent directory while still holding the source lock.
//  3. Acquires the destination lock without releasing the source lock (ordered lock when srcKey < dstKey,
//     or non-blocking TryLock otherwise, falling back to canonical two-path locking on contention).
//  4. Never performs path-based directory rollback (os.Remove/Rmdir), eliminating Lstat->Rmdir TOCTOU
//     so no file, symlink, or later-created empty directory at a reused path can ever be deleted (#21).
func moveFileCreateDstDir(src, dst Target, dstCanon, expectedSrcVersion string, expectedDst *WriteIntent) (MoveResult, error) {
	srcKey, err := targetLockKey(canonicalLockKey(src.TargetKey))
	if err != nil {
		return MoveResult{}, err
	}
	unlockSrc, err := acquirePathKey(srcKey)
	if err != nil {
		return MoveResult{}, err
	}
	sfi, err := os.Stat(src.TargetKey)
	if err != nil {
		unlockSrc()
		return MoveResult{}, mapOS(err)
	}
	if expectedSrcVersion != "" && versionOfPath(src.TargetKey, sfi) != expectedSrcVersion {
		unlockSrc()
		return MoveResult{}, fsErr("FS_CONFLICT", "source changed since last read")
	}
	if expectedDst != nil && expectedDst.Kind == "replaceIfVersion" {
		unlockSrc()
		return MoveResult{}, fsErr("FS_NOT_FOUND", "file no longer exists")
	}
	s, err := readBoundedText(src.TargetKey, MaxTextBytes)
	if err != nil {
		unlockSrc()
		return MoveResult{}, err
	}
	if mkErr := os.MkdirAll(filepath.Dir(dstCanon), 0o755); mkErr != nil {
		unlockSrc()
		return MoveResult{}, mapOS(mkErr)
	}
	if hook := afterMoveCreateDirHook; hook != nil {
		hook()
	}
	dstCanon = canonicalLockKey(dst.TargetKey)
	dstKey, err := targetLockKey(dstCanon)
	if err != nil {
		unlockSrc()
		return MoveResult{}, err
	}
	var unlockDst func()
	needRelock := false
	switch {
	case dstKey == srcKey:
		unlockDst = func() {}
	case srcKey < dstKey:
		unlockDst, err = acquirePathKey(dstKey)
		if err != nil {
			unlockSrc()
			return MoveResult{}, err
		}
	default:
		var ok bool
		unlockDst, ok, err = tryAcquirePathKey(dstKey)
		if err != nil {
			unlockSrc()
			return MoveResult{}, err
		}
		if !ok {
			needRelock = true
		}
	}
	if needRelock {
		unlockSrc()
		return moveFileLockedTwo(src, dst, expectedSrcVersion, expectedDst)
	}
	defer unlockSrc()
	defer unlockDst()
	return finishBareMove(src.TargetKey, dst.TargetKey, dstCanon, s, sfi, expectedDst)
}

func moveFileLockedTwo(src, dst Target, expectedSrcVersion string, expectedDst *WriteIntent) (MoveResult, error) {
	dstCanon := canonicalLockKey(dst.TargetKey)
	unlock, err := lockTwoPaths(src.TargetKey, dstCanon)
	if err != nil {
		return MoveResult{}, err
	}
	defer unlock()
	sfi, err := os.Stat(src.TargetKey)
	if err != nil {
		return MoveResult{}, mapOS(err)
	}
	if expectedSrcVersion != "" && versionOfPath(src.TargetKey, sfi) != expectedSrcVersion {
		return MoveResult{}, fsErr("FS_CONFLICT", "source changed since last read")
	}
	s, err := readBoundedText(src.TargetKey, MaxTextBytes)
	if err != nil {
		return MoveResult{}, err
	}
	return finishBareMove(src.TargetKey, dst.TargetKey, dstCanon, s, sfi, expectedDst)
}

func sameParentDirEntryBare(srcPath, dstPath string) bool {
	if filepath.Base(srcPath) != filepath.Base(dstPath) {
		return false
	}
	spfi, serr := os.Stat(filepath.Dir(srcPath))
	dpfi, derr := os.Stat(filepath.Dir(dstPath))
	return serr == nil && derr == nil && os.SameFile(spfi, dpfi)
}

// finishBareMove writes dst while preserving src mode and guards against self-move
// or symlink-to-src alias deletion (#177, #187).
func finishBareMove(srcPath, dstPath, dstCanon, s string, sfi os.FileInfo, expectedDst *WriteIntent) (MoveResult, error) {
	srcVer := versionOfPath(srcPath, sfi)
	if sameParentDirEntryBare(srcPath, dstPath) {
		if expectedDst != nil && expectedDst.Kind == "createIfAbsent" {
			return MoveResult{}, fsErr("FS_ALREADY_EXISTS", "file already exists")
		}
		if expectedDst != nil && expectedDst.Kind == "replaceIfVersion" && srcVer != expectedDst.Version {
			return MoveResult{}, fsErr("FS_CONFLICT", "destination changed since last read")
		}
		return MoveResult{
			SourceBefore:  &s,
			Destination:   WriteResult{Operation: "update", Version: srcVer, Before: &s, After: s},
			SourceDeleted: false,
		}, nil
	}
	srcLfi, _ := os.Lstat(srcPath)
	dstLfi, dstLstatErr := os.Lstat(dstPath)
	dfi, dstStatErr := os.Stat(dstCanon)
	dstSymlinkToSrc := dstLstatErr == nil && dstLfi.Mode()&os.ModeSymlink != 0 &&
		dstStatErr == nil && os.SameFile(sfi, dfi) && (srcLfi == nil || srcLfi.Mode()&os.ModeSymlink == 0)
	srcPerm := sfi.Mode().Perm()
	wr, err := writeTextLockedWithMode(dstCanon, s, expectedDst, &srcPerm)
	if err != nil {
		return MoveResult{}, err
	}
	if dstSymlinkToSrc {
		return MoveResult{SourceBefore: &s, Destination: wr, SourceDeleted: false}, nil
	}
	if err := os.Remove(srcPath); err != nil {
		return MoveResult{SourceBefore: &s, Destination: wr, SourceDeleted: false}, nil
	}
	return MoveResult{SourceBefore: &s, Destination: wr, SourceDeleted: true}, nil
}

// MachineIdentity computes the stable host SHA-256 identity (machine-id + short hostname),
// matching bootstrap.sh and ssh-host.mjs so Reverse-WS reconnects enforce I4 / F2.
func MachineIdentity() (identity string, shortHost string) {
	host, _ := os.Hostname()
	shortHost = host
	if idx := strings.IndexByte(host, '.'); idx > 0 {
		shortHost = host[:idx]
	}
	mid := ""
	for _, p := range []string{"/etc/machine-id", "/var/lib/dbus/machine-id"} {
		if raw, err := os.ReadFile(p); err == nil {
			if s := strings.TrimSpace(string(raw)); s != "" {
				mid = s
				break
			}
		}
	}
	if mid == "" {
		mid = shortHost
	}
	sum := sha256.Sum256([]byte(mid + "\n" + shortHost + "\n"))
	return hex.EncodeToString(sum[:]), shortHost
}

// ProbeTools locates standard CLI executables on PATH so host.refresh & Reverse-WS init stay up to date.
func ProbeTools() map[string]string {
	out := make(map[string]string)
	for _, name := range []string{"rg", "git", "claude", "codex", "agy", "opencode", "grok", "muse", "muse-acp", "cursor-agent", "kimi", "pi"} {
		if p, err := exec.LookPath(name); err == nil && p != "" {
			out[name] = p
		}
	}
	return out
}
