package hostfs

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"testing"
)

func TestIssue21MoveFileConcurrentSrcConflictNeverCreatesDestinationDir(t *testing.T) {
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
	neverDir := filepath.Join(dir, "never-created")
	dstTarget, err := Resolve(filepath.Join(neverDir, "sub", "dst.txt"), dir)
	if err != nil {
		t.Fatal(err)
	}

	// Hold src lock while MoveFile starts, update src to v2, then release:
	// MoveFile must fail with FS_CONFLICT BEFORE calling MkdirAll.
	unlockSrc, err := lockPath(srcPath)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, merr := MoveFile(srcTarget, dstTarget, infoV1.Version, nil)
		done <- merr
	}()
	if _, err := writeTextLocked(srcPath, "v2\n", &WriteIntent{Kind: "replaceIfVersion", Version: infoV1.Version}); err != nil {
		unlockSrc()
		t.Fatal(err)
	}
	unlockSrc()

	err = <-done
	var fe *FSError
	if !errors.As(err, &fe) || fe.Code != "FS_CONFLICT" {
		t.Fatalf("expected FS_CONFLICT after concurrent src update, got %v", err)
	}
	if _, serr := os.Stat(neverDir); !errors.Is(serr, os.ErrNotExist) {
		t.Fatalf("destination dir must not be created when src version fails under lock, stat err=%v", serr)
	}
	gotSrc, err := os.ReadFile(srcPath)
	if err != nil || string(gotSrc) != "v2\n" {
		t.Fatalf("source file must keep v2, got %q err=%v", string(gotSrc), err)
	}
}

func TestIssue21MoveFileFailureAfterCreatePreservesReusedFileSymlinkAndEmptyDir(t *testing.T) {
	dir := t.TempDir()
	srcPath := filepath.Join(dir, "src.txt")
	if err := os.WriteFile(srcPath, []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	srcTarget, err := Resolve(srcPath, dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { afterMoveCreateDirHook = nil })

	// 1. After MkdirAll, concurrent task moves created dir aside and puts a regular file at the same path.
	info1, err := Stat(srcTarget)
	if err != nil || info1 == nil {
		t.Fatal(err)
	}
	fileSub := filepath.Join(dir, "reuse-file", "sub")
	dstFile, err := Resolve(filepath.Join(fileSub, "dst.txt"), dir)
	if err != nil {
		t.Fatal(err)
	}
	afterMoveCreateDirHook = func() {
		if rerr := os.Rename(fileSub, filepath.Join(dir, "file-aside")); rerr != nil {
			t.Errorf("rename fileSub failed: %v", rerr)
		}
		if werr := os.WriteFile(fileSub, []byte("later-writer-data\n"), 0o644); werr != nil {
			t.Errorf("write replacement file failed: %v", werr)
		}
	}
	if _, err := MoveFile(srcTarget, dstFile, info1.Version, nil); err == nil {
		t.Fatal("expected MoveFile to fail when destination dir was replaced by a regular file")
	}
	afterMoveCreateDirHook = nil
	gotFile, err := os.ReadFile(fileSub)
	if err != nil || string(gotFile) != "later-writer-data\n" {
		t.Fatalf("replacement regular file must be preserved, got %q err=%v", string(gotFile), err)
	}
	if gotSrc, err := os.ReadFile(srcPath); err != nil || string(gotSrc) != "v1\n" {
		t.Fatalf("source must remain intact after failed move, got %q err=%v", string(gotSrc), err)
	}

	// 2. After MkdirAll, concurrent task replaces created dir with a symlink to another dir containing
	//    an existing dst.txt (triggering createIfAbsent failure) -> symlink & target preserved.
	otherDir := filepath.Join(dir, "other-dir")
	if err := os.Mkdir(otherDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(otherDir, "dst.txt"), []byte("existing-other\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	symSub := filepath.Join(dir, "reuse-sym", "sub")
	dstSym, err := Resolve(filepath.Join(symSub, "dst.txt"), dir)
	if err != nil {
		t.Fatal(err)
	}
	afterMoveCreateDirHook = func() {
		if rerr := os.Rename(symSub, filepath.Join(dir, "sym-aside")); rerr != nil {
			t.Errorf("rename symSub failed: %v", rerr)
		}
		if serr := os.Symlink(otherDir, symSub); serr != nil {
			t.Errorf("symlink symSub failed: %v", serr)
		}
	}
	_, err = MoveFile(srcTarget, dstSym, info1.Version, &WriteIntent{Kind: "createIfAbsent"})
	afterMoveCreateDirHook = nil
	var fe *FSError
	if !errors.As(err, &fe) || fe.Code != "FS_ALREADY_EXISTS" {
		t.Fatalf("expected FS_ALREADY_EXISTS on symlinked existing dst, got %v", err)
	}
	if lfi, lerr := os.Lstat(symSub); lerr != nil || lfi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("replacement symlink must be preserved, fi=%v err=%v", lfi, lerr)
	}
	if gotOther, err := os.ReadFile(filepath.Join(otherDir, "dst.txt")); err != nil || string(gotOther) != "existing-other\n" {
		t.Fatalf("symlink target content must be preserved, got %q err=%v", string(gotOther), err)
	}

	// 3. After MkdirAll, concurrent task replaces created dir with a brand-new EMPTY directory D2 (new inode)
	//    and an external process holds the UDS lock on D2/dst.txt so MoveFile fails with FS_CONFLICT -> D2 MUST be preserved!
	if runtime.GOOS == "linux" {
		dirSub := filepath.Join(dir, "reuse-empty-dir", "sub")
		dstName := "dst.txt"
		var newIno uint64
		var extLn net.Listener
		afterMoveCreateDirHook = func() {
			if rerr := os.Rename(dirSub, filepath.Join(dir, "dir-aside")); rerr != nil {
				t.Errorf("rename dirSub failed: %v", rerr)
				return
			}
			if merr := os.Mkdir(dirSub, 0o755); merr != nil {
				t.Errorf("mkdir D2 failed: %v", merr)
				return
			}
			if fi, lerr := os.Lstat(dirSub); lerr == nil {
				if st, ok := fi.Sys().(*syscall.Stat_t); ok && st != nil {
					newIno = uint64(st.Ino)
				}
			}
			dk, kerr := targetLockKey(filepath.Join(dirSub, dstName))
			if kerr != nil {
				t.Errorf("targetLockKey on D2 failed: %v", kerr)
				return
			}
			var lerr error
			extLn, lerr = net.Listen("unix", "@agent-studio-fsops-lock:"+dk)
			if lerr != nil {
				t.Errorf("bind external UDS lock on D2 failed: %v", lerr)
			}
		}
		t.Setenv("AGENT_STUDIO_FSOPS_LOCK_WAIT_MS", "120")
		dstEmpty, err := Resolve(filepath.Join(dirSub, dstName), dir)
		if err != nil {
			t.Fatal(err)
		}
		_, err = MoveFile(srcTarget, dstEmpty, info1.Version, nil)
		afterMoveCreateDirHook = nil
		if extLn != nil {
			_ = extLn.Close()
		}
		if !errors.As(err, &fe) || fe.Code != "FS_CONFLICT" {
			t.Fatalf("expected FS_CONFLICT when replacement empty dir target is locked, got %v", err)
		}
		fiD2, err := os.Lstat(dirSub)
		if err != nil || !fiD2.IsDir() {
			t.Fatalf("replacement empty directory D2 must be preserved, fi=%v err=%v", fiD2, err)
		}
		if st, ok := fiD2.Sys().(*syscall.Stat_t); !ok || st == nil || uint64(st.Ino) != newIno {
			t.Fatalf("replacement empty directory D2 inode mismatch: want %d got %+v", newIno, fiD2.Sys())
		}
	}

	// 4. Valid MoveFile into brand-new nested directories exercises both srcKey < dstKey and dstKey < srcKey.
	sawLess, sawGreater := false, false
	for i := 0; i < 16 && !(sawLess && sawGreater); i++ {
		sPath := filepath.Join(dir, fmt.Sprintf("valid-src-%d.txt", i))
		if err := os.WriteFile(sPath, []byte(fmt.Sprintf("payload-%d\n", i)), 0o644); err != nil {
			t.Fatal(err)
		}
		sKey, err := targetLockKey(canonicalLockKey(sPath))
		if err != nil {
			t.Fatal(err)
		}
		st, err := Resolve(sPath, dir)
		if err != nil {
			t.Fatal(err)
		}
		si, err := Stat(st)
		if err != nil || si == nil {
			t.Fatal(err)
		}
		dPath := filepath.Join(dir, fmt.Sprintf("valid-dst-%d", i), "nested", fmt.Sprintf("out-%d.txt", i))
		dt, err := Resolve(dPath, dir)
		if err != nil {
			t.Fatal(err)
		}
		res, err := MoveFile(st, dt, si.Version, nil)
		if err != nil {
			t.Fatalf("round %d: valid MoveFile into new nested dir failed: %v", i, err)
		}
		if !res.SourceDeleted || res.Destination.After != fmt.Sprintf("payload-%d\n", i) {
			t.Fatalf("round %d: unexpected MoveResult %+v", i, res)
		}
		dk, err := targetLockKey(canonicalLockKey(dPath))
		if err != nil {
			t.Fatal(err)
		}
		if dk < sKey {
			sawLess = true
		} else if dk > sKey {
			sawGreater = true
		}
	}
	if !sawLess || !sawGreater {
		t.Fatalf("expected both lock-key orderings to be exercised (sawLess=%v sawGreater=%v)", sawLess, sawGreater)
	}
}
