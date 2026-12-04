package hostfs

import (
	"errors"
	"fmt"
	"os"
	"syscall"
)

func versionOf(fi os.FileInfo) string {
	var dev, ino uint64
	if st, ok := fi.Sys().(*syscall.Stat_t); ok && st != nil {
		dev = uint64(st.Dev)
		ino = uint64(st.Ino)
	}
	return fmt.Sprintf("%d:%d:%d:%d", dev, ino, fi.ModTime().UnixNano(), fi.Size())
}

func mtimeMsOf(fi os.FileInfo) float64 {
	return float64(fi.ModTime().UnixNano()) / 1e6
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

func mapOS(err error) error {
	if err == nil {
		return nil
	}
	var fe *FSError
	if errors.As(err, &fe) {
		return err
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
