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

func ensureDirMode(path string, mode os.FileMode) error {
	if err := os.MkdirAll(path, mode); err != nil {
		return err
	}
	return os.Chmod(path, mode)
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
