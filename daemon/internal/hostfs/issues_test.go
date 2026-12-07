package hostfs

import (
	"encoding/base64"
	"errors"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestIssue7ConcurrentSavesSameVersionOrMtimeOnlyOneSucceeds(t *testing.T) {
	dir := t.TempDir()
	filePath := filepath.Join(dir, "doc.txt")
	if err := os.WriteFile(filePath, []byte("initial\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	target, err := Resolve(filePath, dir)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Concurrent saves sharing the exact same old expectedVersion: exactly 1 wins, rest get FS_CONFLICT.
	info, err := Stat(target)
	if err != nil || info == nil {
		t.Fatalf("Stat failed: info=%v err=%v", info, err)
	}
	const workers = 16
	start := make(chan struct{})
	var okCount, conflictCount atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			payload := base64.StdEncoding.EncodeToString([]byte("editor-" + string(rune('A'+idx))))
			_, werr := WriteBytesBase64(target, payload, true, nil, info.Version)
			if werr == nil {
				okCount.Add(1)
				return
			}
			var fe *FSError
			if errors.As(werr, &fe) && fe.Code == "FS_CONFLICT" {
				conflictCount.Add(1)
			} else {
				t.Errorf("unexpected error: %v", werr)
			}
		}(i)
	}
	close(start)
	wg.Wait()
	if okCount.Load() != 1 || conflictCount.Load() != workers-1 {
		t.Fatalf("expected 1 success and %d FS_CONFLICT, got ok=%d conflict=%d", workers-1, okCount.Load(), conflictCount.Load())
	}

	// 2. Concurrent saves sharing the exact same old expectedMtimeMs (even within <0.5ms): exactly 1 wins.
	info2, err := Stat(target)
	if err != nil || info2 == nil {
		t.Fatalf("Stat 2 failed: %v", err)
	}
	start2 := make(chan struct{})
	okCount.Store(0)
	conflictCount.Store(0)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start2
			mt := info2.MtimeMs
			payload := base64.StdEncoding.EncodeToString([]byte("mtime-" + string(rune('A'+idx))))
			_, werr := WriteBytesBase64(target, payload, true, &mt, "")
			if werr == nil {
				okCount.Add(1)
				return
			}
			var fe *FSError
			if errors.As(werr, &fe) && fe.Code == "FS_CONFLICT" {
				conflictCount.Add(1)
			} else {
				t.Errorf("unexpected mtime error: %v", werr)
			}
		}(i)
	}
	close(start2)
	wg.Wait()
	if okCount.Load() != 1 || conflictCount.Load() != workers-1 {
		t.Fatalf("mtime CAS: expected 1 success and %d FS_CONFLICT, got ok=%d conflict=%d", workers-1, okCount.Load(), conflictCount.Load())
	}

	// 3. Sub-0.5ms expectedMtimeMs mismatch (0.1ms off) must NOT be accepted.
	info3, err := Stat(target)
	if err != nil || info3 == nil {
		t.Fatal(err)
	}
	skewed := info3.MtimeMs - 0.1
	_, err = WriteBytesBase64(target, base64.StdEncoding.EncodeToString([]byte("skew")), true, &skewed, "")
	var fe *FSError
	if !errors.As(err, &fe) || fe.Code != "FS_CONFLICT" {
		t.Fatalf("expected FS_CONFLICT for 0.1ms skew (no 0.5ms slack), got %v", err)
	}

	// 4. Concurrent saves via canonical file AND symlink alias (even raw unresolved Target) with same expectedVersion:
	// exactly 1 wins, the other gets FS_CONFLICT, symlink remains a symlink, and winner's content is preserved.
	aliasPath := filepath.Join(dir, "alias.txt")
	if err := os.Symlink(filePath, aliasPath); err != nil {
		t.Fatal(err)
	}
	info4, err := Stat(target)
	if err != nil || info4 == nil {
		t.Fatal(err)
	}
	rawAliasTarget := Target{TargetKey: aliasPath, DisplayPath: aliasPath}
	start3 := make(chan struct{})
	okCount.Store(0)
	conflictCount.Store(0)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(useAlias bool) {
			defer wg.Done()
			<-start3
			tgt := target
			body := "from-doc\n"
			if useAlias {
				tgt = rawAliasTarget
				body = "from-alias\n"
			}
			_, werr := WriteBytesBase64(tgt, base64.StdEncoding.EncodeToString([]byte(body)), true, nil, info4.Version)
			if werr == nil {
				okCount.Add(1)
				return
			}
			var ferr *FSError
			if errors.As(werr, &ferr) && ferr.Code == "FS_CONFLICT" {
				conflictCount.Add(1)
			} else {
				t.Errorf("unexpected symlink-alias error: %v", werr)
			}
		}(i == 1)
	}
	close(start3)
	wg.Wait()
	if okCount.Load() != 1 || conflictCount.Load() != 1 {
		t.Fatalf("symlink-alias CAS: expected 1 success and 1 FS_CONFLICT, got ok=%d conflict=%d", okCount.Load(), conflictCount.Load())
	}
	if lfi, lerr := os.Lstat(aliasPath); lerr != nil || lfi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("alias must remain a symlink after write, got fi=%v err=%v", lfi, lerr)
	}
}

func TestIssue7CrossProcessAbstractUDSLockCoordination(t *testing.T) {
	if runtime.GOOS != "linux" {
		return
	}
	dir := t.TempDir()
	filePath := filepath.Join(dir, "shared.txt")
	if err := os.WriteFile(filePath, []byte("v0\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	target, err := Resolve(filePath, dir)
	if err != nil {
		t.Fatal(err)
	}
	info, err := Stat(target)
	if err != nil || info == nil {
		t.Fatalf("Stat failed: info=%v err=%v", info, err)
	}
	lockKey, err := targetLockKey(canonicalLockKey(target.TargetKey))
	if err != nil {
		t.Fatal(err)
	}

	// Simulate an external Node fsops.host.mjs holding the shared Linux abstract UDS lock.
	ln, err := net.Listen("unix", "@agent-studio-fsops-lock:"+lockKey)
	if err != nil {
		t.Fatalf("failed to bind external abstract UDS lock: %v", err)
	}
	defer func() { _ = ln.Close() }()

	done := make(chan error, 1)
	go func() {
		_, werr := WriteBytesBase64(target, base64.StdEncoding.EncodeToString([]byte("go-stale\n")), true, nil, info.Version)
		done <- werr
	}()

	select {
	case werr := <-done:
		t.Fatalf("Go write must block while external UDS lock is held, returned early: %v", werr)
	case <-time.After(150 * time.Millisecond):
	}

	// External holder commits its write (advancing mtime/version) and releases the UDS lock.
	if err := os.WriteFile(filePath, []byte("node-winner\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	bumped := time.Now().Add(10 * time.Millisecond)
	_ = os.Chtimes(filePath, bumped, bumped)
	_ = ln.Close()

	werr := <-done
	var fe *FSError
	if !errors.As(werr, &fe) || fe.Code != "FS_CONFLICT" {
		t.Fatalf("expected FS_CONFLICT after external holder committed, got %v", werr)
	}
	got, err := os.ReadFile(filePath)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "node-winner\n" {
		t.Fatalf("external holder content must be preserved, got %q", string(got))
	}

	// Lock wait timeout returns FS_CONFLICT without bypassing the live lock.
	t.Setenv("AGENT_STUDIO_FSOPS_LOCK_WAIT_MS", "120")
	ln2, err := net.Listen("unix", "@agent-studio-fsops-lock:"+lockKey)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln2.Close() }()
	info2, err := Stat(target)
	if err != nil || info2 == nil {
		t.Fatal(err)
	}
	_, werr = WriteText(target, "timeout-write\n", &WriteIntent{Kind: "replaceIfVersion", Version: info2.Version})
	if !errors.As(werr, &fe) || fe.Code != "FS_CONFLICT" {
		t.Fatalf("expected FS_CONFLICT on lock wait timeout, got %v", werr)
	}
}

func TestIssue10SearchRootFailureAndSubdirIncomplete(t *testing.T) {
	dir := t.TempDir()
	// Passing a regular file as search root fails os.ReadDir on root -> must return typed error, never empty success.
	notADir := filepath.Join(dir, "plain.txt")
	if err := os.WriteFile(notADir, []byte("hi"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := SearchNames(notADir, "hi", nil, nil, 50, 1000); err == nil {
		t.Fatal("expected typed error when search root cannot be listed")
	}

	if os.Geteuid() != 0 {
		// Unreadable search root -> typed FS_PERMISSION_DENIED.
		lockedRoot := filepath.Join(dir, "locked-root")
		if err := os.Mkdir(lockedRoot, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(lockedRoot, 0o000); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.Chmod(lockedRoot, 0o755) }()

		_, err := SearchNames(lockedRoot, "x", nil, nil, 50, 1000)
		var fe *FSError
		if !errors.As(err, &fe) || fe.Code != "FS_PERMISSION_DENIED" {
			t.Fatalf("expected FS_PERMISSION_DENIED on unreadable root, got %v", err)
		}

		// Readable root with one readable dir and one unreadable subdir -> degrades with Incomplete=true, SkippedDirs=1.
		ws := filepath.Join(dir, "ws")
		goodSub := filepath.Join(ws, "good")
		badSub := filepath.Join(ws, "secret")
		if err := os.MkdirAll(goodSub, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(badSub, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(goodSub, "match.txt"), []byte("ok"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(badSub, "match-hidden.txt"), []byte("no"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(badSub, 0o000); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.Chmod(badSub, 0o755) }()

		res, err := SearchNames(ws, "match", nil, nil, 50, 1000)
		if err != nil {
			t.Fatalf("degradable subdir error should not fail whole search: %v", err)
		}
		if len(res.Matches) != 1 || res.Matches[0] != "good/match.txt" {
			t.Fatalf("expected good/match.txt, got %+v", res.Matches)
		}
		if !res.Incomplete || res.SkippedDirs != 1 {
			t.Fatalf("expected Incomplete=true SkippedDirs=1, got %+v", res)
		}
	}
}

func TestIssue11UploadOverwritePreservesFilePermissions(t *testing.T) {
	dir := t.TempDir()
	mgr := NewUploadManager()

	cases := []struct {
		name string
		mode os.FileMode
	}{
		{"script.sh", 0o755},
		{"private.key", 0o600},
		{"group.cfg", 0o640},
	}
	for _, tc := range cases {
		dst := filepath.Join(dir, tc.name)
		if err := os.WriteFile(dst, []byte("old"), tc.mode); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(dst, tc.mode); err != nil {
			t.Fatal(err)
		}
		payload := []byte("updated-content")
		id, err := mgr.Begin("conn-1", dir, "", tc.name, int64(len(payload)), 1024*1024, true)
		if err != nil {
			t.Fatalf("Begin(%s) failed: %v", tc.name, err)
		}
		if _, err := mgr.WriteChunk(id, 0, base64.StdEncoding.EncodeToString(payload)); err != nil {
			t.Fatalf("WriteChunk(%s) failed: %v", tc.name, err)
		}
		if _, err := mgr.Commit(id); err != nil {
			t.Fatalf("Commit(%s) failed: %v", tc.name, err)
		}
		fi, err := os.Stat(dst)
		if err != nil {
			t.Fatal(err)
		}
		if got := fi.Mode().Perm(); got != tc.mode {
			t.Fatalf("%s: expected preserved mode %04o, got %04o", tc.name, tc.mode, got)
		}
	}

	// New file obeys safe default mode masked by process umask (never world-writable).
	newPayload := []byte("brand-new")
	id, err := mgr.Begin("conn-1", dir, "", "fresh.txt", int64(len(newPayload)), 1024*1024, false)
	if err != nil {
		t.Fatalf("Begin(fresh) failed: %v", err)
	}
	if _, err := mgr.WriteChunk(id, 0, base64.StdEncoding.EncodeToString(newPayload)); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.Commit(id); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(filepath.Join(dir, "fresh.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if got, want := fi.Mode().Perm(), defaultNewFileMode(); got != want {
		t.Fatalf("fresh.txt: expected mode %04o, got %04o", want, got)
	}
}

func TestIssue20MoveFileStaleVersionDoesNotCreateDestinationDirs(t *testing.T) {
	dir := t.TempDir()
	srcPath := filepath.Join(dir, "src.txt")
	if err := os.WriteFile(srcPath, []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	srcTarget, err := Resolve(srcPath, dir)
	if err != nil {
		t.Fatal(err)
	}
	staleInfo, err := Stat(srcTarget)
	if err != nil || staleInfo == nil {
		t.Fatalf("Stat v1 failed: info=%v err=%v", staleInfo, err)
	}
	// Advance source file so staleInfo.Version is already expired.
	w2, err := WriteText(srcTarget, "v2\n", &WriteIntent{Kind: "replaceIfVersion", Version: staleInfo.Version})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Stale expectedSrcVersion moving into nonexistent nested destination -> FS_CONFLICT,
	//    source content unchanged and destination directory tree must NOT be created.
	newRoot := filepath.Join(dir, "never-created")
	dstTarget, err := Resolve(filepath.Join(newRoot, "deep", "dst.txt"), dir)
	if err != nil {
		t.Fatal(err)
	}
	_, err = MoveFile(srcTarget, dstTarget, staleInfo.Version, nil)
	var fe *FSError
	if !errors.As(err, &fe) || fe.Code != "FS_CONFLICT" {
		t.Fatalf("expected FS_CONFLICT on stale expectedSrcVersion, got %v", err)
	}
	if _, serr := os.Stat(newRoot); !errors.Is(serr, os.ErrNotExist) {
		t.Fatalf("destination parent dir must not be created on source conflict, stat err=%v", serr)
	}
	gotSrc, err := os.ReadFile(srcPath)
	if err != nil || string(gotSrc) != "v2\n" {
		t.Fatalf("source must remain untouched with v2, got %q err=%v", string(gotSrc), err)
	}

	// 2. replaceIfVersion targeting nonexistent nested destination -> FS_NOT_FOUND, zero dirs created.
	_, err = MoveFile(srcTarget, dstTarget, w2.Version, &WriteIntent{Kind: "replaceIfVersion", Version: "fake"})
	if !errors.As(err, &fe) || fe.Code != "FS_NOT_FOUND" {
		t.Fatalf("expected FS_NOT_FOUND on missing replaceIfVersion destination, got %v", err)
	}
	if _, serr := os.Stat(newRoot); !errors.Is(serr, os.ErrNotExist) {
		t.Fatalf("destination parent dir must not be created on replaceIfVersion miss, stat err=%v", serr)
	}

	// 3. Valid move with current expectedSrcVersion into brand-new nested directory succeeds.
	moved, err := MoveFile(srcTarget, dstTarget, w2.Version, nil)
	if err != nil {
		t.Fatalf("valid MoveFile into new nested dir failed: %v", err)
	}
	if !moved.SourceDeleted || moved.Destination.Operation != "create" || moved.Destination.After != "v2\n" {
		t.Fatalf("unexpected MoveResult: %+v", moved)
	}
	if _, serr := os.Stat(srcPath); !errors.Is(serr, os.ErrNotExist) {
		t.Fatalf("source must be deleted after valid move, stat err=%v", serr)
	}
	gotDst, err := os.ReadFile(dstTarget.TargetKey)
	if err != nil || string(gotDst) != "v2\n" {
		t.Fatalf("destination content mismatch: %q err=%v", string(gotDst), err)
	}
}
