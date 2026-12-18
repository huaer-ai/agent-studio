package hostfs

import (
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

func WriteTextConfined(root string, target Target, content string, expected *WriteIntent) (WriteResult, error) {
	if int64(len(content)) > MaxTextBytes {
		return WriteResult{}, fsErr("FS_TOO_LARGE", "content exceeds text RPC limit")
	}
	w, rel, err := openConfined(root, target.TargetKey, root)
	if err != nil {
		return WriteResult{}, err
	}
	defer func() { _ = w.Close() }()
	createParents := expected == nil || expected.Kind != "replaceIfVersion"
	if err := ensureConfinedParentForWrite(w, rel, createParents, fsErr("FS_NOT_FOUND", "file no longer exists")); err != nil {
		return WriteResult{}, err
	}
	unlock, err := lockConfinedTarget(w, rel)
	if err != nil {
		return WriteResult{}, err
	}
	defer unlock()
	return writeTextInRootLocked(w, rel, content, expected)
}

func writeTextInRootLocked(w *workspaceDir, rel, content string, expected *WriteIntent) (WriteResult, error) {
	return writeTextInRootLockedWithMode(w, rel, content, expected, nil)
}

func writeTextInRootLockedWithMode(w *workspaceDir, rel, content string, expected *WriteIntent, modeOverride *os.FileMode) (WriteResult, error) {
	resolvedRel, fi, statErr := w.stat(rel)
	existed := statErr == nil
	if statErr != nil {
		var fe *FSError
		if !errors.Is(statErr, os.ErrNotExist) && !(errors.As(statErr, &fe) && fe.Code == "FS_NOT_FOUND") {
			return WriteResult{}, mapConfinedErr(statErr)
		}
		resolvedRel = rel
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
			if expected.Kind == "replaceIfVersion" && versionInRoot(w, resolvedRel, fi) != expected.Version {
				return WriteResult{}, fsErr("FS_CONFLICT", "file changed since last read")
			}
		}
		if fi.Size() <= MaxTextBytes {
			if s, rerr := readBoundedInRoot(w, resolvedRel, MaxTextBytes); rerr == nil {
				before = &s
			}
		}
	} else if expected != nil && expected.Kind == "replaceIfVersion" {
		return WriteResult{}, fsErr("FS_NOT_FOUND", "file no longer exists")
	}
	// If rel is a dangling symlink (including under an internal absolute dir symlink), fail closed.
	if !existed {
		if lfi, _, lerr := lstatInRoot(w, rel); lerr == nil && lfi.Mode()&os.ModeSymlink != 0 {
			return WriteResult{}, fsErr("FS_PERMISSION_DENIED", "cannot write through dangling symlink")
		} else if lerr != nil && !isConfinedNotExist(lerr) {
			return WriteResult{}, mapConfinedErr(lerr)
		}
	}
	if modeOverride != nil {
		perm = modeOverride.Perm()
	}
	createParents := expected == nil || expected.Kind != "replaceIfVersion"
	noReplace := expected != nil && expected.Kind == "createIfAbsent"
	rawBytes := []byte(content)
	nextFi, err := atomicWriteInRoot(w, resolvedRel, rawBytes, perm, prevMod, createParents, noReplace)
	if err != nil {
		return WriteResult{}, err
	}
	op := "create"
	if existed {
		op = "update"
	}
	return WriteResult{Operation: op, Version: versionOfBytes(nextFi, rawBytes), Before: before, After: content}, nil
}

func WriteBytesConfined(root string, target Target, b64 string, overwrite bool, expectedMtimeMs *float64, expectedVersion string) (*Info, error) {
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return nil, fsErr("FS_INVALID_ARGUMENT", "invalid base64 payload")
	}
	w, rel, err := openConfined(root, target.TargetKey, root)
	if err != nil {
		return nil, err
	}
	defer func() { _ = w.Close() }()
	hasExpected := expectedVersion != "" || expectedMtimeMs != nil
	if err := ensureConfinedParentForWrite(w, rel, !hasExpected, fsErr("FS_CONFLICT", "the file changed on the host since it was opened")); err != nil {
		return nil, err
	}
	unlock, err := lockConfinedTarget(w, rel)
	if err != nil {
		if hasExpected && isConfinedNotExist(err) {
			return nil, fsErr("FS_CONFLICT", "the file changed on the host since it was opened")
		}
		return nil, err
	}
	defer unlock()

	// #46: createFile (overwrite=false) checks Lstat first so dangling symlinks cannot be followed or overwritten.
	if !overwrite {
		if _, _, lerr := lstatInRoot(w, rel); lerr == nil {
			return nil, fsErr("FS_ALREADY_EXISTS", "file already exists")
		} else if !isConfinedNotExist(lerr) {
			return nil, mapConfinedErr(lerr)
		}
	}
	resolvedRel, fi, statErr := w.stat(rel)
	existed := statErr == nil
	if statErr != nil {
		var fe *FSError
		if !errors.Is(statErr, os.ErrNotExist) && !(errors.As(statErr, &fe) && fe.Code == "FS_NOT_FOUND") {
			return nil, mapConfinedErr(statErr)
		}
		resolvedRel = rel
	}
	perm := defaultNewFileMode()
	var prevMod time.Time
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
		if lfi, _, lerr := lstatInRoot(w, rel); lerr == nil && lfi.Mode()&os.ModeSymlink != 0 {
			return nil, fsErr("FS_PERMISSION_DENIED", "cannot write through dangling symlink")
		} else if lerr != nil && !isConfinedNotExist(lerr) {
			return nil, mapConfinedErr(lerr)
		}
	}
	if expectedVersion != "" {
		if !existed || versionInRoot(w, resolvedRel, fi) != expectedVersion {
			return nil, fsErr("FS_CONFLICT", "the file changed on the host since it was opened")
		}
	}
	if expectedMtimeMs != nil {
		if !existed || mtimeMsOf(fi) != *expectedMtimeMs {
			return nil, fsErr("FS_CONFLICT", "the file changed on the host since it was opened")
		}
	}
	nextFi, err := atomicWriteInRoot(w, resolvedRel, raw, perm, prevMod, !hasExpected, !overwrite)
	if err != nil {
		return nil, err
	}
	return infoOfWithVersion(nextFi, true, versionOfBytes(nextFi, raw)), nil
}

func EditTextConfined(root string, target Target, edit EditSpec, expectedVersion string) (EditResult, error) {
	w, rel, err := openConfined(root, target.TargetKey, root)
	if err != nil {
		return EditResult{}, err
	}
	defer func() { _ = w.Close() }()
	unlock, err := lockConfinedTarget(w, rel)
	if err != nil {
		return EditResult{}, err
	}
	defer unlock()
	resolvedRel, fi, err := w.stat(rel)
	if err != nil {
		return EditResult{}, mapConfinedErr(err)
	}
	if expectedVersion != "" && versionInRoot(w, resolvedRel, fi) != expectedVersion {
		return EditResult{}, fsErr("FS_CONFLICT", "file changed since last read")
	}
	before, err := readBoundedInRoot(w, resolvedRel, MaxTextBytes)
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
	nextFi, err := atomicWriteInRoot(w, resolvedRel, afterBytes, fi.Mode().Perm(), fi.ModTime(), false, false)
	if err != nil {
		return EditResult{}, err
	}
	return EditResult{Version: versionOfBytes(nextFi, afterBytes), Before: before, After: after}, nil
}

func DeleteFileConfined(root string, target Target, expectedVersion string) (DeleteResult, error) {
	w, rel, err := openConfined(root, target.TargetKey, root)
	if err != nil {
		return DeleteResult{}, err
	}
	defer func() { _ = w.Close() }()
	unlock, err := lockConfinedTarget(w, rel)
	if err != nil {
		return DeleteResult{}, err
	}
	defer unlock()
	resolvedRel, fi, err := w.stat(rel)
	if err != nil {
		return DeleteResult{}, mapConfinedErr(err)
	}
	if expectedVersion != "" && versionInRoot(w, resolvedRel, fi) != expectedVersion {
		return DeleteResult{}, fsErr("FS_CONFLICT", "file changed since last read")
	}
	var before *string
	if fi.Mode().IsRegular() && fi.Size() <= MaxTextBytes {
		if s, rerr := readBoundedInRoot(w, resolvedRel, MaxTextBytes); rerr == nil {
			before = &s
		}
	}
	leafRel, lerr := resolveParentInRoot(w, rel)
	if lerr != nil {
		return DeleteResult{}, lerr
	}
	if err := w.Remove(leafRel); err != nil {
		return DeleteResult{}, mapConfinedErr(err)
	}
	return DeleteResult{Before: before}, nil
}

func MoveFileConfined(root string, src, dst Target, expectedSrcVersion string, expectedDst *WriteIntent) (MoveResult, error) {
	w, srcRel, err := openConfined(root, src.TargetKey, root)
	if err != nil {
		return MoveResult{}, err
	}
	defer func() { _ = w.Close() }()
	dstRel, err := confinedRel(w, dst.TargetKey, root)
	if err != nil {
		return MoveResult{}, err
	}
	if dstParent := filepath.Dir(dstRel); dstParent != "." && dstParent != "" {
		if _, fi, pErr := w.stat(dstParent); pErr != nil {
			if isConfinedNotExist(pErr) {
				return moveFileCreateDstDirConfined(w, srcRel, dstRel, expectedSrcVersion, expectedDst)
			}
			return MoveResult{}, mapConfinedErr(pErr)
		} else if !fi.IsDir() {
			return MoveResult{}, fsErr("FS_IO_ERROR", "parent path is not a directory")
		}
	}
	return moveFileLockedTwoConfined(w, srcRel, dstRel, expectedSrcVersion, expectedDst)
}

func MkdirConfined(root, path string, exclusive bool) error {
	w, rel, err := openConfined(root, path, root)
	if err != nil {
		return err
	}
	defer func() { _ = w.Close() }()
	if exclusive {
		leafRel, lerr := resolveParentInRoot(w, rel)
		if lerr != nil {
			return lerr
		}
		return mapConfinedErr(w.Mkdir(leafRel, 0o755))
	}
	return mkdirAllInRoot(w, rel)
}

func RenameConfined(root, from, to string, noClobber bool) error {
	w, fromRel, err := openConfined(root, from, root)
	if err != nil {
		return err
	}
	defer func() { _ = w.Close() }()
	toRel, err := confinedRel(w, to, root)
	if err != nil {
		return err
	}
	if fromRel == "." || toRel == "." {
		return fsErr("FS_PERMISSION_DENIED", "cannot rename workspace root")
	}
	oldParentRel, _, err := w.stat(filepath.Dir(fromRel))
	if err != nil {
		return mapConfinedErr(err)
	}
	newParentRel, _, err := w.stat(filepath.Dir(toRel))
	if err != nil {
		return mapConfinedErr(err)
	}
	oldParentFD, err := w.OpenFile(oldParentRel, os.O_RDONLY|syscall.O_DIRECTORY, 0)
	if err != nil {
		return mapConfinedErr(err)
	}
	defer func() { _ = oldParentFD.Close() }()
	newParentFD, err := w.OpenFile(newParentRel, os.O_RDONLY|syscall.O_DIRECTORY, 0)
	if err != nil {
		return mapConfinedErr(err)
	}
	defer func() { _ = newParentFD.Close() }()
	if noClobber {
		// #197: atomic kernel RENAME_NOREPLACE eliminates Lstat -> Renameat TOCTOU race.
		err := renameatNoReplace(int(oldParentFD.Fd()), filepath.Base(fromRel), int(newParentFD.Fd()), filepath.Base(toRel))
		if errors.Is(err, syscall.EEXIST) {
			return fsErr("FS_ALREADY_EXISTS", "destination already exists")
		}
		return mapConfinedErr(err)
	}
	return mapConfinedErr(syscall.Renameat(int(oldParentFD.Fd()), filepath.Base(fromRel), int(newParentFD.Fd()), filepath.Base(toRel)))
}

func removeAllInRoot(w *workspaceDir, rel string) error {
	fi, err := w.Lstat(rel)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return mapConfinedErr(err)
	}
	if !fi.IsDir() {
		return mapConfinedErr(w.Remove(rel))
	}
	d, err := w.OpenFile(rel, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_DIRECTORY, 0)
	if err != nil {
		return mapConfinedErr(err)
	}
	names, rerr := d.Readdirnames(-1)
	_ = d.Close()
	if rerr != nil {
		return mapConfinedErr(rerr)
	}
	for _, name := range names {
		if err := removeAllInRoot(w, filepath.Join(rel, name)); err != nil {
			return err
		}
	}
	return mapConfinedErr(w.Remove(rel))
}

func RemoveConfined(root, path string, recursive bool) error {
	w, rel, err := openConfined(root, path, root)
	if err != nil {
		return err
	}
	defer func() { _ = w.Close() }()
	if rel == "." || rel == "" {
		return fsErr("FS_PERMISSION_DENIED", "cannot remove workspace root")
	}
	leafRel, lerr := resolveParentInRoot(w, rel)
	if lerr != nil {
		if recursive && isConfinedNotExist(lerr) {
			return nil
		}
		return lerr
	}
	if recursive {
		return removeAllInRoot(w, leafRel)
	}
	return mapConfinedErr(w.Remove(leafRel))
}

func SearchNamesConfined(root, query string, excludeNames, excludePaths []string, maxMatches, maxVisited int) (SearchResult, error) {
	if maxMatches <= 0 || maxMatches > 500 {
		maxMatches = 200
	}
	if maxVisited <= 0 || maxVisited > 200000 {
		maxVisited = 100000
	}
	w, _, err := openWorkspace(root, ".", true)
	if err != nil {
		return SearchResult{}, mapConfinedErr(err)
	}
	defer func() { _ = w.Close() }()
	q := strings.ToLower(query)
	byPath := strings.Contains(q, "/")
	nameRes := compileRegexes(excludeNames)
	pathRes := compileRegexes(excludePaths)
	matches, dirs := make([]string, 0, 32), make([]string, 0, 16)
	visited, skippedDirs := 0, 0
	incomplete := false
	queue := []string{"."}
	for len(queue) > 0 {
		dir := queue[0]
		queue = queue[1:]
		d, rerr := w.OpenFile(dir, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_DIRECTORY, 0)
		if rerr != nil {
			if dir == "." {
				return SearchResult{}, mapConfinedErr(rerr)
			}
			incomplete = true
			skippedDirs++
			continue
		}
		names, nerr := d.Readdirnames(-1)
		_ = d.Close()
		if nerr != nil {
			if dir == "." {
				return SearchResult{}, mapConfinedErr(nerr)
			}
			incomplete = true
			skippedDirs++
			continue
		}
		for _, name := range names {
			visited++
			if visited > maxVisited {
				return SearchResult{Matches: matches, Dirs: dirs, Truncated: true, Incomplete: incomplete, SkippedDirs: skippedDirs}, nil
			}
			rel := name
			if dir != "." {
				rel = dir + "/" + name
			}
			if matchesAny(nameRes, name) || matchesAny(pathRes, rel) {
				continue
			}
			fi, lerr := w.Lstat(rel)
			isDir := lerr == nil && fi.IsDir()
			hay := name
			if byPath {
				hay = rel
			}
			if q == "" || strings.Contains(strings.ToLower(hay), q) {
				matches = append(matches, rel)
				if isDir {
					dirs = append(dirs, rel)
				}
				if len(matches) >= maxMatches {
					return SearchResult{Matches: matches, Dirs: dirs, Truncated: true, Incomplete: incomplete, SkippedDirs: skippedDirs}, nil
				}
			}
			if isDir {
				queue = append(queue, rel)
			}
		}
	}
	return SearchResult{Matches: matches, Dirs: dirs, Truncated: false, Incomplete: incomplete, SkippedDirs: skippedDirs}, nil
}
