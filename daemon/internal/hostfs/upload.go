package hostfs

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

const uploadIdleTTL = 5 * time.Minute

// UploadManager manages zero-Node streaming atomic uploads to the host filesystem (Q4=B).
// Each upload pins its workspace os.Root and target parent directory FD at Begin so Commit
// publishes via syscall.Renameat with zero symlink TOCTOU escape (#46).
type UploadManager struct {
	mu      sync.Mutex
	uploads map[string]*activeUpload
}

type activeUpload struct {
	mu         sync.Mutex
	owner      string
	ws         *workspaceDir
	parentFD   *os.File
	file       *os.File
	tmpRel     string
	tmpBase    string
	dstRel     string
	dstBase    string
	lockTarget string
	size       int64
	written    int64
	overwrite  bool
	closed     bool
	lastActive time.Time
}

func NewUploadManager() *UploadManager {
	return &UploadManager{uploads: make(map[string]*activeUpload)}
}

func (up *activeUpload) cleanupLocked() {
	if up.closed {
		return
	}
	up.closed = true
	if up.file != nil {
		_ = up.file.Close()
		up.file = nil
	}
	if up.ws != nil {
		if up.tmpRel != "" {
			_ = up.ws.Remove(up.tmpRel)
		}
		_ = up.ws.Close()
		up.ws = nil
	}
	if up.parentFD != nil {
		_ = up.parentFD.Close()
		up.parentFD = nil
	}
}

func (u *UploadManager) pruneIdle() {
	cutoff := time.Now().Add(-uploadIdleTTL)
	var stale []*activeUpload
	u.mu.Lock()
	for id, up := range u.uploads {
		up.mu.Lock()
		expired := up.lastActive.Before(cutoff)
		up.mu.Unlock()
		if expired {
			stale = append(stale, up)
			delete(u.uploads, id)
		}
	}
	u.mu.Unlock()
	for _, up := range stale {
		up.mu.Lock()
		up.cleanupLocked()
		up.mu.Unlock()
	}
}

// AbortOwner aborts and cleans up every unfinished upload owned by a disconnected RPC stream.
func (u *UploadManager) AbortOwner(owner string) {
	if owner == "" {
		return
	}
	var owned []*activeUpload
	u.mu.Lock()
	for id, up := range u.uploads {
		if up.owner == owner {
			owned = append(owned, up)
			delete(u.uploads, id)
		}
	}
	u.mu.Unlock()
	for _, up := range owned {
		up.mu.Lock()
		up.cleanupLocked()
		up.mu.Unlock()
	}
}

// Begin validates destination containment & overwrite rules and opens a private temp file inside pinned os.Root.
func (u *UploadManager) Begin(owner, root, dir, name string, size, maxBytes int64, overwrite bool) (string, error) {
	return u.BeginStrict(owner, root, dir, name, size, maxBytes, overwrite, false)
}

// BeginStrict pins the workspace root with os.OpenRoot (rejecting non-canonical roots when strictRoot is true)
// and pins the destination parent directory FD so Commit cannot be redirected outside the workspace (#46).
func (u *UploadManager) BeginStrict(owner, root, dir, name string, size, maxBytes int64, overwrite, strictRoot bool) (string, error) {
	u.pruneIdle()
	if size < 0 || (maxBytes > 0 && size > maxBytes) {
		return "", fsErr("file-too-large", "upload exceeds size limit")
	}
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\x00\r\n") {
		return "", fsErr("invalid-name", "invalid file name")
	}
	dirRel := dir
	if dirRel == "" {
		dirRel = "."
	}
	w, rel, err := openWorkspace(root, dirRel, strictRoot)
	if err != nil {
		return "", err
	}
	parentFD, _, parentRel, err := w.open(rel, true)
	if err != nil {
		_ = w.Close()
		return "", err
	}
	dstRel := name
	if parentRel != "." && parentRel != "" {
		dstRel = filepath.Join(parentRel, name)
	}
	if fi, serr := w.Lstat(dstRel); serr == nil {
		if !overwrite {
			_ = parentFD.Close()
			_ = w.Close()
			return "", fsErr("already-exists", "file already exists")
		}
		if fi.IsDir() || !fi.Mode().IsRegular() {
			_ = parentFD.Close()
			_ = w.Close()
			return "", fsErr("not-a-file", "destination is not a regular file")
		}
	} else if !errors.Is(serr, os.ErrNotExist) {
		_ = parentFD.Close()
		_ = w.Close()
		return "", mapOS(serr)
	}
	tmpBase := ".as-upload-" + randHex(8)
	tmpRel := tmpBase
	if parentRel != "." && parentRel != "" {
		tmpRel = filepath.Join(parentRel, tmpBase)
	}
	tmp, err := w.OpenFile(tmpRel, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		_ = parentFD.Close()
		_ = w.Close()
		return "", mapOS(err)
	}
	var idBytes [12]byte
	_, _ = rand.Read(idBytes[:])
	id := hex.EncodeToString(idBytes[:])
	u.mu.Lock()
	u.uploads[id] = &activeUpload{
		owner:      owner,
		ws:         w,
		parentFD:   parentFD,
		file:       tmp,
		tmpRel:     tmpRel,
		tmpBase:    tmpBase,
		dstRel:     dstRel,
		dstBase:    name,
		lockTarget: filepath.Join(w.canonical, dstRel),
		size:       size,
		overwrite:  overwrite,
		lastActive: time.Now(),
	}
	u.mu.Unlock()
	return id, nil
}

// WriteChunk appends base64 bytes at the expected sequential offset (race-free under per-upload lock).
func (u *UploadManager) WriteChunk(id string, offset int64, b64 string) (int64, error) {
	u.mu.Lock()
	up := u.uploads[id]
	u.mu.Unlock()
	if up == nil {
		return 0, fsErr("upload-not-found", "upload session not found")
	}
	up.mu.Lock()
	defer up.mu.Unlock()
	if up.closed || up.file == nil {
		return 0, fsErr("upload-not-found", "upload session closed")
	}
	if offset != up.written {
		return 0, fsErr("upload-out-of-order", "chunk offset mismatch")
	}
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return 0, fsErr("invalid-chunk", "invalid base64 chunk")
	}
	if up.written+int64(len(raw)) > up.size {
		return 0, fsErr("size-mismatch", "more data than announced")
	}
	if _, err := up.file.Write(raw); err != nil {
		return 0, mapOS(err)
	}
	up.written += int64(len(raw))
	up.lastActive = time.Now()
	return up.written, nil
}

// Commit verifies byte count, fsyncs, and atomically publishes via pinned os.Root + syscall.Renameat (#46).
func (u *UploadManager) Commit(id string) (int64, error) {
	u.mu.Lock()
	up := u.uploads[id]
	delete(u.uploads, id)
	u.mu.Unlock()
	if up == nil {
		return 0, fsErr("upload-not-found", "upload session not found")
	}
	up.mu.Lock()
	defer up.mu.Unlock()
	if up.closed || up.file == nil || up.ws == nil || up.parentFD == nil {
		return 0, fsErr("upload-not-found", "upload session closed")
	}
	if up.written != up.size {
		up.cleanupLocked()
		return 0, fsErr("size-mismatch", "incomplete upload")
	}
	unlockPath, lockErr := lockPath(up.lockTarget)
	if lockErr != nil {
		up.cleanupLocked()
		return 0, lockErr
	}
	defer unlockPath()
	mode := defaultNewFileMode()
	if existingFi, lerr := up.ws.Lstat(up.dstRel); lerr == nil {
		if !up.overwrite {
			up.cleanupLocked()
			return 0, fsErr("already-exists", "file already exists")
		}
		if existingFi.IsDir() || !existingFi.Mode().IsRegular() {
			up.cleanupLocked()
			return 0, fsErr("not-a-file", "destination is not a regular file")
		}
		mode = existingFi.Mode().Perm()
	} else if !errors.Is(lerr, os.ErrNotExist) {
		up.cleanupLocked()
		return 0, mapConfinedErr(lerr)
	}
	if err := up.file.Chmod(mode); err != nil {
		up.cleanupLocked()
		return 0, mapOS(err)
	}
	if err := up.file.Sync(); err != nil {
		up.cleanupLocked()
		return 0, mapOS(err)
	}
	if err := up.file.Close(); err != nil {
		up.file = nil
		up.cleanupLocked()
		return 0, mapOS(err)
	}
	up.file = nil
	renameErr := syscall.Renameat(int(up.parentFD.Fd()), up.tmpBase, int(up.parentFD.Fd()), up.dstBase)
	if renameErr != nil {
		up.cleanupLocked()
		return 0, mapOS(renameErr)
	}
	up.tmpRel = ""
	up.closed = true
	_ = up.parentFD.Close()
	up.parentFD = nil
	_ = up.ws.Close()
	up.ws = nil
	return up.written, nil
}

// Abort closes and deletes an in-flight upload's temporary file.
func (u *UploadManager) Abort(id string) {
	u.mu.Lock()
	up := u.uploads[id]
	delete(u.uploads, id)
	u.mu.Unlock()
	if up != nil {
		up.mu.Lock()
		up.cleanupLocked()
		up.mu.Unlock()
	}
}
