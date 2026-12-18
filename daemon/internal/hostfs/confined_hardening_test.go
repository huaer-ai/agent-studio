package hostfs

import (
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestConfinedWritesRejectExternalSymlinkWithoutProbingOutsideAndSupportInternalAbsDirSymlink(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "ws")
	outside := filepath.Join(base, "outside")
	if err := os.MkdirAll(filepath.Join(root, "realdir"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(outside, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	// External symlink must fail with FS_PERMISSION_DENIED inside os.Root before touching outside.
	if err := os.Symlink(outsideFile, filepath.Join(root, "escape.txt")); err != nil {
		t.Fatal(err)
	}
	for name, fn := range map[string]func() error{
		"WriteText": func() error {
			_, err := WriteTextConfined(root, Target{TargetKey: filepath.Join(root, "escape.txt")}, "pwn", nil)
			return err
		},
		"WriteBytes": func() error {
			_, err := WriteBytesConfined(root, Target{TargetKey: filepath.Join(root, "escape.txt")}, base64.StdEncoding.EncodeToString([]byte("pwn")), true, nil, "")
			return err
		},
		"EditText": func() error {
			_, err := EditTextConfined(root, Target{TargetKey: filepath.Join(root, "escape.txt")}, EditSpec{OldString: "secret", NewString: "pwn"}, "")
			return err
		},
		"DeleteFile": func() error {
			_, err := DeleteFileConfined(root, Target{TargetKey: filepath.Join(root, "escape.txt")}, "")
			return err
		},
	} {
		err := fn()
		var fe *FSError
		if !errors.As(err, &fe) || fe.Code != "FS_PERMISSION_DENIED" {
			t.Fatalf("%s on external symlink: expected FS_PERMISSION_DENIED, got %v", name, err)
		}
	}
	if got, _ := os.ReadFile(outsideFile); string(got) != "secret" {
		t.Fatalf("outside file mutated: %q", string(got))
	}

	// Internal absolute directory symlink inside root must work for WriteText/WriteBytes/Move/Rename.
	absDirLink := filepath.Join(root, "abslink")
	if err := os.Symlink(filepath.Join(root, "realdir"), absDirLink); err != nil {
		t.Fatal(err)
	}
	if _, err := WriteTextConfined(root, Target{TargetKey: filepath.Join(absDirLink, "sub", "hello.txt")}, "hi", nil); err != nil {
		t.Fatalf("WriteTextConfined through internal abs dir symlink failed: %v", err)
	}
	if err := RenameConfined(root, filepath.Join(absDirLink, "sub", "hello.txt"), filepath.Join(absDirLink, "sub", "moved.txt"), true); err != nil {
		t.Fatalf("RenameConfined through internal abs dir symlink failed: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(root, "realdir", "sub", "moved.txt")); err != nil || string(got) != "hi" {
		t.Fatalf("expected hi at realdir/sub/moved.txt, got %q err=%v", string(got), err)
	}
}

func TestWriteBytesConfinedMissingParentWithExpectedReturnsConflict(t *testing.T) {
	root := t.TempDir()
	_, err := WriteBytesConfined(root, Target{TargetKey: filepath.Join(root, "gone-dir", "a.txt")}, base64.StdEncoding.EncodeToString([]byte("x")), true, nil, "v1")
	var fe *FSError
	if !errors.As(err, &fe) || fe.Code != "FS_CONFLICT" {
		t.Fatalf("expected FS_CONFLICT when hasExpected=true and parent missing, got %v", err)
	}
}

func TestRenameConfinedNoClobberAndUploadNoOverwriteAreAtomicUnderRace(t *testing.T) {
	root := t.TempDir()
	// 1. Concurrent RenameConfined(noClobber=true) into the same target allows at most one winner.
	for round := 0; round < 10; round++ {
		dst := filepath.Join(root, "race-dst-"+randHex(4))
		s1 := filepath.Join(root, "src1-"+randHex(4))
		s2 := filepath.Join(root, "src2-"+randHex(4))
		_ = os.WriteFile(s1, []byte("one"), 0o644)
		_ = os.WriteFile(s2, []byte("two"), 0o644)
		var wg sync.WaitGroup
		errs := make([]error, 2)
		wg.Add(2)
		go func() { defer wg.Done(); errs[0] = RenameConfined(root, s1, dst, true) }()
		go func() { defer wg.Done(); errs[1] = RenameConfined(root, s2, dst, true) }()
		wg.Wait()
		wins := 0
		for _, err := range errs {
			if err == nil {
				wins++
			} else {
				var fe *FSError
				if !errors.As(err, &fe) || fe.Code != "FS_ALREADY_EXISTS" {
					t.Fatalf("expected FS_ALREADY_EXISTS for loser, got %v", err)
				}
			}
		}
		if wins != 1 {
			t.Fatalf("expected exactly 1 winner in noClobber race, got %d (errs=%v)", wins, errs)
		}
	}

	// 2. UploadManager overwrite=false fails atomically if dst is created before Commit,
	//    AND Abort cleans up temp file via parentFD even if the parent dir was renamed!
	sub := filepath.Join(root, "sub")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	um := NewUploadManager()
	id1, err := um.BeginStrict("c1", root, "sub", "item.txt", 3, 1024, false, true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := um.WriteChunk(id1, 0, base64.StdEncoding.EncodeToString([]byte("abc"))); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sub, "item.txt"), []byte("existing"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := um.Commit(id1); err == nil {
		t.Fatal("expected Commit(overwrite=false) to fail when item.txt appeared")
	} else {
		var fe *FSError
		if !errors.As(err, &fe) || fe.Code != "already-exists" {
			t.Fatalf("expected already-exists, got %v", err)
		}
	}
	if got, _ := os.ReadFile(filepath.Join(sub, "item.txt")); string(got) != "existing" {
		t.Fatalf("existing file clobbered: %q", string(got))
	}

	// Rename sub -> sub2 before Abort: parentFD unlinkat must still remove the temp file!
	id2, err := um.BeginStrict("c2", root, "sub", "other.txt", 3, 1024, true, true)
	if err != nil {
		t.Fatal(err)
	}
	sub2 := filepath.Join(root, "sub2")
	if err := os.Rename(sub, sub2); err != nil {
		t.Fatal(err)
	}
	um.Abort(id2)
	entries, err := os.ReadDir(sub2)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if filepath.Ext(e.Name()) == "" && len(e.Name()) > 10 && e.Name()[:11] == ".as-upload-" {
			t.Fatalf("leftover upload temp file %q was not unlinked via parentFD", e.Name())
		}
	}
}
