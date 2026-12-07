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
	"time"
)

const uploadIdleTTL = 5 * time.Minute

// UploadManager manages zero-Node streaming atomic uploads to the host filesystem (Q4=B).
// Each upload has its own mutex, owner connection ID, and idle TTL so concurrent RPCs are race-free
// and disconnected connections never leak open fds or temp files.
type UploadManager struct {
	mu      sync.Mutex
	uploads map[string]*activeUpload
}

type activeUpload struct {
	mu         sync.Mutex
	owner      string
	file       *os.File
	tmpPath    string
	dstPath    string
	size       int64
	written    int64
	overwrite  bool
	closed     bool
	lastActive time.Time
}

func NewUploadManager() *UploadManager {
	return &UploadManager{uploads: make(map[string]*activeUpload)}
}

func isInside(rootReal, p string) bool {
	return p == rootReal || strings.HasPrefix(p, rootReal+string(filepath.Separator))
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
	_ = os.Remove(up.tmpPath)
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

// Begin validates destination containment & overwrite rules and opens a private temp file.
func (u *UploadManager) Begin(owner, root, dir, name string, size, maxBytes int64, overwrite bool) (string, error) {
	u.pruneIdle()
	if size < 0 || (maxBytes > 0 && size > maxBytes) {
		return "", fsErr("file-too-large", "upload exceeds size limit")
	}
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\x00\r\n") {
		return "", fsErr("invalid-name", "invalid file name")
	}
	rootReal, err := filepath.EvalSymlinks(root)
	if err != nil {
		return "", mapOS(err)
	}
	parentJoin := rootReal
	if dir != "" {
		parentJoin = filepath.Join(rootReal, dir)
	}
	parentReal, err := filepath.EvalSymlinks(parentJoin)
	if err != nil {
		return "", mapOS(err)
	}
	if !isInside(rootReal, parentReal) {
		return "", fsErr("outside-workspace", "upload target leaves workspace")
	}
	dst := filepath.Join(parentReal, name)
	if fi, serr := os.Lstat(dst); serr == nil {
		if !overwrite {
			return "", fsErr("already-exists", "file already exists")
		}
		if fi.IsDir() || !fi.Mode().IsRegular() {
			return "", fsErr("not-a-file", "destination is not a regular file")
		}
	}
	tmp, err := os.CreateTemp(parentReal, ".as-upload-*")
	if err != nil {
		return "", mapOS(err)
	}
	var idBytes [12]byte
	_, _ = rand.Read(idBytes[:])
	id := hex.EncodeToString(idBytes[:])
	u.mu.Lock()
	u.uploads[id] = &activeUpload{owner: owner, file: tmp, tmpPath: tmp.Name(), dstPath: dst, size: size, overwrite: overwrite, lastActive: time.Now()}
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

// Commit verifies byte count, fsyncs, and atomically renames the uploaded file into place.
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
	if up.closed || up.file == nil {
		return 0, fsErr("upload-not-found", "upload session closed")
	}
	if up.written != up.size {
		up.cleanupLocked()
		return 0, fsErr("size-mismatch", "incomplete upload")
	}
	unlockPath, lockErr := lockPath(up.dstPath)
	if lockErr != nil {
		up.cleanupLocked()
		return 0, lockErr
	}
	defer unlockPath()
	mode := defaultNewFileMode()
	if existingFi, lerr := os.Lstat(up.dstPath); lerr == nil {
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
		return 0, mapOS(lerr)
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
		up.closed = true
		_ = os.Remove(up.tmpPath)
		return 0, mapOS(err)
	}
	up.file = nil
	up.closed = true
	if err := os.Rename(up.tmpPath, up.dstPath); err != nil {
		_ = os.Remove(up.tmpPath)
		return 0, mapOS(err)
	}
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
