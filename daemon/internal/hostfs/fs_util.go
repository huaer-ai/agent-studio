package hostfs

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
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

// readBoundedText reads up to maxBytes of a file so large files never blow past the 16 MiB RPC frame cap.
func readBoundedText(path string, maxBytes int64) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", mapOS(err)
	}
	defer func() { _ = f.Close() }()
	if fi, serr := f.Stat(); serr == nil && fi.Size() > maxBytes {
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
	for _, name := range []string{"rg", "git", "claude", "codex", "agy", "opencode"} {
		if p, err := exec.LookPath(name); err == nil && p != "" {
			out[name] = p
		}
	}
	return out
}
