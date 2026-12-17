package hostfs

import (
	"errors"
	"os"
	"path/filepath"
)

// ensureConfinedParentForWrite creates missing parent directories inside the confined os.Root
// BEFORE targetLockKey stats the parent directory (#176), matching bare-host and WorkspaceWrite
// semantics without ever creating directories when CAS preconditions require an existing file.
func ensureConfinedParentForWrite(w *workspaceDir, rel string, createParents bool, missingErr error) error {
	if rel == "." || rel == "" {
		return nil
	}
	parent := filepath.Dir(rel)
	if parent == "." || parent == "" {
		return nil
	}
	fi, err := w.Stat(parent)
	if err == nil {
		if !fi.IsDir() {
			return fsErr("FS_IO_ERROR", "parent path is not a directory")
		}
		return nil
	}
	if errors.Is(err, os.ErrNotExist) {
		if !createParents {
			return missingErr
		}
		return mkdirAllInRoot(w, parent)
	}
	return mapConfinedErr(err)
}

// moveFileCreateDstDirConfined handles MoveFileConfined when the destination parent directory
// does not yet exist (#176), mirroring bare-host moveFileCreateDstDir (#20, #21):
//  1. Locks source and validates source existence, expectedSrcVersion, readability, and
//     expectedDst != replaceIfVersion BEFORE creating any destination directory.
//  2. Creates missing destination parent directories safely inside os.Root while holding the source lock.
//  3. Acquires the destination lock without deadlock (ordered or non-blocking TryLock, falling back
//     to canonical two-path locking on contention).
func moveFileCreateDstDirConfined(w *workspaceDir, srcRel, dstRel, expectedSrcVersion string, expectedDst *WriteIntent) (MoveResult, error) {
	srcPath := filepath.Join(w.canonical, srcRel)
	srcKey, err := targetLockKey(canonicalLockKey(srcPath))
	if err != nil {
		return MoveResult{}, err
	}
	unlockSrc, err := acquirePathKey(srcKey)
	if err != nil {
		return MoveResult{}, err
	}
	sResRel, sfi, err := w.stat(srcRel)
	if err != nil {
		unlockSrc()
		return MoveResult{}, mapConfinedErr(err)
	}
	if expectedSrcVersion != "" && versionInRoot(w, sResRel, sfi) != expectedSrcVersion {
		unlockSrc()
		return MoveResult{}, fsErr("FS_CONFLICT", "source changed since last read")
	}
	if expectedDst != nil && expectedDst.Kind == "replaceIfVersion" {
		unlockSrc()
		return MoveResult{}, fsErr("FS_NOT_FOUND", "file no longer exists")
	}
	s, err := readBoundedInRoot(w, sResRel, MaxTextBytes)
	if err != nil {
		unlockSrc()
		return MoveResult{}, err
	}
	if mkErr := mkdirAllInRoot(w, filepath.Dir(dstRel)); mkErr != nil {
		unlockSrc()
		return MoveResult{}, mkErr
	}
	dstPath := filepath.Join(w.canonical, dstRel)
	dstKey, err := targetLockKey(canonicalLockKey(dstPath))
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
		return moveFileLockedTwoConfined(w, srcRel, dstRel, expectedSrcVersion, expectedDst)
	}
	defer unlockSrc()
	defer unlockDst()
	return finishConfinedMove(w, srcRel, dstRel, s, sResRel, sfi, expectedDst)
}

func moveFileLockedTwoConfined(w *workspaceDir, srcRel, dstRel, expectedSrcVersion string, expectedDst *WriteIntent) (MoveResult, error) {
	unlock, err := lockTwoPaths(filepath.Join(w.canonical, srcRel), filepath.Join(w.canonical, dstRel))
	if err != nil {
		return MoveResult{}, err
	}
	defer unlock()
	sResRel, sfi, err := w.stat(srcRel)
	if err != nil {
		return MoveResult{}, mapConfinedErr(err)
	}
	if expectedSrcVersion != "" && versionInRoot(w, sResRel, sfi) != expectedSrcVersion {
		return MoveResult{}, fsErr("FS_CONFLICT", "source changed since last read")
	}
	s, err := readBoundedInRoot(w, sResRel, MaxTextBytes)
	if err != nil {
		return MoveResult{}, err
	}
	return finishConfinedMove(w, srcRel, dstRel, s, sResRel, sfi, expectedDst)
}

func sameParentDirEntryInRoot(w *workspaceDir, srcRel, dstRel string) bool {
	if filepath.Base(srcRel) != filepath.Base(dstRel) {
		return false
	}
	_, spfi, serr := w.stat(filepath.Dir(srcRel))
	_, dpfi, derr := w.stat(filepath.Dir(dstRel))
	return serr == nil && derr == nil && os.SameFile(spfi, dpfi)
}

// finishConfinedMove writes dst while preserving src mode and guards against self-move
// or symlink-to-src alias deletion (#177, #187).
func finishConfinedMove(w *workspaceDir, srcRel, dstRel, s, sResRel string, sfi os.FileInfo, expectedDst *WriteIntent) (MoveResult, error) {
	srcVer := versionInRoot(w, sResRel, sfi)
	if sameParentDirEntryInRoot(w, srcRel, dstRel) {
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
	srcLfi, _ := w.Lstat(srcRel)
	dstLfi, dstLstatErr := w.Lstat(dstRel)
	_, dfi, dstStatErr := w.stat(dstRel)
	dstSymlinkToSrc := dstLstatErr == nil && dstLfi.Mode()&os.ModeSymlink != 0 &&
		dstStatErr == nil && os.SameFile(sfi, dfi) && (srcLfi == nil || srcLfi.Mode()&os.ModeSymlink == 0)
	srcPerm := sfi.Mode().Perm()
	wr, err := writeTextInRootLockedWithMode(w, dstRel, s, expectedDst, &srcPerm)
	if err != nil {
		return MoveResult{}, err
	}
	if dstSymlinkToSrc {
		return MoveResult{SourceBefore: &s, Destination: wr, SourceDeleted: false}, nil
	}
	if err := w.Remove(srcRel); err != nil {
		return MoveResult{SourceBefore: &s, Destination: wr, SourceDeleted: false}, nil
	}
	return MoveResult{SourceBefore: &s, Destination: wr, SourceDeleted: true}, nil
}
