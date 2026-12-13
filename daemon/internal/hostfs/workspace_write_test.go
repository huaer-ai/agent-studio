package hostfs

import (
	"bytes"
	"encoding/base64"
	"os"
	"path/filepath"
	"testing"
)

func TestWorkspaceWriteSingleRPCAndCAS(t *testing.T) {
	root, outside := workspaceFixture(t)

	// New nested file creation (no CAS required).
	b64New := base64.StdEncoding.EncodeToString([]byte("line1\nline2\n"))
	info, err := WorkspaceWrite(root, "sub/new.txt", b64New, 8<<20, nil, "", true)
	if err != nil {
		t.Fatalf("create new: %v", err)
	}
	if info.Type != "file" || info.Version == "" || info.Size == nil || *info.Size != 12 {
		t.Fatalf("unexpected create info: %+v", info)
	}

	// Matching version & mtimeMs succeeds and advances version monotonically.
	b64Next := base64.StdEncoding.EncodeToString([]byte("line1\nline3\n"))
	info2, err := WorkspaceWrite(root, "sub/new.txt", b64Next, 8<<20, &info.MtimeMs, info.Version, true)
	if err != nil {
		t.Fatalf("matching CAS write: %v", err)
	}
	if info2.Version == info.Version {
		t.Fatalf("expected version to change after write")
	}

	// Stale version or stale mtimeMs fails with FS_CONFLICT without overwriting.
	_, err = WorkspaceWrite(root, "sub/new.txt", b64New, 8<<20, &info.MtimeMs, info.Version, true)
	workspaceError(t, err, "FS_CONFLICT")
	_, err = WorkspaceWrite(root, "sub/new.txt", b64New, 8<<20, &info.MtimeMs, "", true)
	workspaceError(t, err, "FS_CONFLICT")
	gotBytes, _ := os.ReadFile(filepath.Join(root, "sub/new.txt"))
	if string(gotBytes) != "line1\nline3\n" {
		t.Fatalf("stale write mutated file: %q", string(gotBytes))
	}

	// Preserve existing UTF-8 BOM + CRLF style when incoming editor buffer omits BOM and uses LF.
	bomCRLF := filepath.Join(root, "win.txt")
	if err := os.WriteFile(bomCRLF, []byte("\xef\xbb\xbfa\r\nb\r\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	readWin, err := WorkspaceRead(root, "win.txt", workspaceMaxEditable, workspaceMaxHead, true)
	if err != nil {
		t.Fatal(err)
	}
	b64LF := base64.StdEncoding.EncodeToString([]byte("a\nc\n"))
	if _, err := WorkspaceWrite(root, "win.txt", b64LF, 8<<20, &readWin.Info.MtimeMs, readWin.Info.Version, true); err != nil {
		t.Fatalf("bom+crlf preserve write: %v", err)
	}
	diskWin, _ := os.ReadFile(bomCRLF)
	if !bytes.Equal(diskWin, []byte("\xef\xbb\xbfa\r\nc\r\n")) {
		t.Fatalf("lost BOM or CRLF style: %x", diskWin)
	}

	// Limit, directory, outside escape, and dangling symlink confinement checks.
	_, err = WorkspaceWrite(root, "sub/new.txt", b64New, 4, nil, "", true)
	workspaceError(t, err, "too-large")
	_, err = WorkspaceWrite(root, "sub", b64New, 8<<20, nil, "", true)
	workspaceError(t, err, "FS_IS_DIRECTORY")
	_, err = WorkspaceWrite(root, "../escape.txt", b64New, 8<<20, nil, "", true)
	workspaceError(t, err, "outside-workspace")
	if err := os.Symlink(filepath.Join(outside, "dangling-target.txt"), filepath.Join(root, "dangling")); err != nil {
		t.Fatal(err)
	}
	_, err = WorkspaceWrite(root, "dangling", b64New, 8<<20, nil, "", true)
	workspaceError(t, err, "FS_PERMISSION_DENIED")
	if _, err := os.Stat(filepath.Join(outside, "dangling-target.txt")); !os.IsNotExist(err) {
		t.Fatalf("dangling symlink created outside file")
	}
}
