package hostfs

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func assertFSErrorCode(t *testing.T, err error, want string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected FSError %s, got nil", want)
	}
	var fe *FSError
	if !errors.As(err, &fe) || fe.Code != want {
		t.Fatalf("expected FSError %s, got %v", want, err)
	}
}

func TestR5EditTextPreAllocationGuardAndErrorCodes(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "expand.txt")
	initial := strings.Repeat("a", 100_000)
	if err := os.WriteFile(path, []byte(initial), 0o644); err != nil {
		t.Fatal(err)
	}
	target, err := Resolve(path, dir)
	if err != nil {
		t.Fatal(err)
	}

	// 1. ReplaceAll expansion that would allocate ~1 GiB MUST fail pre-allocation with FS_TOO_LARGE.
	bomb := EditSpec{OldString: "a", NewString: strings.Repeat("b", 10_000), ReplaceAll: true}
	_, err = EditText(target, bomb, "")
	assertFSErrorCode(t, err, "FS_TOO_LARGE")
	_, err = EditTextConfined(dir, target, bomb, "")
	assertFSErrorCode(t, err, "FS_TOO_LARGE")

	// 2. Single replacement exceeding MaxTextBytes MUST also fail pre-allocation with FS_TOO_LARGE.
	singlePath := filepath.Join(dir, "single.txt")
	if err := os.WriteFile(singlePath, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	singleTarget, err := Resolve(singlePath, dir)
	if err != nil {
		t.Fatal(err)
	}
	hugeSingle := EditSpec{OldString: "h", NewString: strings.Repeat("x", MaxTextBytes), ReplaceAll: false}
	_, err = EditText(singleTarget, hugeSingle, "")
	assertFSErrorCode(t, err, "FS_TOO_LARGE")
	_, err = EditTextConfined(dir, singleTarget, hugeSingle, "")
	assertFSErrorCode(t, err, "FS_TOO_LARGE")

	// 3. Exact MaxTextBytes boundary succeeds while MaxTextBytes+1 fails.
	exactSpec := EditSpec{OldString: "h", NewString: strings.Repeat("x", MaxTextBytes-4), ReplaceAll: false}
	res, err := EditTextConfined(dir, singleTarget, exactSpec, "")
	if err != nil || int64(len(res.After)) != MaxTextBytes {
		t.Fatalf("expected exact MaxTextBytes edit to succeed, len=%d err=%v", len(res.After), err)
	}
	_, err = EditText(singleTarget, EditSpec{OldString: "ello", NewString: "ello!", ReplaceAll: false}, "")
	assertFSErrorCode(t, err, "FS_TOO_LARGE")

	// 4. Preserve exact FS_CONFLICT codes for empty, missing, and ambiguous oldString.
	_, err = EditText(target, EditSpec{OldString: "", NewString: "x"}, "")
	assertFSErrorCode(t, err, "FS_CONFLICT")
	_, err = EditTextConfined(dir, target, EditSpec{OldString: "missing", NewString: "x"}, "")
	assertFSErrorCode(t, err, "FS_CONFLICT")
	_, err = EditText(target, EditSpec{OldString: "a", NewString: "b", ReplaceAll: false}, "")
	assertFSErrorCode(t, err, "FS_CONFLICT")
	_, err = EditTextConfined(dir, target, EditSpec{OldString: "a", NewString: "b", ReplaceAll: false}, "")
	assertFSErrorCode(t, err, "FS_CONFLICT")

	// Original file must remain untouched after rejected edits.
	got, err := os.ReadFile(path)
	if err != nil || string(got) != initial {
		t.Fatalf("expand.txt was modified by rejected edits: len=%d err=%v", len(got), err)
	}
}
