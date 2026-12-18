package hostfs

import (
	"errors"
	"os"
	"path/filepath"
)

func isConfinedNotExist(err error) bool {
	if errors.Is(err, os.ErrNotExist) {
		return true
	}
	var fe *FSError
	return errors.As(err, &fe) && fe.Code == "FS_NOT_FOUND"
}

// resolveParentInRoot resolves rel's parent directory via w.stat while leaving the leaf
// unfollowed so os.Root Lstat/Remove/Mkdir succeed across internal absolute dir symlinks.
func resolveParentInRoot(w *workspaceDir, rel string) (string, error) {
	clean := filepath.Clean(rel)
	if clean == "." || clean == "" {
		return ".", nil
	}
	parent := filepath.Dir(clean)
	base := filepath.Base(clean)
	if parent == "." || parent == "" {
		return base, nil
	}
	resolvedParent, pfi, err := w.stat(parent)
	if err != nil {
		return "", mapConfinedErr(err)
	}
	if !pfi.IsDir() {
		return "", fsErr("FS_IO_ERROR", "parent path is not a directory")
	}
	if resolvedParent == "." || resolvedParent == "" {
		return base, nil
	}
	return filepath.Join(resolvedParent, base), nil
}

func lstatInRoot(w *workspaceDir, rel string) (os.FileInfo, string, error) {
	leafRel, err := resolveParentInRoot(w, rel)
	if err != nil {
		return nil, "", err
	}
	fi, lerr := w.Lstat(leafRel)
	return fi, leafRel, lerr
}

// confinedLockKey computes the cross-process lock key strictly inside the pinned os.Root
// without ever calling filepath.EvalSymlinks or os.Stat outside the workspace (#197).
func confinedLockKey(w *workspaceDir, rel string) (string, error) {
	resolvedRel, _, statErr := w.stat(rel)
	if statErr != nil {
		if !isConfinedNotExist(statErr) {
			return "", mapConfinedErr(statErr)
		}
		parentRel := filepath.Dir(rel)
		resolvedParent, parentFI, pErr := w.stat(parentRel)
		if pErr != nil {
			return "", mapConfinedErr(pErr)
		}
		if !parentFI.IsDir() {
			return "", fsErr("FS_IO_ERROR", "parent path is not a directory")
		}
		_ = resolvedParent
		return lockKeyFromParentInfo(parentFI, filepath.Base(rel))
	}
	if resolvedRel == "." || resolvedRel == "" {
		_, rootFI, rErr := w.stat(".")
		if rErr != nil {
			return "", mapConfinedErr(rErr)
		}
		return lockKeyFromParentInfo(rootFI, ".")
	}
	parentRel := filepath.Dir(resolvedRel)
	_, parentFI, pErr := w.stat(parentRel)
	if pErr != nil {
		return "", mapConfinedErr(pErr)
	}
	if !parentFI.IsDir() {
		return "", fsErr("FS_IO_ERROR", "parent path is not a directory")
	}
	return lockKeyFromParentInfo(parentFI, filepath.Base(resolvedRel))
}

func lockConfinedTarget(w *workspaceDir, rel string) (func(), error) {
	for attempt := 0; attempt < 3; attempt++ {
		key, err := confinedLockKey(w, rel)
		if err != nil {
			return nil, err
		}
		unlock, err := acquirePathKey(key)
		if err != nil {
			return nil, err
		}
		curKey, curErr := confinedLockKey(w, rel)
		if curErr == nil && curKey == key {
			return unlock, nil
		}
		unlock()
		if curErr != nil {
			return nil, curErr
		}
	}
	return nil, fsErr("FS_CONFLICT", "the target path changed while waiting to write")
}

func lockTwoConfinedTargets(w *workspaceDir, aRel, bRel string) (func(), error) {
	for attempt := 0; attempt < 3; attempt++ {
		ka, err := confinedLockKey(w, aRel)
		if err != nil {
			return nil, err
		}
		kb, err := confinedLockKey(w, bRel)
		if err != nil {
			return nil, err
		}
		var unlock func()
		if ka == kb {
			unlock, err = acquirePathKey(ka)
			if err != nil {
				return nil, err
			}
		} else {
			first, second := ka, kb
			if kb < ka {
				first, second = kb, ka
			}
			u1, err := acquirePathKey(first)
			if err != nil {
				return nil, err
			}
			u2, err := acquirePathKey(second)
			if err != nil {
				u1()
				return nil, err
			}
			unlock = func() { u2(); u1() }
		}
		ka2, errA := confinedLockKey(w, aRel)
		kb2, errB := confinedLockKey(w, bRel)
		if errA == nil && errB == nil && ka2 == ka && kb2 == kb {
			return unlock, nil
		}
		unlock()
		if errA != nil {
			return nil, errA
		}
		if errB != nil {
			return nil, errB
		}
	}
	return nil, fsErr("FS_CONFLICT", "the target path changed while waiting to move")
}

// ensureConfinedParentForWrite creates missing parent directories inside the confined os.Root
// BEFORE locking (#176, #197), using w.stat so valid internal absolute directory symlinks work.
func ensureConfinedParentForWrite(w *workspaceDir, rel string, createParents bool, missingErr error) error {
	if rel == "." || rel == "" {
		return nil
	}
	parent := filepath.Dir(rel)
	if parent == "." || parent == "" {
		return nil
	}
	_, fi, err := w.stat(parent)
	if err == nil {
		if !fi.IsDir() {
			return fsErr("FS_IO_ERROR", "parent path is not a directory")
		}
		return nil
	}
	if isConfinedNotExist(err) {
		if !createParents {
			return missingErr
		}
		return mkdirAllInRoot(w, parent)
	}
	return mapConfinedErr(err)
}

// moveFileCreateDstDirConfined handles MoveFileConfined when the destination parent directory
// does not yet exist (#176, #197), using confined os.Root lock keys with post-lock re-verification.
func moveFileCreateDstDirConfined(w *workspaceDir, srcRel, dstRel, expectedSrcVersion string, expectedDst *WriteIntent) (MoveResult, error) {
	srcKey, err := confinedLockKey(w, srcRel)
	if err != nil {
		return MoveResult{}, err
	}
	unlockSrc, err := acquirePathKey(srcKey)
	if err != nil {
		return MoveResult{}, err
	}
	if curSrcKey, kErr := confinedLockKey(w, srcRel); kErr != nil || curSrcKey != srcKey {
		unlockSrc()
		if kErr != nil {
			return MoveResult{}, kErr
		}
		return MoveResult{}, fsErr("FS_CONFLICT", "the source path changed while waiting to move")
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
	dstKey, err := confinedLockKey(w, dstRel)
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
	if curDstKey, kErr := confinedLockKey(w, dstRel); kErr != nil || curDstKey != dstKey {
		unlockDst()
		unlockSrc()
		if kErr != nil {
			return MoveResult{}, kErr
		}
		return moveFileLockedTwoConfined(w, srcRel, dstRel, expectedSrcVersion, expectedDst)
	}
	defer unlockSrc()
	defer unlockDst()
	return finishConfinedMove(w, srcRel, dstRel, s, sResRel, sfi, expectedDst)
}

func moveFileLockedTwoConfined(w *workspaceDir, srcRel, dstRel, expectedSrcVersion string, expectedDst *WriteIntent) (MoveResult, error) {
	unlock, err := lockTwoConfinedTargets(w, srcRel, dstRel)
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
	srcLfi, srcLeafRel, srcLerr := lstatInRoot(w, srcRel)
	if srcLerr != nil {
		return MoveResult{}, mapConfinedErr(srcLerr)
	}
	dstLfi, _, dstLstatErr := lstatInRoot(w, dstRel)
	_, dfi, dstStatErr := w.stat(dstRel)
	dstSymlinkToSrc := dstLstatErr == nil && dstLfi.Mode()&os.ModeSymlink != 0 &&
		dstStatErr == nil && os.SameFile(sfi, dfi) && srcLfi.Mode()&os.ModeSymlink == 0
	srcPerm := sfi.Mode().Perm()
	wr, err := writeTextInRootLockedWithMode(w, dstRel, s, expectedDst, &srcPerm)
	if err != nil {
		return MoveResult{}, err
	}
	if dstSymlinkToSrc {
		return MoveResult{SourceBefore: &s, Destination: wr, SourceDeleted: false}, nil
	}
	if err := w.Remove(srcLeafRel); err != nil {
		return MoveResult{SourceBefore: &s, Destination: wr, SourceDeleted: false}, nil
	}
	return MoveResult{SourceBefore: &s, Destination: wr, SourceDeleted: true}, nil
}
