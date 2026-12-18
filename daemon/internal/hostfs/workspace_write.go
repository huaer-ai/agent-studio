package hostfs

import (
	"bytes"
	"encoding/base64"
	"errors"
	"io"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

const workspaceMaxWrite = 8 << 20

func preserveLineStyle(sample, raw []byte) []byte {
	hasBOM := len(sample) >= 3 && sample[0] == 0xEF && sample[1] == 0xBB && sample[2] == 0xBF
	var crlf, lf int
	for i := 0; i < len(sample); i++ {
		if sample[i] == '\n' {
			if i > 0 && sample[i-1] == '\r' {
				crlf++
			} else {
				lf++
			}
		}
	}
	out := raw
	if crlf > lf && bytes.IndexByte(raw, '\r') < 0 {
		out = bytes.ReplaceAll(raw, []byte{'\n'}, []byte{'\r', '\n'})
	}
	if hasBOM && !bytes.HasPrefix(out, []byte{0xEF, 0xBB, 0xBF}) {
		prefixed := make([]byte, 3+len(out))
		prefixed[0], prefixed[1], prefixed[2] = 0xEF, 0xBB, 0xBF
		copy(prefixed[3:], out)
		out = prefixed
	}
	return out
}

// WorkspaceWrite atomically writes a Sidebar editor document in one host RPC (#31),
// combining confinement, CAS checks (version / mtimeMs), BOM/CRLF preservation, and atomic replace.
func WorkspaceWrite(root, path, b64 string, maxBytes int64, expectedMtimeMs *float64, expectedVersion string, strictRoot bool) (*Info, error) {
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return nil, fsErr("FS_INVALID_ARGUMENT", "invalid base64 payload")
	}
	limit := maxBytes
	if limit <= 0 || limit > workspaceMaxWrite {
		limit = workspaceMaxWrite
	}
	if int64(len(raw)) > limit {
		return nil, fsErr("too-large", "file exceeds write limit")
	}
	w, rel, err := openWorkspace(root, path, strictRoot)
	if err != nil {
		return nil, err
	}
	defer func() { _ = w.Close() }()
	if rel == "." || rel == "" {
		return nil, fsErr("invalid-path", "a file path is required")
	}
	createParents := expectedVersion == "" && expectedMtimeMs == nil
	if _, _, preErr := w.stat(rel); preErr != nil {
		var fe *FSError
		if !errors.Is(preErr, os.ErrNotExist) && !(errors.As(preErr, &fe) && fe.Code == "FS_NOT_FOUND") {
			if errors.As(preErr, &fe) && fe.Code == "outside-workspace" {
				if lfi, _, lerr := lstatInRoot(w, rel); lerr == nil && lfi.Mode()&os.ModeSymlink != 0 {
					return nil, fsErr("FS_PERMISSION_DENIED", "cannot write through escaping symlink")
				}
			}
			return nil, preErr
		}
		if !createParents {
			return nil, fsErr("FS_CONFLICT", "the file changed on the host since it was opened")
		}
		if parent := filepath.Dir(rel); parent != "." && parent != "" {
			if err := mkdirAllInRoot(w, parent); err != nil {
				return nil, err
			}
		}
	}
	unlock, err := lockConfinedTarget(w, rel)
	if err != nil {
		return nil, err
	}
	defer unlock()

	resolvedRel, fi, statErr := w.stat(rel)
	existed := statErr == nil
	if statErr != nil {
		var fe *FSError
		if !errors.Is(statErr, os.ErrNotExist) && !(errors.As(statErr, &fe) && fe.Code == "FS_NOT_FOUND") {
			return nil, statErr
		}
		resolvedRel = rel
	}
	perm := defaultNewFileMode()
	var prevMod time.Time
	outBuf := raw
	if existed {
		if fi.IsDir() {
			return nil, fsErr("FS_IS_DIRECTORY", "target is a directory")
		}
		if !fi.Mode().IsRegular() {
			return nil, fsErr("not-a-file", "that is not a regular file")
		}
		perm = fi.Mode().Perm()
		prevMod = fi.ModTime()
		if expectedVersion != "" && versionInRoot(w, resolvedRel, fi) != expectedVersion {
			return nil, fsErr("FS_CONFLICT", "the file changed on the host since it was opened")
		}
		if expectedMtimeMs != nil && mtimeMsOf(fi) != *expectedMtimeMs {
			return nil, fsErr("FS_CONFLICT", "the file changed on the host since it was opened")
		}
		if sampleN := min(int64(65536), fi.Size()); sampleN > 0 {
			f, openErr := w.OpenFile(resolvedRel, os.O_RDONLY|syscall.O_NONBLOCK, 0)
			if openErr == nil {
				sample, _ := io.ReadAll(io.LimitReader(f, sampleN))
				_ = f.Close()
				outBuf = preserveLineStyle(sample, raw)
			}
		}
	} else {
		if lfi, _, lerr := lstatInRoot(w, rel); lerr == nil && lfi.Mode()&os.ModeSymlink != 0 {
			return nil, fsErr("FS_PERMISSION_DENIED", "cannot write through dangling symlink")
		} else if lerr != nil && !isConfinedNotExist(lerr) {
			return nil, mapConfinedErr(lerr)
		}
		if !createParents {
			return nil, fsErr("FS_CONFLICT", "the file changed on the host since it was opened")
		}
	}
	nextFi, err := atomicWriteInRoot(w, resolvedRel, outBuf, perm, prevMod, createParents, false)
	if err != nil {
		return nil, err
	}
	return infoOfWithVersion(nextFi, true, versionOfBytes(nextFi, outBuf)), nil
}
