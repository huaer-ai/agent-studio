package syncer

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
)

type stagedFile struct {
	tmpPath    string
	targetPath string
}

type prevEntryKind int

const (
	prevAbsent prevEntryKind = iota
	prevSymlink
	prevBackup
)

type swappedEntry struct {
	path       string
	kind       prevEntryKind
	oldTarget  string
	backupPath string
}

func backupExistingRegularFile(targetPath string) (swappedEntry, error) {
	st, err := os.Lstat(targetPath)
	if os.IsNotExist(err) {
		return swappedEntry{path: targetPath, kind: prevAbsent}, nil
	}
	if err != nil {
		return swappedEntry{}, err
	}
	if st.Mode()&fs.ModeSymlink != 0 {
		oldTarget, rErr := os.Readlink(targetPath)
		if rErr != nil {
			return swappedEntry{}, rErr
		}
		return swappedEntry{path: targetPath, kind: prevSymlink, oldTarget: oldTarget}, nil
	}
	if !st.Mode().IsRegular() {
		// Leave non-regular obstacles (e.g. a directory blocking a file) untouched so os.Rename fails cleanly.
		return swappedEntry{path: targetPath, kind: prevAbsent}, nil
	}
	tok, err := randomToken(8)
	if err != nil {
		return swappedEntry{}, err
	}
	bakPath := filepath.Join(filepath.Dir(targetPath), "."+filepath.Base(targetPath)+".bak-"+tok)
	if linkErr := os.Link(targetPath, bakPath); linkErr != nil {
		if copyErr := copyRegularFile(targetPath, bakPath, st.Mode().Perm()); copyErr != nil {
			return swappedEntry{}, copyErr
		}
	}
	return swappedEntry{path: targetPath, kind: prevBackup, backupPath: bakPath}, nil
}

func rollbackSwappedEntries(entries []swappedEntry) {
	for i := len(entries) - 1; i >= 0; i-- {
		e := entries[i]
		switch e.kind {
		case prevBackup:
			// Atomically restore the original file or legacy directory from its backup.
			if st, err := os.Lstat(e.path); err == nil && st.Mode()&fs.ModeSymlink != 0 {
				_ = os.Remove(e.path)
			}
			_ = os.Rename(e.backupPath, e.path)
		case prevSymlink:
			_, _ = replaceSymlinkKeepingBackup(filepath.Dir(e.path), e.path, e.oldTarget)
		case prevAbsent:
			_ = os.Remove(e.path)
		}
	}
}

func cleanupSwappedBackups(entries []swappedEntry) {
	for _, e := range entries {
		if e.kind == prevBackup && e.backupPath != "" {
			_ = os.RemoveAll(e.backupPath)
		}
	}
}

const managedGroupID = 10001

var (
	syncerIsRoot     = func() bool { return os.Geteuid() == 0 }
	chownGroupFn     = func(path string, gid int) error { return os.Lchown(path, -1, gid) }
	chownFileGroupFn = func(f *os.File, gid int) error { return f.Chown(-1, gid) }
)

func syncerEffectiveUID() int {
	if syncerIsRoot() {
		return 0
	}
	if uid := os.Geteuid(); uid != 0 {
		return uid
	}
	return 1000
}

func ensureDirMode(path string, mode os.FileMode) error {
	var created []string
	for cur := filepath.Clean(path); cur != "" && cur != "." && cur != string(filepath.Separator); {
		if _, err := os.Stat(cur); err == nil {
			break
		}
		created = append(created, cur)
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	if err := os.MkdirAll(path, mode); err != nil {
		return err
	}
	if len(created) == 0 {
		created = []string{path}
	}
	for i := len(created) - 1; i >= 0; i-- {
		if err := os.Chmod(created[i], mode); err != nil {
			return err
		}
		if syncerIsRoot() {
			_ = chownGroupFn(created[i], managedGroupID)
		}
	}
	return nil
}

func randomToken(bytesLen int) (string, error) {
	buf := make([]byte, bytesLen)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func stageFileAtomic(path string, raw []byte) (stagedFile, error) {
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return stagedFile{}, err
	}
	tmpName := tmp.Name()
	if _, err = tmp.Write(raw); err == nil {
		err = tmp.Chmod(0o640)
	}
	if err == nil && syncerIsRoot() {
		_ = chownFileGroupFn(tmp, managedGroupID)
	}
	err = errors.Join(err, tmp.Close())
	if err != nil {
		_ = os.Remove(tmpName)
		return stagedFile{}, err
	}
	return stagedFile{tmpPath: tmpName, targetPath: path}, nil
}

func stageJSONAtomic(path string, value any) (stagedFile, error) {
	raw, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return stagedFile{}, err
	}
	raw = append(raw, '\n')
	return stageFileAtomic(path, raw)
}

func writeJSONAtomic(path string, value any) error {
	sf, err := stageJSONAtomic(path, value)
	if err != nil {
		return err
	}
	if err := os.Rename(sf.tmpPath, sf.targetPath); err != nil {
		_ = os.Remove(sf.tmpPath)
		return err
	}
	return nil
}

func copyDirNoSymlinkFollow(src, dst string, dirMode os.FileMode) error {
	if err := ensureDirMode(dst, dirMode); err != nil {
		return err
	}
	return filepath.WalkDir(src, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		target := filepath.Join(dst, rel)
		if d.Type()&fs.ModeSymlink != 0 {
			linkTarget, err := os.Readlink(path)
			if err != nil {
				return err
			}
			return os.Symlink(linkTarget, target)
		}
		info, err := os.Lstat(path)
		if err != nil {
			return err
		}
		if info.Mode()&fs.ModeSymlink != 0 {
			linkTarget, err := os.Readlink(path)
			if err != nil {
				return err
			}
			return os.Symlink(linkTarget, target)
		}
		if info.IsDir() {
			return ensureDirMode(target, dirMode)
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		return copyRegularFile(path, target, info.Mode().Perm())
	})
}

func copyRegularFile(src, dst string, mode os.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(out, in)
	chmodErr := out.Chmod(mode)
	closeErr := out.Close()
	if err := errors.Join(copyErr, chmodErr, closeErr); err != nil {
		_ = os.Remove(dst)
		return err
	}
	return nil
}

// mirrorFileInPlace copies src into dst without changing dst's inode (O_TRUNC) when dst exists, so running Docker
// containers bind-mounted read-only to dst immediately observe hot profile.sync updates (#58).
// When dst does not yet exist, it stages via a temp file with mode and GID 10001 applied before rename.
func mirrorFileInPlace(src, dst string, mode os.FileMode) error {
	data, err := os.ReadFile(src)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if _, statErr := os.Lstat(dst); errors.Is(statErr, os.ErrNotExist) {
		tmp, err := os.CreateTemp(filepath.Dir(dst), "."+filepath.Base(dst)+".tmp-*")
		if err != nil {
			return err
		}
		tmpName := tmp.Name()
		if _, err = tmp.Write(data); err == nil {
			err = tmp.Chmod(mode)
		}
		if err == nil && syncerIsRoot() {
			_ = chownFileGroupFn(tmp, managedGroupID)
		}
		err = errors.Join(err, tmp.Close())
		if err != nil {
			_ = os.Remove(tmpName)
			return err
		}
		if err := os.Rename(tmpName, dst); err != nil {
			_ = os.Remove(tmpName)
			return err
		}
		return nil
	}
	f, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	_, wErr := f.Write(data)
	cErr := f.Chmod(mode)
	if wErr == nil && cErr == nil && syncerIsRoot() {
		_ = chownFileGroupFn(f, managedGroupID)
	}
	clErr := f.Close()
	return errors.Join(wErr, cErr, clErr)
}

// chownTreeGroup sets group ownership on root and its entries without following symlinks when running as root (#58).
func chownTreeGroup(root string, gid int) {
	if !syncerIsRoot() {
		return
	}
	_ = filepath.WalkDir(root, func(path string, _ fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		_ = chownGroupFn(path, gid)
		return nil
	})
}
