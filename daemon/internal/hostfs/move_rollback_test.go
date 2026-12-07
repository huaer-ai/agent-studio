package hostfs

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestIssue21MoveFileRollbackPreservesReusedRegularFile(t *testing.T) {
	dir := t.TempDir()
	srcPath := filepath.Join(dir, "src.txt")
	if err := os.WriteFile(srcPath, []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	srcTarget, err := Resolve(srcPath, dir)
	if err != nil {
		t.Fatal(err)
	}
	infoV1, err := Stat(srcTarget)
	if err != nil || infoV1 == nil {
		t.Fatalf("Stat v1 failed: info=%v err=%v", infoV1, err)
	}

	parent := filepath.Join(dir, "reuse-parent")
	sub := filepath.Join(parent, "sub")
	aside := filepath.Join(dir, "moved-aside")
	dstTarget, err := Resolve(filepath.Join(sub, "dst.txt"), dir)
	if err != nil {
		t.Fatal(err)
	}

	afterMovePrepareHook = func() {
		// 1. Concurrent writer advances src.txt so MoveFile fails post-creation with FS_CONFLICT.
		if _, werr := WriteText(srcTarget, "v2\n", &WriteIntent{Kind: "replaceIfVersion", Version: infoV1.Version}); werr != nil {
			t.Errorf("concurrent src update failed: %v", werr)
		}
		// 2. Concurrent task moves created dir aside and places a regular file at the exact same path.
		if rerr := os.Rename(sub, aside); rerr != nil {
			t.Errorf("rename sub aside failed: %v", rerr)
		}
		if werr := os.WriteFile(sub, []byte("later-writer-data\n"), 0o644); werr != nil {
			t.Errorf("create replacement regular file failed: %v", werr)
		}
	}
	t.Cleanup(func() { afterMovePrepareHook = nil })

	_, err = MoveFile(srcTarget, dstTarget, infoV1.Version, nil)
	var fe *FSError
	if !errors.As(err, &fe) || fe.Code != "FS_CONFLICT" {
		t.Fatalf("expected FS_CONFLICT after concurrent src update, got %v", err)
	}
	gotFile, err := os.ReadFile(sub)
	if err != nil || string(gotFile) != "later-writer-data\n" {
		t.Fatalf("rollback must preserve later regular file at %s, got %q err=%v", sub, string(gotFile), err)
	}
	gotSrc, err := os.ReadFile(srcPath)
	if err != nil || string(gotSrc) != "v2\n" {
		t.Fatalf("source file must keep v2, got %q err=%v", string(gotSrc), err)
	}
}

func TestIssue21MoveFileRollbackPreservesSymlinkAndReplacedDirAndCleansOwnEmptyDirs(t *testing.T) {
	dir := t.TempDir()
	srcPath := filepath.Join(dir, "src.txt")
	if err := os.WriteFile(srcPath, []byte("seed\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	srcTarget, err := Resolve(srcPath, dir)
	if err != nil {
		t.Fatal(err)
	}

	// Subcase A: Created dir moved aside and replaced with a symlink to another empty dir -> both preserved.
	otherEmpty := filepath.Join(dir, "other-empty")
	if err := os.Mkdir(otherEmpty, 0o755); err != nil {
		t.Fatal(err)
	}
	infoA, err := Stat(srcTarget)
	if err != nil || infoA == nil {
		t.Fatal(err)
	}
	symSub := filepath.Join(dir, "sym-parent", "sub")
	dstA, err := Resolve(filepath.Join(symSub, "dst.txt"), dir)
	if err != nil {
		t.Fatal(err)
	}
	afterMovePrepareHook = func() {
		if _, werr := WriteText(srcTarget, "after-A\n", &WriteIntent{Kind: "replaceIfVersion", Version: infoA.Version}); werr != nil {
			t.Errorf("src update A failed: %v", werr)
		}
		if rerr := os.Rename(symSub, filepath.Join(dir, "sym-aside")); rerr != nil {
			t.Errorf("rename symSub failed: %v", rerr)
		}
		if serr := os.Symlink(otherEmpty, symSub); serr != nil {
			t.Errorf("symlink symSub failed: %v", serr)
		}
	}
	_, err = MoveFile(srcTarget, dstA, infoA.Version, nil)
	afterMovePrepareHook = nil
	var fe *FSError
	if !errors.As(err, &fe) || fe.Code != "FS_CONFLICT" {
		t.Fatalf("subcase A: expected FS_CONFLICT, got %v", err)
	}
	if lfi, lerr := os.Lstat(symSub); lerr != nil || lfi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("subcase A: symlink must be preserved, got fi=%v err=%v", lfi, lerr)
	}
	if fi, serr := os.Stat(otherEmpty); serr != nil || !fi.IsDir() {
		t.Fatalf("subcase A: symlink target dir must be preserved, got fi=%v err=%v", fi, serr)
	}

	// Subcase B: Created dir moved aside and replaced with a brand-new empty directory D2 (different inode) -> D2 preserved.
	infoB, err := Stat(srcTarget)
	if err != nil || infoB == nil {
		t.Fatal(err)
	}
	dirSub := filepath.Join(dir, "dir-parent", "sub")
	dstB, err := Resolve(filepath.Join(dirSub, "dst.txt"), dir)
	if err != nil {
		t.Fatal(err)
	}
	var newIno uint64
	afterMovePrepareHook = func() {
		if _, werr := WriteText(srcTarget, "after-B\n", &WriteIntent{Kind: "replaceIfVersion", Version: infoB.Version}); werr != nil {
			t.Errorf("src update B failed: %v", werr)
		}
		if rerr := os.Rename(dirSub, filepath.Join(dir, "dir-aside")); rerr != nil {
			t.Errorf("rename dirSub failed: %v", rerr)
		}
		if merr := os.Mkdir(dirSub, 0o755); merr != nil {
			t.Errorf("mkdir D2 failed: %v", merr)
		}
		if fi, lerr := os.Lstat(dirSub); lerr == nil {
			if st, ok := fi.Sys().(*syscall.Stat_t); ok && st != nil {
				newIno = uint64(st.Ino)
			}
		}
	}
	_, err = MoveFile(srcTarget, dstB, infoB.Version, nil)
	afterMovePrepareHook = nil
	if !errors.As(err, &fe) || fe.Code != "FS_CONFLICT" {
		t.Fatalf("subcase B: expected FS_CONFLICT, got %v", err)
	}
	fiB, err := os.Lstat(dirSub)
	if err != nil || !fiB.IsDir() {
		t.Fatalf("subcase B: replacement empty dir D2 must be preserved, fi=%v err=%v", fiB, err)
	}
	if st, ok := fiB.Sys().(*syscall.Stat_t); !ok || st == nil || uint64(st.Ino) != newIno {
		t.Fatalf("subcase B: replacement dir inode mismatch, want %d got %+v", newIno, fiB.Sys())
	}

	// Subcase C: Untouched empty directories ARE rolled back cleanly when concurrent src conflict aborts MoveFile.
	infoC, err := Stat(srcTarget)
	if err != nil || infoC == nil {
		t.Fatal(err)
	}
	cleanParent := filepath.Join(dir, "clean-parent")
	dstC, err := Resolve(filepath.Join(cleanParent, "sub", "dst.txt"), dir)
	if err != nil {
		t.Fatal(err)
	}
	afterMovePrepareHook = func() {
		if _, werr := WriteText(srcTarget, "after-C\n", &WriteIntent{Kind: "replaceIfVersion", Version: infoC.Version}); werr != nil {
			t.Errorf("src update C failed: %v", werr)
		}
	}
	_, err = MoveFile(srcTarget, dstC, infoC.Version, nil)
	afterMovePrepareHook = nil
	if !errors.As(err, &fe) || fe.Code != "FS_CONFLICT" {
		t.Fatalf("subcase C: expected FS_CONFLICT, got %v", err)
	}
	if _, serr := os.Stat(cleanParent); !errors.Is(serr, os.ErrNotExist) {
		t.Fatalf("subcase C: untouched empty dirs must be rolled back, stat err=%v", serr)
	}
}
