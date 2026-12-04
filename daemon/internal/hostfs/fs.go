// Package hostfs implements the zero-Node host filesystem, guarded CAS mutations,
// directory browser, streaming uploads, and resource headroom probes for Go Host Daemon.
package hostfs

import (
	"encoding/base64"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"strings"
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
	return infoOf(fi, true), nil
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
	fi, err := os.Lstat(filepath.Clean(full))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, mapOS(err)
	}
	return infoOf(fi, false), nil
}

func ReadText(target Target) (string, error) {
	return readBoundedText(target.TargetKey, MaxTextBytes)
}

func ReadBytes(target Target, maxBytes int64) (string, error) {
	if maxBytes <= 0 || maxBytes > MaxReadBytes {
		maxBytes = MaxReadBytes
	}
	f, err := os.Open(target.TargetKey)
	if err != nil {
		return "", mapOS(err)
	}
	defer func() { _ = f.Close() }()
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
	f, err := os.Open(target.TargetKey)
	if err != nil {
		return "", mapOS(err)
	}
	defer func() { _ = f.Close() }()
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

func atomicWriteFile(path string, data []byte, perm os.FileMode) (os.FileInfo, error) {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, mapOS(err)
	}
	tmp, err := os.CreateTemp(dir, ".as-write-*")
	if err != nil {
		return nil, mapOS(err)
	}
	tmpName := tmp.Name()
	ok := false
	defer func() {
		if !ok {
			_ = os.Remove(tmpName)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return nil, mapOS(err)
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		return nil, mapOS(err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return nil, mapOS(err)
	}
	if err := tmp.Close(); err != nil {
		return nil, mapOS(err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		return nil, mapOS(err)
	}
	ok = true
	fi, err := os.Stat(path)
	if err != nil {
		return nil, mapOS(err)
	}
	return fi, nil
}

func WriteText(target Target, content string, expected *WriteIntent) (WriteResult, error) {
	if int64(len(content)) > MaxTextBytes {
		return WriteResult{}, fsErr("FS_TOO_LARGE", "content exceeds text RPC limit")
	}
	fi, err := os.Stat(target.TargetKey)
	existed := err == nil
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return WriteResult{}, mapOS(err)
	}
	var before *string
	perm := os.FileMode(0o644)
	if existed {
		if fi.IsDir() {
			return WriteResult{}, fsErr("FS_IS_DIRECTORY", "target is a directory")
		}
		perm = fi.Mode().Perm()
		if expected != nil {
			if expected.Kind == "createIfAbsent" {
				return WriteResult{}, fsErr("FS_ALREADY_EXISTS", "file already exists")
			}
			if expected.Kind == "replaceIfVersion" && versionOf(fi) != expected.Version {
				return WriteResult{}, fsErr("FS_CONFLICT", "file changed since last read")
			}
		}
		if fi.Size() <= MaxTextBytes {
			if s, rerr := readBoundedText(target.TargetKey, MaxTextBytes); rerr == nil {
				before = &s
			}
		}
	} else if expected != nil && expected.Kind == "replaceIfVersion" {
		return WriteResult{}, fsErr("FS_NOT_FOUND", "file no longer exists")
	}
	nextFi, err := atomicWriteFile(target.TargetKey, []byte(content), perm)
	if err != nil {
		return WriteResult{}, err
	}
	op := "create"
	if existed {
		op = "update"
	}
	return WriteResult{Operation: op, Version: versionOf(nextFi), Before: before, After: content}, nil
}

// WriteBytesBase64 writes raw bytes atomically with optional overwrite or strong CAS expectedMtimeMs check (Q4=B).
func WriteBytesBase64(target Target, b64 string, overwrite bool, expectedMtimeMs *float64) (*Info, error) {
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return nil, fsErr("FS_INVALID_ARGUMENT", "invalid base64 payload")
	}
	perm := os.FileMode(0o644)
	fi, statErr := os.Stat(target.TargetKey)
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
	}
	if expectedMtimeMs != nil {
		if !existed || math.Abs(mtimeMsOf(fi)-*expectedMtimeMs) >= 0.5 {
			return nil, fsErr("FS_CONFLICT", "the file changed on the host since it was opened")
		}
	}
	nextFi, err := atomicWriteFile(target.TargetKey, raw, perm)
	if err != nil {
		return nil, err
	}
	return infoOf(nextFi, true), nil
}

func EditText(target Target, edit EditSpec, expectedVersion string) (EditResult, error) {
	fi, err := os.Stat(target.TargetKey)
	if err != nil {
		return EditResult{}, mapOS(err)
	}
	if expectedVersion != "" && versionOf(fi) != expectedVersion {
		return EditResult{}, fsErr("FS_CONFLICT", "file changed since last read")
	}
	before, err := readBoundedText(target.TargetKey, MaxTextBytes)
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
	nextFi, err := atomicWriteFile(target.TargetKey, []byte(after), fi.Mode().Perm())
	if err != nil {
		return EditResult{}, err
	}
	return EditResult{Version: versionOf(nextFi), Before: before, After: after}, nil
}

func DeleteFile(target Target, expectedVersion string) (DeleteResult, error) {
	fi, err := os.Stat(target.TargetKey)
	if err != nil {
		return DeleteResult{}, mapOS(err)
	}
	if expectedVersion != "" && versionOf(fi) != expectedVersion {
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
	sfi, err := os.Stat(src.TargetKey)
	if err != nil {
		return MoveResult{}, mapOS(err)
	}
	if expectedSrcVersion != "" && versionOf(sfi) != expectedSrcVersion {
		return MoveResult{}, fsErr("FS_CONFLICT", "source changed since last read")
	}
	s, err := readBoundedText(src.TargetKey, MaxTextBytes)
	if err != nil {
		return MoveResult{}, err
	}
	wr, err := WriteText(dst, s, expectedDst)
	if err != nil {
		return MoveResult{}, err
	}
	if err := os.Remove(src.TargetKey); err != nil {
		return MoveResult{SourceBefore: &s, Destination: wr, SourceDeleted: false}, nil
	}
	return MoveResult{SourceBefore: &s, Destination: wr, SourceDeleted: true}, nil
}
