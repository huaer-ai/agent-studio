package hostfs

import (
	"bytes"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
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

func TestReadTextRejectsOversizedFileAndMachineIdentity(t *testing.T) {
	dir := t.TempDir()
	bigPath := filepath.Join(dir, "huge.txt")
	if err := os.WriteFile(bigPath, bytes.Repeat([]byte("a"), MaxTextBytes+64), 0o644); err != nil {
		t.Fatal(err)
	}
	target, err := Resolve(bigPath, dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ReadText(target); err == nil {
		t.Fatal("expected FS_TOO_LARGE for oversized ReadText")
	} else {
		var fe *FSError
		if !errors.As(err, &fe) || fe.Code != "FS_TOO_LARGE" {
			t.Fatalf("expected FS_TOO_LARGE, got %v", err)
		}
	}
	id, host := MachineIdentity()
	if len(id) != 64 || host == "" {
		t.Fatalf("invalid MachineIdentity: id=%q host=%q", id, host)
	}
}

func TestUploadManagerRaceFreeAndOwnerDisconnectCleanup(t *testing.T) {
	dir := t.TempDir()
	um := NewUploadManager()
	id, err := um.Begin("conn-1", dir, "", "abandoned.bin", 100, 1024, false)
	if err != nil {
		t.Fatal(err)
	}
	// Concurrent WriteChunk calls against the same upload must be race-free under -race.
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = um.WriteChunk(id, 0, base64.StdEncoding.EncodeToString([]byte("abcd")))
		}()
	}
	wg.Wait()
	// Disconnecting owner must close fd and delete temp file.
	um.AbortOwner("conn-1")
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".as-upload-") {
			t.Fatalf("leaked temp upload file after AbortOwner: %s", e.Name())
		}
	}
}
