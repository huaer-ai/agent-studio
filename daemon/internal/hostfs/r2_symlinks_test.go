package hostfs

import (
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestR2InternalAbsoluteDirSymlinkOpsAndDanglingGuard(t *testing.T) {
	root := t.TempDir()
	realDir := filepath.Join(root, "realdir")
	if err := os.MkdirAll(realDir, 0o755); err != nil {
		t.Fatal(err)
	}
	absLink := filepath.Join(root, "absdir")
	if err := os.Symlink(realDir, absLink); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(realDir, "a.txt"), []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(realDir, "does-not-exist"), filepath.Join(realDir, "dangling")); err != nil {
		t.Fatal(err)
	}

	// 1. LstatConfined succeeds across internal absolute directory symlink.
	info, err := LstatConfined(root, "absdir/a.txt", root)
	if err != nil || info == nil || info.Type != "file" {
		t.Fatalf("LstatConfined(absdir/a.txt) = (%+v, %v), want file", info, err)
	}
	missingInfo, err := LstatConfined(root, "absdir/missing.txt", root)
	if err != nil || missingInfo != nil {
		t.Fatalf("LstatConfined(absdir/missing.txt) = (%+v, %v), want (nil, nil)", missingInfo, err)
	}

	// 2. Dangling symlink under internal absolute dir symlink MUST be rejected by all write entry points.
	dangTarget := Target{TargetKey: filepath.Join(root, "absdir/dangling")}
	var fe *FSError
	if _, err := WriteTextConfined(root, dangTarget, "boom", nil); !errors.As(err, &fe) || fe.Code != "FS_PERMISSION_DENIED" {
		t.Fatalf("WriteTextConfined through dangling symlink under absdir = %v, want FS_PERMISSION_DENIED", err)
	}
	if _, err := WriteBytesConfined(root, dangTarget, base64.StdEncoding.EncodeToString([]byte("boom")), true, nil, ""); !errors.As(err, &fe) || fe.Code != "FS_PERMISSION_DENIED" {
		t.Fatalf("WriteBytesConfined through dangling symlink under absdir = %v, want FS_PERMISSION_DENIED", err)
	}
	if _, err := WorkspaceWrite(root, "absdir/dangling", base64.StdEncoding.EncodeToString([]byte("boom")), 1024, nil, "", true); !errors.As(err, &fe) || fe.Code != "FS_PERMISSION_DENIED" {
		t.Fatalf("WorkspaceWrite through dangling symlink under absdir = %v, want FS_PERMISSION_DENIED", err)
	}

	// 3. WriteBytesConfined(overwrite=false) and WorkspaceWrite succeed for new file under absdir, then reject overwrite=false.
	newTarget := Target{TargetKey: filepath.Join(root, "absdir/new.txt")}
	if _, err := WriteBytesConfined(root, newTarget, base64.StdEncoding.EncodeToString([]byte("v1")), false, nil, ""); err != nil {
		t.Fatalf("WriteBytesConfined(overwrite=false) under absdir failed: %v", err)
	}
	if _, err := WriteBytesConfined(root, newTarget, base64.StdEncoding.EncodeToString([]byte("v2")), false, nil, ""); !errors.As(err, &fe) || fe.Code != "FS_ALREADY_EXISTS" {
		t.Fatalf("WriteBytesConfined(overwrite=false) on existing file = %v, want FS_ALREADY_EXISTS", err)
	}
	if _, err := WorkspaceWrite(root, "absdir/ws.txt", base64.StdEncoding.EncodeToString([]byte("ws")), 1024, nil, "", true); err != nil {
		t.Fatalf("WorkspaceWrite under absdir failed: %v", err)
	}

	// 4. MkdirConfined(exclusive=true) succeeds under absdir and rejects duplicate.
	if err := MkdirConfined(root, "absdir/sub", true); err != nil {
		t.Fatalf("MkdirConfined(exclusive=true) under absdir failed: %v", err)
	}
	if err := MkdirConfined(root, "absdir/sub", true); !errors.As(err, &fe) || fe.Code != "FS_ALREADY_EXISTS" {
		t.Fatalf("duplicate MkdirConfined(exclusive=true) = %v, want FS_ALREADY_EXISTS", err)
	}

	// 5. MoveFileConfined from absdir deletes source cleanly (SourceDeleted: true).
	mvRes, err := MoveFileConfined(root, Target{TargetKey: filepath.Join(root, "absdir/a.txt")}, Target{TargetKey: filepath.Join(root, "absdir/b.txt")}, "", nil)
	if err != nil || !mvRes.SourceDeleted {
		t.Fatalf("MoveFileConfined under absdir = (%+v, %v), want SourceDeleted=true", mvRes, err)
	}
	if _, err := os.Stat(filepath.Join(realDir, "a.txt")); !os.IsNotExist(err) {
		t.Fatalf("source a.txt still exists after move: %v", err)
	}

	// 6. DeleteFileConfined and RemoveConfined (recursive & non-recursive) work under absdir.
	if _, err := DeleteFileConfined(root, Target{TargetKey: filepath.Join(root, "absdir/b.txt")}, ""); err != nil {
		t.Fatalf("DeleteFileConfined under absdir failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(realDir, "sub", "child.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := RemoveConfined(root, "absdir/sub", true); err != nil {
		t.Fatalf("RemoveConfined(recursive=true) under absdir failed: %v", err)
	}
	if err := RemoveConfined(root, "absdir/ws.txt", false); err != nil {
		t.Fatalf("RemoveConfined(recursive=false) under absdir failed: %v", err)
	}
}

func TestR2WorkspaceStatResolvesIntermediateRelativeDirSymlink(t *testing.T) {
	root := t.TempDir()
	realDir := filepath.Join(root, "real")
	if err := os.MkdirAll(realDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(realDir, "file.txt"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("real", filepath.Join(root, "rel-link")); err != nil {
		t.Fatal(err)
	}
	w, _, err := openWorkspace(root, ".", true)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = w.Close() }()

	resolved, fi, err := w.stat("rel-link/file.txt")
	if err != nil {
		t.Fatalf("w.stat(rel-link/file.txt) failed: %v", err)
	}
	if resolved != "real/file.txt" || fi.Size() != 2 {
		t.Fatalf("w.stat(rel-link/file.txt) = (%q, size=%d), want (real/file.txt, 2)", resolved, fi.Size())
	}
}
