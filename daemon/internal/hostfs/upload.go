package hostfs

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	uploadIdleTTL    = 5 * time.Minute
	maxActiveUploads = 128
)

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
	tmpBase    string
	dstBase    string
	lockKey    string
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
	if up.parentFD != nil {
		if up.tmpBase != "" {
			_ = unlinkatFile(int(up.parentFD.Fd()), up.tmpBase)
			up.tmpBase = ""
		}
		_ = up.parentFD.Close()
		up.parentFD = nil
	}
	if up.ws != nil {
		_ = up.ws.Close()
		up.ws = nil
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
	return u.BeginStrictContext(context.Background(), owner, root, dir, name, size, maxBytes, overwrite, strictRoot)
}

// BeginStrictContext is BeginStrict honoring ctx cancellation before registering the upload (D2-P1-3).
func (u *UploadManager) BeginStrictContext(ctx context.Context, owner, root, dir, name string, size, maxBytes int64, overwrite, strictRoot bool) (string, error) {
	if ctx != nil && ctx.Err() != nil {
		return "", ctx.Err()
	}
	u.pruneIdle()
	u.mu.Lock()
	activeCount := len(u.uploads)
	u.mu.Unlock()
	if activeCount >= maxActiveUploads {
		return "", fsErr("too-many-uploads", "concurrent upload limit reached")
	}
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
	parentFD, parentFI, _, err := w.open(rel, true)
	if err != nil {
		_ = w.Close()
		return "", err
	}
	if st, serr := fstatatNoFollow(int(parentFD.Fd()), name); serr == nil {
		if !overwrite {
			_ = parentFD.Close()
			_ = w.Close()
			return "", fsErr("already-exists", "file already exists")
		}
		if st.Mode&syscall.S_IFMT != syscall.S_IFREG {
			_ = parentFD.Close()
			_ = w.Close()
			return "", fsErr("not-a-file", "destination is not a regular file")
		}
	} else if !errors.Is(serr, syscall.ENOENT) {
		_ = parentFD.Close()
		_ = w.Close()
		return "", mapOS(serr)
	}
	lockKey, err := lockKeyFromParentInfo(parentFI, name)
	if err != nil {
		_ = parentFD.Close()
		_ = w.Close()
		return "", err
	}
	tmpBase := ".as-upload-" + randHex(8)
	tmp, err := openatNewFile(int(parentFD.Fd()), tmpBase, 0o600)
	if err != nil {
		_ = parentFD.Close()
		_ = w.Close()
		return "", mapOS(err)
	}
	var idBytes [12]byte
	_, _ = rand.Read(idBytes[:])
	id := hex.EncodeToString(idBytes[:])
	u.mu.Lock()
	if ctx != nil && ctx.Err() != nil {
		u.mu.Unlock()
		_ = tmp.Close()
		_ = unlinkatFile(int(parentFD.Fd()), tmpBase)
		_ = parentFD.Close()
		_ = w.Close()
		return "", ctx.Err()
	}
	u.uploads[id] = &activeUpload{
		owner:      owner,
		ws:         w,
		parentFD:   parentFD,
		file:       tmp,
		tmpBase:    tmpBase,
		dstBase:    name,
		lockKey:    lockKey,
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
	if _, err := up.file.WriteAt(raw, up.written); err != nil {
		_ = up.file.Truncate(up.written)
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
	unlockPath, lockErr := acquirePathKey(up.lockKey)
	if lockErr != nil {
		up.cleanupLocked()
		return 0, lockErr
	}
	defer unlockPath()
	mode := defaultNewFileMode()
	if st, lerr := fstatatNoFollow(int(up.parentFD.Fd()), up.dstBase); lerr == nil {
		if !up.overwrite {
			up.cleanupLocked()
			return 0, fsErr("already-exists", "file already exists")
		}
		if st.Mode&syscall.S_IFMT != syscall.S_IFREG {
			up.cleanupLocked()
			return 0, fsErr("not-a-file", "destination is not a regular file")
		}
		mode = os.FileMode(st.Mode & 0o777)
	} else if !errors.Is(lerr, syscall.ENOENT) {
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
		up.cleanupLocked()
		return 0, mapOS(err)
	}
	up.file = nil
	var renameErr error
	if !up.overwrite {
		// #197: atomic kernel RENAME_NOREPLACE eliminates overwrite=false TOCTOU race.
		renameErr = renameatNoReplace(int(up.parentFD.Fd()), up.tmpBase, int(up.parentFD.Fd()), up.dstBase)
		if errors.Is(renameErr, syscall.EEXIST) {
			up.cleanupLocked()
			return 0, fsErr("already-exists", "file already exists")
		}
	} else {
		renameErr = syscall.Renameat(int(up.parentFD.Fd()), up.tmpBase, int(up.parentFD.Fd()), up.dstBase)
	}
	if renameErr != nil {
		up.cleanupLocked()
		if errors.Is(renameErr, syscall.EISDIR) {
			return 0, fsErr("not-a-file", "destination is not a regular file")
		}
		return 0, mapOS(renameErr)
	}
	up.tmpBase = ""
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
