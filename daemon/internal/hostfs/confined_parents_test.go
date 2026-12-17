package hostfs

import (
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestConfinedAndBareHostCreateMissingParentDirectories(t *testing.T) {
	for _, confined := range []bool{false, true} {
		name := "bare-host"
		if confined {
			name = "sandbox-confined"
		}
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			resolve := func(rel string) Target {
				p := filepath.Join(root, rel)
				var tgt Target
				var err error
				if confined {
					tgt, err = ResolveConfined(root, p, root)
				} else {
					tgt, err = Resolve(p, root)
				}
				if err != nil {
					t.Fatalf("resolve %s: %v", rel, err)
				}
				return tgt
			}
			writeText := func(tgt Target, content string, expected *WriteIntent) (WriteResult, error) {
				if confined {
					return WriteTextConfined(root, tgt, content, expected)
				}
				return WriteText(tgt, content, expected)
			}
			writeBytes := func(tgt Target, raw []byte, overwrite bool, expectedVersion string) (*Info, error) {
				b64 := base64.StdEncoding.EncodeToString(raw)
				if confined {
					return WriteBytesConfined(root, tgt, b64, overwrite, nil, expectedVersion)
				}
				return WriteBytesBase64(tgt, b64, overwrite, nil, expectedVersion)
			}
			moveFile := func(src, dst Target, expectedSrc string, expectedDst *WriteIntent) (MoveResult, error) {
				if confined {
					return MoveFileConfined(root, src, dst, expectedSrc, expectedDst)
				}
				return MoveFile(src, dst, expectedSrc, expectedDst)
			}

			// 1. WriteText into deep non-existent directory creates parents and writes file.
			deep := resolve("src/new/deep/file.txt")
			wr, err := writeText(deep, "hello\n", nil)
			if err != nil || wr.Operation != "create" {
				t.Fatalf("WriteText deep failed: wr=%+v err=%v", wr, err)
			}
			got, err := os.ReadFile(filepath.Join(root, "src/new/deep/file.txt"))
			if err != nil || string(got) != "hello\n" {
				t.Fatalf("deep file mismatch: got=%q err=%v", string(got), err)
			}

			// 2. WriteBytes into non-existent directory (both overwrite=true and overwrite=false).
			b1 := resolve("bytes/new/bin.dat")
			if _, err := writeBytes(b1, []byte{1, 2, 3}, true, ""); err != nil {
				t.Fatalf("WriteBytes overwrite=true into new dir failed: %v", err)
			}
			b2 := resolve("bytes/create/only.dat")
			if _, err := writeBytes(b2, []byte{4, 5}, false, ""); err != nil {
				t.Fatalf("WriteBytes overwrite=false into new dir failed: %v", err)
			}

			// 3. MoveFile into non-existent destination directory succeeds.
			srcTgt := resolve("src/new/deep/file.txt")
			dstTgt := resolve("moved/nested/dir/file.txt")
			mr, err := moveFile(srcTgt, dstTgt, wr.Version, nil)
			if err != nil || !mr.SourceDeleted {
				t.Fatalf("MoveFile into new dir failed: mr=%+v err=%v", mr, err)
			}
			if _, err := os.Stat(filepath.Join(root, "src/new/deep/file.txt")); !os.IsNotExist(err) {
				t.Fatalf("expected source deleted, err=%v", err)
			}
			gotMoved, err := os.ReadFile(filepath.Join(root, "moved/nested/dir/file.txt"))
			if err != nil || string(gotMoved) != "hello\n" {
				t.Fatalf("moved file mismatch: got=%q err=%v", string(gotMoved), err)
			}

			// 4. replaceIfVersion on missing file in missing dir MUST fail WITHOUT creating parent dir.
			noCreate := resolve("never-created/a/file.txt")
			_, err = writeText(noCreate, "x", &WriteIntent{Kind: "replaceIfVersion", Version: "v-old"})
			var fe *FSError
			if !errors.As(err, &fe) || fe.Code != "FS_NOT_FOUND" {
				t.Fatalf("replaceIfVersion missing dir expected FS_NOT_FOUND, got %v", err)
			}
			if _, statErr := os.Stat(filepath.Join(root, "never-created")); !os.IsNotExist(statErr) {
				t.Fatalf("replaceIfVersion must not create missing parent directory: %v", statErr)
			}

			// 5. WriteBytes with expectedVersion on missing dir MUST fail with FS_CONFLICT WITHOUT creating parent dir.
			noCreateBytes := resolve("never-created-bytes/sub/f.bin")
			_, err = writeBytes(noCreateBytes, []byte("x"), true, "v-old")
			if !errors.As(err, &fe) || fe.Code != "FS_CONFLICT" {
				t.Fatalf("WriteBytes expectedVersion missing dir expected FS_CONFLICT, got %v", err)
			}
			if _, statErr := os.Stat(filepath.Join(root, "never-created-bytes")); !os.IsNotExist(statErr) {
				t.Fatalf("WriteBytes with expectedVersion must not create missing parent dir: %v", statErr)
			}

			// 6. MoveFile with stale expectedSrcVersion MUST fail with FS_CONFLICT WITHOUT creating empty destination dir (#20).
			staleDst := resolve("stale-move-dir/sub/file.txt")
			_, err = moveFile(dstTgt, staleDst, "wrong-version", nil)
			if !errors.As(err, &fe) || fe.Code != "FS_CONFLICT" {
				t.Fatalf("MoveFile stale source version expected FS_CONFLICT, got %v", err)
			}
			if _, statErr := os.Stat(filepath.Join(root, "stale-move-dir")); !os.IsNotExist(statErr) {
				t.Fatalf("MoveFile with stale source version must not leave empty destination dir: %v", statErr)
			}

			// 7. MoveFile with expectedDst=replaceIfVersion into missing dir MUST fail WITHOUT creating destination dir.
			replaceDst := resolve("replace-move-dir/sub/file.txt")
			_, err = moveFile(dstTgt, replaceDst, "", &WriteIntent{Kind: "replaceIfVersion", Version: "v-old"})
			if !errors.As(err, &fe) || fe.Code != "FS_NOT_FOUND" {
				t.Fatalf("MoveFile replaceIfVersion missing dir expected FS_NOT_FOUND, got %v", err)
			}
			if _, statErr := os.Stat(filepath.Join(root, "replace-move-dir")); !os.IsNotExist(statErr) {
				t.Fatalf("MoveFile replaceIfVersion must not leave empty destination dir: %v", statErr)
			}
		})
	}
}

func TestConfinedMissingParentRejectsSymlinkEscape(t *testing.T) {
	ws := t.TempDir()
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(ws, "escape")); err != nil {
		t.Fatal(err)
	}
	tgt := Target{TargetKey: filepath.Join(ws, "escape", "newsub", "pwn.txt")}
	_, err := WriteTextConfined(ws, tgt, "nope", nil)
	var fe *FSError
	if !errors.As(err, &fe) || fe.Code != "FS_PERMISSION_DENIED" {
		t.Fatalf("WriteTextConfined through escaping symlink parent expected FS_PERMISSION_DENIED, got %v", err)
	}
	if _, statErr := os.Stat(filepath.Join(outside, "newsub")); !os.IsNotExist(statErr) {
		t.Fatalf("WriteTextConfined created directory outside sandbox root: %v", statErr)
	}

	if err := os.WriteFile(filepath.Join(ws, "src.txt"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, err = MoveFileConfined(ws, Target{TargetKey: filepath.Join(ws, "src.txt")}, tgt, "", nil)
	if !errors.As(err, &fe) || fe.Code != "FS_PERMISSION_DENIED" {
		t.Fatalf("MoveFileConfined through escaping symlink parent expected FS_PERMISSION_DENIED, got %v", err)
	}
	if _, statErr := os.Stat(filepath.Join(outside, "newsub")); !os.IsNotExist(statErr) {
		t.Fatalf("MoveFileConfined created directory outside sandbox root: %v", statErr)
	}
}
