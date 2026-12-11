package hostfs

import (
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestSecurity46ConfinedSandboxBlocksSymlinkTOCTOUAndZeroRaceLstat(t *testing.T) {
	ws := t.TempDir()
	outside := t.TempDir()
	secretFile := filepath.Join(outside, "secret.txt")
	if err := os.WriteFile(secretFile, []byte("HOST-SECRET"), 0o600); err != nil {
		t.Fatal(err)
	}
	outsideSub := filepath.Join(outside, "keep-dir")
	if err := os.MkdirAll(outsideSub, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outsideSub, "stay.txt"), []byte("STAY"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Prepare ws/x and ws/a, resolve targets while benign, then simulate container swapping dirs to symlinks -> outside.
	if err := os.MkdirAll(filepath.Join(ws, "x"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(ws, "a"), 0o755); err != nil {
		t.Fatal(err)
	}
	tgtRead, err := ResolveConfined(ws, "x/secret.txt", ws)
	if err != nil {
		t.Fatalf("ResolveConfined read target: %v", err)
	}
	tgtWrite, err := ResolveConfined(ws, "x/notes.txt", ws)
	if err != nil {
		t.Fatalf("ResolveConfined write target: %v", err)
	}
	_ = os.RemoveAll(filepath.Join(ws, "x"))
	_ = os.RemoveAll(filepath.Join(ws, "a"))
	if err := os.Symlink(outside, filepath.Join(ws, "x")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(ws, "a")); err != nil {
		t.Fatal(err)
	}

	assertDenied := func(label string, err error) {
		t.Helper()
		var fe *FSError
		if !errors.As(err, &fe) || fe.Code != "FS_PERMISSION_DENIED" {
			t.Fatalf("%s: expected FS_PERMISSION_DENIED, got %v", label, err)
		}
	}

	if _, err := ReadTextConfined(ws, tgtRead); err == nil {
		t.Fatal("ReadTextConfined escaped sandbox")
	} else {
		assertDenied("ReadTextConfined", err)
	}
	if _, err := ReadBytesConfined(ws, tgtRead, 1024); err == nil {
		t.Fatal("ReadBytesConfined escaped sandbox")
	} else {
		assertDenied("ReadBytesConfined", err)
	}
	if _, err := WriteTextConfined(ws, tgtWrite, "pwned", nil); err == nil {
		t.Fatal("WriteTextConfined escaped sandbox")
	} else {
		assertDenied("WriteTextConfined", err)
	}
	if _, err := os.Stat(filepath.Join(outside, "notes.txt")); !os.IsNotExist(err) {
		t.Fatalf("WriteTextConfined created file outside workspace: %v", err)
	}
	if err := RemoveConfined(ws, filepath.Join(ws, "a", "keep-dir"), true); err == nil {
		t.Fatal("RemoveConfined escaped sandbox")
	} else {
		assertDenied("RemoveConfined", err)
	}
	if _, err := os.Stat(filepath.Join(outsideSub, "stay.txt")); err != nil {
		t.Fatalf("RemoveConfined deleted file outside workspace: %v", err)
	}

	// Zero-race LstatConfined through symlinked intermediate directory must fail with FS_PERMISSION_DENIED.
	if _, err := LstatConfined(ws, "x/secret.txt", ws); err == nil {
		t.Fatal("LstatConfined probed host file through intermediate symlink")
	} else {
		assertDenied("LstatConfined", err)
	}

	// Dangling symlink createFile (overwrite=false) must NOT follow or create outside file.
	dangling := filepath.Join(ws, "dangling")
	if err := os.Symlink(filepath.Join(outside, "created-via-dangling.txt"), dangling); err != nil {
		t.Fatal(err)
	}
	_, createErr := WriteBytesConfined(ws, Target{TargetKey: dangling}, "", false, nil, "")
	var fe *FSError
	if !errors.As(createErr, &fe) || (fe.Code != "FS_ALREADY_EXISTS" && fe.Code != "FS_PERMISSION_DENIED") {
		t.Fatalf("dangling createFile expected FS_ALREADY_EXISTS/FS_PERMISSION_DENIED, got %v", createErr)
	}
	if _, err := os.Stat(filepath.Join(outside, "created-via-dangling.txt")); !os.IsNotExist(err) {
		t.Fatalf("dangling symlink createFile created outside file: %v", err)
	}
}

func TestSecurity46UploadPinnedRootRejectsMidUploadSymlinkSwap(t *testing.T) {
	ws := t.TempDir()
	outside := t.TempDir()
	sub := filepath.Join(ws, "sub")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	um := NewUploadManager()
	id, err := um.BeginStrict("conn-1", ws, "sub", "drop.txt", 5, 1024, true, true)
	if err != nil {
		t.Fatalf("BeginStrict failed: %v", err)
	}
	if _, err := um.WriteChunk(id, 0, base64.StdEncoding.EncodeToString([]byte("hello"))); err != nil {
		t.Fatalf("WriteChunk failed: %v", err)
	}
	// Swap ws/sub to a symlink pointing outside before Commit!
	_ = os.RemoveAll(sub)
	if err := os.Symlink(outside, sub); err != nil {
		t.Fatal(err)
	}
	if _, err := um.Commit(id); err == nil {
		t.Fatal("Commit must reject symlink swap")
	}
	if _, err := os.Stat(filepath.Join(outside, "drop.txt")); !os.IsNotExist(err) {
		t.Fatalf("upload escaped into outside dir: %v", err)
	}
}

func TestIssue45SameLengthPreservedMtimeCASAndSubMicrosecondMtimePrecision(t *testing.T) {
	ws := t.TempDir()
	p := filepath.Join(ws, "doc.txt")
	orig := []byte("value = 00000001\n")
	if err := os.WriteFile(p, orig, 0o644); err != nil {
		t.Fatal(err)
	}
	// Set a precise sub-microsecond timestamp whose low bits would be truncated by float64(UnixNano())/1e6.
	exact := time.Unix(1800000000, 123456789)
	if err := os.Chtimes(p, exact, exact); err != nil {
		t.Fatal(err)
	}
	fi0, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	wantMs := float64(fi0.ModTime().Unix())*1e3 + float64(fi0.ModTime().Nanosecond())/1e6
	if got := mtimeMsOf(fi0); got != wantMs {
		t.Fatalf("mtimeMsOf truncated: got=%v want=%v", got, wantMs)
	}

	read0, err := WorkspaceRead(ws, "doc.txt", 1024, 64, true)
	if err != nil {
		t.Fatalf("WorkspaceRead 0: %v", err)
	}
	// External in-place equal-length edit preserving exact inode, size, and nanosecond mtime!
	f, err := os.OpenFile(p, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt([]byte("value = 00000002\n"), 0); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	_ = f.Close()
	if err := os.Chtimes(p, fi0.ModTime(), fi0.ModTime()); err != nil {
		t.Fatal(err)
	}

	read1, err := WorkspaceRead(ws, "doc.txt", 1024, 64, true)
	if err != nil {
		t.Fatalf("WorkspaceRead 1: %v", err)
	}
	if read1.Info.Version == read0.Info.Version {
		t.Fatalf("same-length preserved-mtime edit produced identical version: %s", read0.Info.Version)
	}
	// Saving with stale version from read0 MUST fail with FS_CONFLICT and keep external bytes.
	b64Draft := base64.StdEncoding.EncodeToString([]byte("draft overwrite!!\n"))
	_, writeErr := WriteBytesConfined(ws, Target{TargetKey: p}, b64Draft, true, &read0.Info.MtimeMs, read0.Info.Version)
	var fe *FSError
	if !errors.As(writeErr, &fe) || fe.Code != "FS_CONFLICT" {
		t.Fatalf("expected FS_CONFLICT on stale version, got %v", writeErr)
	}
	gotDisk, _ := os.ReadFile(p)
	if string(gotDisk) != "value = 00000002\n" {
		t.Fatalf("external edit was overwritten: %q", string(gotDisk))
	}
}

func TestIssue65HostFSReadsRejectFIFOWithoutBlocking(t *testing.T) {
	ws := t.TempDir()
	fifo := filepath.Join(ws, "pipe")
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Fatal(err)
	}
	tgt := Target{TargetKey: fifo, DisplayPath: fifo}
	done := make(chan error, 1)
	go func() {
		_, err := ReadText(tgt)
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil || !strings.Contains(err.Error(), "not-a-file") {
			t.Fatalf("expected not-a-file error on FIFO, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("ReadText blocked on FIFO")
	}
}
