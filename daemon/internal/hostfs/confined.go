package hostfs

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

func randHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func setFileMtime(f *os.File, t time.Time) error {
	ts := [2]syscall.Timespec{
		syscall.NsecToTimespec(t.UnixNano()),
		syscall.NsecToTimespec(t.UnixNano()),
	}
	_, _, errno := syscall.Syscall6(syscall.SYS_UTIMENSAT, f.Fd(), 0, uintptr(unsafe.Pointer(&ts[0])), 0, 0, 0)
	runtime.KeepAlive(f)
	runtime.KeepAlive(&ts)
	if errno != 0 {
		return errno
	}
	return nil
}

func openConfined(root, rawPath, cwd string) (*workspaceDir, string, error) {
	w, _, err := openWorkspace(root, ".", true)
	if err != nil {
		var fe *FSError
		if errors.As(err, &fe) && fe.Code == "outside-workspace" {
			return nil, "", fsErr("FS_PERMISSION_DENIED", fe.Message)
		}
		return nil, "", err
	}
	rel, err := confinedRel(w, rawPath, cwd)
	if err != nil {
		_ = w.Close()
		return nil, "", err
	}
	return w, rel, nil
}

func confinedRel(w *workspaceDir, rawPath, cwd string) (string, error) {
	if strings.ContainsAny(rawPath, "\x00\n\r") || len(rawPath) > 4096 {
		return "", fsErr("FS_INVALID_PATH", "invalid path")
	}
	var full string
	if filepath.IsAbs(rawPath) {
		full = filepath.Clean(rawPath)
	} else {
		base := cwd
		if base == "" {
			base = w.canonical
		} else if !filepath.IsAbs(base) {
			base = filepath.Join(w.canonical, base)
		}
		full = filepath.Clean(filepath.Join(base, rawPath))
	}
	rel, err := filepath.Rel(w.canonical, full)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", fsErr("FS_PERMISSION_DENIED", "path escapes sandbox root")
	}
	if rel == "" {
		return ".", nil
	}
	return rel, nil
}

func mapConfinedErr(err error) error {
	if err == nil {
		return nil
	}
	var fe *FSError
	if errors.As(err, &fe) {
		if fe.Code == "outside-workspace" {
			return fsErr("FS_PERMISSION_DENIED", fe.Message)
		}
		return err
	}
	return mapOS(err)
}

func mkdirAllInRoot(w *workspaceDir, rel string) error {
	clean := filepath.Clean(rel)
	if clean == "." || clean == "" {
		return nil
	}
	parts := strings.Split(clean, string(filepath.Separator))
	cur := ""
	for _, part := range parts {
		if part == "" || part == "." {
			continue
		}
		if cur == "" {
			cur = part
		} else {
			cur = filepath.Join(cur, part)
		}
		// Resolve existing internal dir/symlink first so internal absolute dir symlinks succeed (#197).
		if resolved, fi, serr := w.stat(cur); serr == nil {
			if !fi.IsDir() {
				return fsErr("FS_IO_ERROR", "parent path is not a directory")
			}
			cur = resolved
			continue
		} else if !isConfinedNotExist(serr) {
			return mapConfinedErr(serr)
		}
		if err := w.Mkdir(cur, 0o755); err != nil && !errors.Is(err, os.ErrExist) {
			return mapConfinedErr(err)
		}
		resolved, fi, err := w.stat(cur)
		if err != nil {
			return mapConfinedErr(err)
		}
		if !fi.IsDir() {
			return fsErr("FS_IO_ERROR", "parent path is not a directory")
		}
		cur = resolved
	}
	return nil
}

func versionInRoot(w *workspaceDir, rel string, fi os.FileInfo) string {
	base := versionOf(fi)
	if !fi.Mode().IsRegular() || fi.Size() > maxVersionHashBytes {
		return base
	}
	f, err := w.OpenFile(rel, os.O_RDONLY|syscall.O_NONBLOCK, 0)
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

func readBoundedInRoot(w *workspaceDir, rel string, maxBytes int64) (string, error) {
	f, fi, _, err := w.open(rel, false)
	if err != nil {
		return "", mapConfinedErr(err)
	}
	defer func() { _ = f.Close() }()
	if fi.Size() > maxBytes {
		return "", fsErr("FS_TOO_LARGE", "file exceeds text RPC limit")
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return "", mapConfinedErr(err)
	}
	if int64(len(data)) > maxBytes {
		return "", fsErr("FS_TOO_LARGE", "file exceeds text RPC limit")
	}
	return string(data), nil
}

func atomicWriteInRoot(w *workspaceDir, rel string, data []byte, perm os.FileMode, prevMod time.Time, createParents, noReplace bool) (os.FileInfo, error) {
	if rel == "." || rel == "" {
		return nil, fsErr("FS_IS_DIRECTORY", "target is a directory")
	}
	parent := filepath.Dir(rel)
	base := filepath.Base(rel)
	if createParents && parent != "." {
		if err := mkdirAllInRoot(w, parent); err != nil {
			return nil, err
		}
	}
	resolvedParent, parentFI, err := w.stat(parent)
	if err != nil {
		return nil, mapConfinedErr(err)
	}
	if !parentFI.IsDir() {
		return nil, fsErr("FS_IO_ERROR", "parent path is not a directory")
	}
	parentFD, err := w.OpenFile(resolvedParent, os.O_RDONLY|syscall.O_DIRECTORY, 0)
	if err != nil {
		return nil, mapConfinedErr(err)
	}
	defer func() { _ = parentFD.Close() }()

	tmpBase := ".as-write-" + randHex(8)
	tmp, err := openatNewFile(int(parentFD.Fd()), tmpBase, perm)
	if err != nil {
		return nil, mapConfinedErr(err)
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
		return nil, mapConfinedErr(err)
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		cleanupTmp()
		return nil, mapConfinedErr(err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		cleanupTmp()
		return nil, mapConfinedErr(err)
	}
	if !prevMod.IsZero() {
		if st, serr := tmp.Stat(); serr == nil && st.ModTime().UnixNano() <= prevMod.UnixNano() {
			_ = setFileMtime(tmp, prevMod.Add(time.Millisecond))
		}
	}
	fi, err := tmp.Stat()
	if err != nil {
		_ = tmp.Close()
		cleanupTmp()
		return nil, mapConfinedErr(err)
	}
	if err := tmp.Close(); err != nil {
		cleanupTmp()
		return nil, mapConfinedErr(err)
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
		return nil, mapConfinedErr(err)
	}
	cleaned = true
	return fi, nil
}

// ResolveConfined resolves path strictly within root using os.OpenRoot (#46).
func ResolveConfined(root, path, cwd string) (Target, error) {
	w, rel, err := openConfined(root, path, cwd)
	if err != nil {
		return Target{}, err
	}
	defer func() { _ = w.Close() }()
	resolvedRel, _, statErr := w.stat(rel)
	if statErr != nil {
		var fe *FSError
		if errors.As(statErr, &fe) && fe.Code == "outside-workspace" {
			return Target{}, fsErr("FS_PERMISSION_DENIED", fe.Message)
		}
		if !errors.Is(statErr, os.ErrNotExist) && !(errors.As(statErr, &fe) && fe.Code == "FS_NOT_FOUND") {
			return Target{}, mapConfinedErr(statErr)
		}
		resolvedRel = rel
	}
	key := w.canonical
	if resolvedRel != "" && resolvedRel != "." {
		key = filepath.Join(w.canonical, resolvedRel)
	}
	display := w.canonical
	if rel != "" && rel != "." {
		display = filepath.Join(w.canonical, rel)
	}
	return Target{TargetKey: key, DisplayPath: display}, nil
}

func StatConfined(root string, target Target) (*Info, error) {
	w, rel, err := openConfined(root, target.TargetKey, root)
	if err != nil {
		return nil, err
	}
	defer func() { _ = w.Close() }()
	resolvedRel, fi, statErr := w.stat(rel)
	if statErr != nil {
		var fe *FSError
		if errors.Is(statErr, os.ErrNotExist) || (errors.As(statErr, &fe) && fe.Code == "FS_NOT_FOUND") {
			return nil, nil
		}
		return nil, mapConfinedErr(statErr)
	}
	return infoOfWithVersion(fi, true, versionInRoot(w, resolvedRel, fi)), nil
}

// LstatConfined performs zero-race symlink-confined lstat via os.Root.Lstat (#46).
func LstatConfined(root, path, cwd string) (*Info, error) {
	w, rel, err := openConfined(root, path, cwd)
	if err != nil {
		return nil, err
	}
	defer func() { _ = w.Close() }()
	fi, leafRel, lerr := lstatInRoot(w, rel)
	if isConfinedNotExist(lerr) {
		return nil, nil
	}
	if lerr != nil {
		return nil, mapConfinedErr(lerr)
	}
	ver := versionOf(fi)
	if fi.Mode().IsRegular() {
		ver = versionInRoot(w, leafRel, fi)
	}
	return infoOfWithVersion(fi, false, ver), nil
}

func ReadTextConfined(root string, target Target) (string, error) {
	w, rel, err := openConfined(root, target.TargetKey, root)
	if err != nil {
		return "", err
	}
	defer func() { _ = w.Close() }()
	return readBoundedInRoot(w, rel, MaxTextBytes)
}

func ReadBytesConfined(root string, target Target, maxBytes int64) (string, error) {
	if maxBytes <= 0 || maxBytes > MaxReadBytes {
		maxBytes = MaxReadBytes
	}
	w, rel, err := openConfined(root, target.TargetKey, root)
	if err != nil {
		return "", err
	}
	defer func() { _ = w.Close() }()
	f, _, _, err := w.open(rel, false)
	if err != nil {
		return "", mapConfinedErr(err)
	}
	defer func() { _ = f.Close() }()
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return "", mapConfinedErr(err)
	}
	if int64(len(data)) > maxBytes {
		return "", fsErr("FS_TOO_LARGE", "file exceeds maxBytes")
	}
	return base64.StdEncoding.EncodeToString(data), nil
}

func ReadRangeConfined(root string, target Target, offset, length int64) (string, error) {
	if offset < 0 || length < 0 || length > MaxReadBytes {
		return "", fsErr("FS_INVALID_ARGUMENT", "invalid byte range")
	}
	w, rel, err := openConfined(root, target.TargetKey, root)
	if err != nil {
		return "", err
	}
	defer func() { _ = w.Close() }()
	f, _, _, err := w.open(rel, false)
	if err != nil {
		return "", mapConfinedErr(err)
	}
	defer func() { _ = f.Close() }()
	buf := make([]byte, length)
	n, err := f.ReadAt(buf, offset)
	if err != nil && !errors.Is(err, io.EOF) {
		return "", mapConfinedErr(err)
	}
	return base64.StdEncoding.EncodeToString(buf[:n]), nil
}

func ListDirConfined(root string, target Target) ([]DirEntry, error) {
	w, rel, err := openConfined(root, target.TargetKey, root)
	if err != nil {
		return nil, err
	}
	defer func() { _ = w.Close() }()
	d, _, dirRel, err := w.open(rel, true)
	if err != nil {
		return nil, mapConfinedErr(err)
	}
	defer func() { _ = d.Close() }()
	names, err := d.Readdirnames(-1)
	if err != nil {
		return nil, mapConfinedErr(err)
	}
	out := make([]DirEntry, 0, len(names))
	for _, name := range names {
		childRel := name
		if dirRel != "." && dirRel != "" {
			childRel = filepath.Join(dirRel, name)
		}
		display := filepath.Join(w.canonical, childRel)
		resolvedRel, fi, serr := w.stat(childRel)
		item := DirEntry{Name: name, Type: "other", Target: Target{TargetKey: display, DisplayPath: display}}
		if serr == nil {
			item.Target.TargetKey = filepath.Join(w.canonical, resolvedRel)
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
