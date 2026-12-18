package hostfs

import (
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestR3BareHostWriteRejectsDanglingSymlink(t *testing.T) {
	dir := t.TempDir()
	linkPath := filepath.Join(dir, "dangling.txt")
	if err := os.Symlink(filepath.Join(dir, "nonexistent-target.txt"), linkPath); err != nil {
		t.Fatal(err)
	}
	target := Target{TargetKey: linkPath, DisplayPath: linkPath}

	// createIfAbsent -> FS_ALREADY_EXISTS
	if _, err := WriteText(target, "data", &WriteIntent{Kind: "createIfAbsent"}); err == nil {
		t.Fatal("expected FS_ALREADY_EXISTS for createIfAbsent on dangling symlink")
	} else {
		var fe *FSError
		if !errors.As(err, &fe) || fe.Code != "FS_ALREADY_EXISTS" {
			t.Fatalf("expected FS_ALREADY_EXISTS, got: %v", err)
		}
	}
	// Plain write -> FS_PERMISSION_DENIED
	if _, err := WriteText(target, "data", nil); err == nil {
		t.Fatal("expected FS_PERMISSION_DENIED for plain WriteText on dangling symlink")
	} else {
		var fe *FSError
		if !errors.As(err, &fe) || fe.Code != "FS_PERMISSION_DENIED" {
			t.Fatalf("expected FS_PERMISSION_DENIED, got: %v", err)
		}
	}
	// WriteBytesBase64 overwrite=true -> FS_PERMISSION_DENIED
	if _, err := WriteBytesBase64(target, base64.StdEncoding.EncodeToString([]byte("abc")), true, nil, ""); err == nil {
		t.Fatal("expected FS_PERMISSION_DENIED for WriteBytesBase64 on dangling symlink")
	} else {
		var fe *FSError
		if !errors.As(err, &fe) || fe.Code != "FS_PERMISSION_DENIED" {
			t.Fatalf("expected FS_PERMISSION_DENIED, got: %v", err)
		}
	}
	// Symlink itself must remain intact and target must not be created.
	if fi, err := os.Lstat(linkPath); err != nil || fi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("dangling symlink was modified: fi=%v err=%v", fi, err)
	}
	if _, err := os.Lstat(filepath.Join(dir, "nonexistent-target.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("dangling symlink target must not have been created: %v", err)
	}
}

func TestR3BareHostAtomicWriteNoReplaceAndMtimeBump(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "existing.txt")
	if err := os.WriteFile(p, []byte("original"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := atomicWriteFile(p, []byte("clobber"), 0o644, time.Time{}, true); err == nil {
		t.Fatal("expected FS_ALREADY_EXISTS when atomicWriteFile called with noReplace=true on existing file")
	} else {
		var fe *FSError
		if !errors.As(err, &fe) || fe.Code != "FS_ALREADY_EXISTS" {
			t.Fatalf("expected FS_ALREADY_EXISTS, got: %v", err)
		}
	}
	if got, _ := os.ReadFile(p); string(got) != "original" {
		t.Fatalf("existing file was modified on noReplace=true: %q", string(got))
	}

	// Pre-rename mtime bump guarantees strictly monotonic mtime & returned FileInfo matches disk inode.
	future := time.Now().Add(2 * time.Second).Truncate(time.Millisecond)
	fi, err := atomicWriteFile(p, []byte("updated"), 0o644, future, false)
	if err != nil {
		t.Fatalf("atomicWriteFile replace failed: %v", err)
	}
	if !fi.ModTime().After(future) {
		t.Fatalf("expected pre-rename bumped mtime after %v, got %v", future, fi.ModTime())
	}
	diskFI, err := os.Stat(p)
	if err != nil || !os.SameFile(fi, diskFI) || diskFI.ModTime().UnixNano() != fi.ModTime().UnixNano() {
		t.Fatalf("returned FileInfo must match renamed file inode & mtime: returned=%v disk=%v err=%v", fi.ModTime(), diskFI.ModTime(), err)
	}
}

func TestR3BareHostRenamePathNoClobberAtomic(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "src.txt")
	dst := filepath.Join(dir, "dst.txt")
	dangling := filepath.Join(dir, "dangling-dst.txt")
	fresh := filepath.Join(dir, "fresh.txt")
	if err := os.WriteFile(src, []byte("src-data"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dst, []byte("dst-data"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(dir, "missing"), dangling); err != nil {
		t.Fatal(err)
	}

	for _, existing := range []string{dst, dangling} {
		if err := RenamePath(src, existing, true); err == nil {
			t.Fatalf("expected FS_ALREADY_EXISTS for RenamePath(noClobber=true) onto %s", existing)
		} else {
			var fe *FSError
			if !errors.As(err, &fe) || fe.Code != "FS_ALREADY_EXISTS" {
				t.Fatalf("expected FS_ALREADY_EXISTS for %s, got: %v", existing, err)
			}
		}
	}
	if err := RenamePath(src, fresh, true); err != nil {
		t.Fatalf("RenamePath(noClobber=true) to absent destination failed: %v", err)
	}
	if got, _ := os.ReadFile(fresh); string(got) != "src-data" {
		t.Fatalf("expected renamed content src-data, got %q", string(got))
	}
}

func TestR3VersionOfPathUsesOpenedFileMetadataAndHashTogether(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "ver.txt")
	if err := os.WriteFile(p, []byte("v1"), 0o644); err != nil {
		t.Fatal(err)
	}
	staleFI, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	// Replace p with a new inode & content after staleFI was captured.
	tmp := filepath.Join(dir, "ver.tmp")
	if err := os.WriteFile(tmp, []byte("version-two-content"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, p); err != nil {
		t.Fatal(err)
	}
	curFI, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}

	got := versionOfPath(p, staleFI)
	want := versionOfBytes(curFI, []byte("version-two-content"))
	if got != want {
		t.Fatalf("versionOfPath mixed stale pre-open metadata with post-open hash: got %q, want %q", got, want)
	}
}

func TestR3UploadWriteChunkUsesWriteAtAndTruncatesOnError(t *testing.T) {
	dir := t.TempDir()
	um := NewUploadManager()
	id, err := um.Begin("conn-r3", dir, "", "out.bin", 10, 1024, true)
	if err != nil {
		t.Fatalf("Begin failed: %v", err)
	}
	n, err := um.WriteChunk(id, 0, base64.StdEncoding.EncodeToString([]byte("hello")))
	if err != nil || n != 5 {
		t.Fatalf("first WriteChunk failed: n=%d err=%v", n, err)
	}

	// Simulate an OS seek cursor drift on the underlying fd: WriteAt must still write cleanly at offset 5!
	um.mu.Lock()
	up := um.uploads[id]
	um.mu.Unlock()
	up.mu.Lock()
	if _, err := up.file.Seek(0, 0); err != nil {
		up.mu.Unlock()
		t.Fatal(err)
	}
	// Also simulate a read-only fd swap to verify failed WriteChunk returns error and leaves written unchanged.
	roFile, err := os.Open(filepath.Join(dir, up.tmpBase))
	if err != nil {
		up.mu.Unlock()
		t.Fatal(err)
	}
	realFile := up.file
	up.file = roFile
	up.mu.Unlock()

	if _, err := um.WriteChunk(id, 5, base64.StdEncoding.EncodeToString([]byte("world"))); err == nil {
		_ = roFile.Close()
		t.Fatal("expected WriteChunk error on read-only file descriptor")
	}

	// Restore writable fd and retry chunk at offset 5; final committed file must be exact "helloworld".
	up.mu.Lock()
	_ = roFile.Close()
	up.file = realFile
	up.mu.Unlock()

	n, err = um.WriteChunk(id, 5, base64.StdEncoding.EncodeToString([]byte("world")))
	if err != nil || n != 10 {
		t.Fatalf("retry WriteChunk failed: n=%d err=%v", n, err)
	}
	total, err := um.Commit(id)
	if err != nil || total != 10 {
		t.Fatalf("Commit failed: total=%d err=%v", total, err)
	}
	got, err := os.ReadFile(filepath.Join(dir, "out.bin"))
	if err != nil || string(got) != "helloworld" {
		t.Fatalf("expected exact committed bytes helloworld, got %q err=%v", string(got), err)
	}
}
