// Package hostfs implements the zero-Node host filesystem, guarded CAS mutations,
// directory browser, streaming uploads, and resource headroom probes for Go Host Daemon.
package hostfs

import (
	"encoding/base64"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const (
	MaxBrowseEntries = 500
	MaxReadBytes     = 10 * 1024 * 1024
	// MaxTextBytes caps single-frame JSON text RPC payloads (including before+after diffs) below the 16 MiB WS frame limit.
	MaxTextBytes = 6 * 1024 * 1024
)

// FSError carries a dsh FS_ERROR_CODES code across RPC.
type FSError struct {
	Code    string
	Message string
}

func (e *FSError) Error() string { return e.Code + ": " + e.Message }

func fsErr(code, msg string) error { return &FSError{Code: code, Message: msg} }

// Target matches dsh targetSchema.
type Target struct {
	TargetKey   string `json:"targetKey"`
	DisplayPath string `json:"displayPath"`
}

// Info matches dsh infoSchema / pathInfoSchema plus mtimeMs for Sidebar CAS edits.
type Info struct {
	Version string  `json:"version"`
	Type    string  `json:"type"`
	Size    *int64  `json:"size,omitempty"`
	MtimeMs float64 `json:"mtimeMs,omitempty"`
}

// DirEntry matches dsh entriesSchema item.
type DirEntry struct {
	Name    string `json:"name"`
	Type    string `json:"type"`
	Target  Target `json:"target"`
	Version string `json:"version,omitempty"`
	Size    *int64 `json:"size,omitempty"`
}

// WriteIntent matches dsh intentSchema.
type WriteIntent struct {
	Kind    string `json:"kind"` // createIfAbsent | replaceIfVersion
	Version string `json:"version,omitempty"`
}

// EditSpec matches dsh editSchema.
type EditSpec struct {
	OldString  string `json:"oldString"`
	NewString  string `json:"newString"`
	ReplaceAll bool   `json:"replaceAll"`
}

// WriteResult matches dsh writeResultSchema.
type WriteResult struct {
	Operation string  `json:"operation"`
	Version   string  `json:"version"`
	Before    *string `json:"before"`
	After     string  `json:"after"`
}

// EditResult matches dsh editResultSchema.
type EditResult struct {
	Version string `json:"version"`
	Before  string `json:"before"`
	After   string `json:"after"`
}

// DeleteResult matches dsh deleteResultSchema.
type DeleteResult struct {
	Before *string `json:"before"`
}

// MoveResult matches dsh moveResultSchema.
type MoveResult struct {
	SourceBefore  *string     `json:"sourceBefore"`
	Destination   WriteResult `json:"destination"`
	SourceDeleted bool        `json:"sourceDeleted"`
}

// Resolve canonicalizes path (relative to cwd) into a stable POSIX Target.
func Resolve(path, cwd string) (Target, error) {
	if strings.ContainsRune(path, 0) {
		return Target{}, fsErr("FS_INVALID_PATH", "path contains NUL")
	}
	base := cwd
	if base == "" {
		base = "/"
	}
	joined := path
	if !filepath.IsAbs(joined) {
		joined = filepath.Join(base, joined)
	}
	cleaned := filepath.Clean(joined)
	real, err := evalExistingPrefix(cleaned)
	if err != nil {
		return Target{}, mapOS(err)
	}
	return Target{TargetKey: real, DisplayPath: cleaned}, nil
}

func evalExistingPrefix(p string) (string, error) {
	if r, err := filepath.EvalSymlinks(p); err == nil {
		return r, nil
	}
	var tail []string
	cur := p
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return p, nil
		}
		tail = append([]string{filepath.Base(cur)}, tail...)
		cur = parent
		if r, err := filepath.EvalSymlinks(cur); err == nil {
			parts := append([]string{r}, tail...)
			return filepath.Join(parts...), nil
		}
	}
}

func Stat(target Target) (*Info, error) {
	fi, err := os.Stat(target.TargetKey)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, mapOS(err)
	}
	return infoOfPath(target.TargetKey, fi, true), nil
}

func Lstat(path, cwd string) (*Info, error) {
	base := cwd
	if base == "" {
		base = "/"
	}
	full := path
	if !filepath.IsAbs(full) {
		full = filepath.Join(base, full)
	}
	clean := filepath.Clean(full)
	fi, err := os.Lstat(clean)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, mapOS(err)
	}
	return infoOfPath(clean, fi, false), nil
}

func ReadText(target Target) (string, error) {
	return readBoundedText(target.TargetKey, MaxTextBytes)
}

func ReadBytes(target Target, maxBytes int64) (string, error) {
	if maxBytes <= 0 || maxBytes > MaxReadBytes {
		maxBytes = MaxReadBytes
	}
	f, err := os.OpenFile(target.TargetKey, os.O_RDONLY|syscall.O_NONBLOCK, 0)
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
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return "", mapOS(err)
	}
	if int64(len(data)) > maxBytes {
		return "", fsErr("FS_TOO_LARGE", "file exceeds maxBytes")
	}
	return base64.StdEncoding.EncodeToString(data), nil
}

func ReadRange(target Target, offset, length int64) (string, error) {
	if offset < 0 || length < 0 || length > MaxReadBytes {
		return "", fsErr("FS_INVALID_ARGUMENT", "invalid byte range")
	}
	f, err := os.OpenFile(target.TargetKey, os.O_RDONLY|syscall.O_NONBLOCK, 0)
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
	buf := make([]byte, length)
	n, err := f.ReadAt(buf, offset)
	if err != nil && !errors.Is(err, io.EOF) {
		return "", mapOS(err)
	}
	return base64.StdEncoding.EncodeToString(buf[:n]), nil
}

func ListDir(target Target) ([]DirEntry, error) {
	entries, err := os.ReadDir(target.TargetKey)
	if err != nil {
		return nil, mapOS(err)
	}
	out := make([]DirEntry, 0, len(entries))
	for _, de := range entries {
		childPath := filepath.Join(target.TargetKey, de.Name())
		t, err := Resolve(childPath, target.TargetKey)
		if err != nil {
			t = Target{TargetKey: childPath, DisplayPath: childPath}
		}
		fi, err := os.Stat(childPath)
		item := DirEntry{Name: de.Name(), Type: "other", Target: t}
		if err == nil {
			item.Type = kindOf(fi, true)
			item.Version = versionOf(fi)
			if item.Type == "file" {
				sz := fi.Size()
				item.Size = &sz
			}
		}
		out = append(out, item)
	}
	return out, nil
}

func WriteText(target Target, content string, expected *WriteIntent) (WriteResult, error) {
	if int64(len(content)) > MaxTextBytes {
		return WriteResult{}, fsErr("FS_TOO_LARGE", "content exceeds text RPC limit")
	}
	createDir := expected == nil || expected.Kind != "replaceIfVersion"
	writePath, unlock, err := lockCanonicalTarget(target.TargetKey, createDir)
	if err != nil {
		return WriteResult{}, err
	}
	defer unlock()
	return writeTextLocked(writePath, content, expected)
}

func writeTextLocked(writePath string, content string, expected *WriteIntent) (WriteResult, error) {
	return writeTextLockedWithMode(writePath, content, expected, nil)
}

func writeTextLockedWithMode(writePath string, content string, expected *WriteIntent, modeOverride *os.FileMode) (WriteResult, error) {
	if int64(len(content)) > MaxTextBytes {
		return WriteResult{}, fsErr("FS_TOO_LARGE", "content exceeds text RPC limit")
	}
	fi, err := os.Stat(writePath)
	existed := err == nil
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return WriteResult{}, mapOS(err)
	}
	var before *string
	var prevMod time.Time
	perm := defaultNewFileMode()
	if existed {
		if fi.IsDir() {
			return WriteResult{}, fsErr("FS_IS_DIRECTORY", "target is a directory")
		}
		perm = fi.Mode().Perm()
		prevMod = fi.ModTime()
		if expected != nil {
			if expected.Kind == "createIfAbsent" {
				return WriteResult{}, fsErr("FS_ALREADY_EXISTS", "file already exists")
			}
			if expected.Kind == "replaceIfVersion" && versionOfPath(writePath, fi) != expected.Version {
				return WriteResult{}, fsErr("FS_CONFLICT", "file changed since last read")
			}
		}
		if fi.Size() <= MaxTextBytes {
			if s, rerr := readBoundedText(writePath, MaxTextBytes); rerr == nil {
				before = &s
			}
		}
	} else {
		if expected != nil && expected.Kind == "replaceIfVersion" {
			return WriteResult{}, fsErr("FS_NOT_FOUND", "file no longer exists")
		}
		if lfi, lerr := os.Lstat(writePath); lerr == nil && lfi.Mode()&os.ModeSymlink != 0 {
			if expected != nil && expected.Kind == "createIfAbsent" {
				return WriteResult{}, fsErr("FS_ALREADY_EXISTS", "file already exists")
			}
			return WriteResult{}, fsErr("FS_PERMISSION_DENIED", "cannot write through dangling symlink")
		} else if lerr != nil && !errors.Is(lerr, os.ErrNotExist) {
			return WriteResult{}, mapOS(lerr)
		}
	}
	if modeOverride != nil {
		perm = modeOverride.Perm()
	}
	noReplace := expected != nil && expected.Kind == "createIfAbsent"
	rawBytes := []byte(content)
	nextFi, err := atomicWriteFile(writePath, rawBytes, perm, prevMod, noReplace)
	if err != nil {
		return WriteResult{}, err
	}
	op := "create"
	if existed {
		op = "update"
	}
	return WriteResult{Operation: op, Version: versionOfBytes(nextFi, rawBytes), Before: before, After: content}, nil
}

// WriteBytesBase64 writes raw bytes atomically under the shared cross-process write lock with full
// version token (expectedVersion) and exact mtimeMs CAS checks — zero 0.5ms slack (#7, Q4=B).
func WriteBytesBase64(target Target, b64 string, overwrite bool, expectedMtimeMs *float64, expectedVersion string) (*Info, error) {
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return nil, fsErr("FS_INVALID_ARGUMENT", "invalid base64 payload")
	}
	hasExpected := expectedVersion != "" || expectedMtimeMs != nil
	writePath, unlock, lockErr := lockCanonicalTarget(target.TargetKey, !hasExpected)
	if lockErr != nil {
		var fe *FSError
		if hasExpected && errors.As(lockErr, &fe) && fe.Code == "FS_NOT_FOUND" {
			return nil, fsErr("FS_CONFLICT", "the file changed on the host since it was opened")
		}
		return nil, lockErr
	}
	defer unlock()
	// #46: When overwrite==false (createFile), check Lstat first so a dangling symlink is never followed.
	if !overwrite {
		if _, lerr := os.Lstat(writePath); lerr == nil {
			return nil, fsErr("FS_ALREADY_EXISTS", "file already exists")
		} else if !errors.Is(lerr, os.ErrNotExist) {
			return nil, mapOS(lerr)
		}
	}
	perm := defaultNewFileMode()
	var prevMod time.Time
	fi, statErr := os.Stat(writePath)
	existed := statErr == nil
	if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
		return nil, mapOS(statErr)
	}
	if existed {
		if fi.IsDir() {
			return nil, fsErr("FS_IS_DIRECTORY", "target is a directory")
		}
		if !overwrite {
			return nil, fsErr("FS_ALREADY_EXISTS", "file already exists")
		}
		perm = fi.Mode().Perm()
		prevMod = fi.ModTime()
	} else {
		if lfi, lerr := os.Lstat(writePath); lerr == nil && lfi.Mode()&os.ModeSymlink != 0 {
			return nil, fsErr("FS_PERMISSION_DENIED", "cannot write through dangling symlink")
		} else if lerr != nil && !errors.Is(lerr, os.ErrNotExist) {
			return nil, mapOS(lerr)
		}
	}
	if expectedVersion != "" {
		if !existed || versionOfPath(writePath, fi) != expectedVersion {
			return nil, fsErr("FS_CONFLICT", "the file changed on the host since it was opened")
		}
	}
	if expectedMtimeMs != nil {
		if !existed || mtimeMsOf(fi) != *expectedMtimeMs {
			return nil, fsErr("FS_CONFLICT", "the file changed on the host since it was opened")
		}
	}
	nextFi, err := atomicWriteFile(writePath, raw, perm, prevMod, !overwrite)
	if err != nil {
		return nil, err
	}
	return infoOfWithVersion(nextFi, true, versionOfBytes(nextFi, raw)), nil
}

func EditText(target Target, edit EditSpec, expectedVersion string) (EditResult, error) {
	writePath, unlock, err := lockCanonicalTarget(target.TargetKey, false)
	if err != nil {
		return EditResult{}, err
	}
	defer unlock()
	fi, err := os.Stat(writePath)
	if err != nil {
		return EditResult{}, mapOS(err)
	}
	if expectedVersion != "" && versionOfPath(writePath, fi) != expectedVersion {
		return EditResult{}, fsErr("FS_CONFLICT", "file changed since last read")
	}
	before, err := readBoundedText(writePath, MaxTextBytes)
	if err != nil {
		return EditResult{}, err
	}
	if edit.OldString == "" || !strings.Contains(before, edit.OldString) {
		return EditResult{}, fsErr("FS_CONFLICT", "oldString not found")
	}
	if !edit.ReplaceAll && strings.Count(before, edit.OldString) > 1 {
		return EditResult{}, fsErr("FS_CONFLICT", "oldString appears multiple times")
	}
	var after string
	if edit.ReplaceAll {
		after = strings.ReplaceAll(before, edit.OldString, edit.NewString)
	} else {
		after = strings.Replace(before, edit.OldString, edit.NewString, 1)
	}
	if int64(len(after)) > MaxTextBytes {
		return EditResult{}, fsErr("FS_TOO_LARGE", "edited file exceeds text RPC limit")
	}
	afterBytes := []byte(after)
	nextFi, err := atomicWriteFile(writePath, afterBytes, fi.Mode().Perm(), fi.ModTime(), false)
	if err != nil {
		return EditResult{}, err
	}
	return EditResult{Version: versionOfBytes(nextFi, afterBytes), Before: before, After: after}, nil
}

func DeleteFile(target Target, expectedVersion string) (DeleteResult, error) {
	unlock, err := lockPath(target.TargetKey)
	if err != nil {
		return DeleteResult{}, err
	}
	defer unlock()
	fi, err := os.Stat(target.TargetKey)
	if err != nil {
		return DeleteResult{}, mapOS(err)
	}
	if expectedVersion != "" && versionOfPath(target.TargetKey, fi) != expectedVersion {
		return DeleteResult{}, fsErr("FS_CONFLICT", "file changed since last read")
	}
	var before *string
	if fi.Mode().IsRegular() && fi.Size() <= MaxTextBytes {
		if s, rerr := readBoundedText(target.TargetKey, MaxTextBytes); rerr == nil {
			before = &s
		}
	}
	if err := os.Remove(target.TargetKey); err != nil {
		return DeleteResult{}, mapOS(err)
	}
	return DeleteResult{Before: before}, nil
}

func MoveFile(src, dst Target, expectedSrcVersion string, expectedDst *WriteIntent) (MoveResult, error) {
	dstCanon := canonicalLockKey(dst.TargetKey)
	if _, err := os.Stat(filepath.Dir(dstCanon)); errors.Is(err, os.ErrNotExist) {
		return moveFileCreateDstDir(src, dst, dstCanon, expectedSrcVersion, expectedDst)
	}
	return moveFileLockedTwo(src, dst, expectedSrcVersion, expectedDst)
}
