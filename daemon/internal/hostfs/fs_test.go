package hostfs

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestResolveWriteCASEditDeleteAndBrowse(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	target, err := Resolve("hello.txt", dir)
	if err != nil {
		t.Fatalf("Resolve failed: %v", err)
	}
	w1, err := WriteText(target, "line1\nline2\n", &WriteIntent{Kind: "createIfAbsent"})
	if err != nil || w1.Operation != "create" || w1.Before != nil {
		t.Fatalf("WriteText create failed: %+v err=%v", w1, err)
	}
	// Duplicate createIfAbsent must fail with FS_ALREADY_EXISTS
	if _, err := WriteText(target, "dup", &WriteIntent{Kind: "createIfAbsent"}); err == nil {
		t.Fatal("expected FS_ALREADY_EXISTS")
	} else {
		var fe *FSError
		if !errors.As(err, &fe) || fe.Code != "FS_ALREADY_EXISTS" {
			t.Fatalf("unexpected error: %v", err)
		}
	}
	// Edit with valid version succeeds; edit with stale version fails with FS_CONFLICT
	ed, err := EditText(target, EditSpec{OldString: "line2", NewString: "line2-edited"}, w1.Version)
	if err != nil || ed.After != "line1\nline2-edited\n" {
		t.Fatalf("EditText failed: %+v err=%v", ed, err)
	}
	if _, err := WriteText(target, "stale", &WriteIntent{Kind: "replaceIfVersion", Version: w1.Version}); err == nil {
		t.Fatal("expected FS_CONFLICT on stale version")
	}
	// Browse & Resources
	br, err := Browse(dir, false)
	if err != nil || len(br.Entries) != 1 || br.Entries[0] != "sub" {
		t.Fatalf("Browse unexpected: %+v err=%v", br, err)
	}
	res := Resources()
	if res.Cores == nil || *res.Cores < 1 {
		t.Fatalf("Resources unexpected: %+v", res)
	}
	// Delete
	del, err := DeleteFile(target, ed.Version)
	if err != nil || del.Before == nil || *del.Before != "line1\nline2-edited\n" {
		t.Fatalf("DeleteFile failed: %+v err=%v", del, err)
	}
}
