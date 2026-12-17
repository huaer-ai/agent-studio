package hostfs

import (
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestLeafSymlinkPreservedOnConfinedAndWorkspaceWrites(t *testing.T) {
	ws := t.TempDir()
	outside := t.TempDir()
	mustWrite := func(rel, data string, perm os.FileMode) {
		p := filepath.Join(ws, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(data), perm); err != nil {
			t.Fatal(err)
		}
	}
	assertSymlinkAndContent := func(label, linkRel, targetRel, want string) {
		t.Helper()
		lfi, err := os.Lstat(filepath.Join(ws, linkRel))
		if err != nil {
			t.Fatalf("%s: Lstat(%s) failed: %v", label, linkRel, err)
		}
		if lfi.Mode()&os.ModeSymlink == 0 {
			t.Fatalf("%s: %s was replaced by regular file instead of staying a symlink", label, linkRel)
		}
		got, err := os.ReadFile(filepath.Join(ws, targetRel))
		if err != nil || string(got) != want {
			t.Fatalf("%s: target %s want %q, got %q (err=%v)", label, targetRel, want, string(got), err)
		}
	}

	// 1. WriteTextConfined through relative leaf symlink CLAUDE.md -> AGENTS.md.
	mustWrite("AGENTS.md", "old\n", 0o644)
	if err := os.Symlink("AGENTS.md", filepath.Join(ws, "CLAUDE.md")); err != nil {
		t.Fatal(err)
	}
	tgt, err := ResolveConfined(ws, filepath.Join(ws, "CLAUDE.md"), ws)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := WriteTextConfined(ws, tgt, "new-write\n", nil); err != nil {
		t.Fatalf("WriteTextConfined through symlink failed: %v", err)
	}
	assertSymlinkAndContent("WriteTextConfined", "CLAUDE.md", "AGENTS.md", "new-write\n")

	// 2. EditTextConfined through leaf symlink (even when passed unresolved display path as TargetKey).
	rawLinkTarget := Target{TargetKey: filepath.Join(ws, "CLAUDE.md"), DisplayPath: filepath.Join(ws, "CLAUDE.md")}
	if _, err := EditTextConfined(ws, rawLinkTarget, EditSpec{OldString: "new-write", NewString: "edited-write"}, ""); err != nil {
		t.Fatalf("EditTextConfined through symlink failed: %v", err)
	}
	assertSymlinkAndContent("EditTextConfined", "CLAUDE.md", "AGENTS.md", "edited-write\n")

	// 3. WriteBytesConfined (overwrite=true) through leaf symlink.
	if _, err := WriteBytesConfined(ws, rawLinkTarget, base64.StdEncoding.EncodeToString([]byte("bytes-write\n")), true, nil, ""); err != nil {
		t.Fatalf("WriteBytesConfined through symlink failed: %v", err)
	}
	assertSymlinkAndContent("WriteBytesConfined", "CLAUDE.md", "AGENTS.md", "bytes-write\n")

	// 4. WorkspaceWrite (Sidebar save) in BOTH bare-host (strictRoot=false) and sandbox (strictRoot=true) modes.
	for _, strictRoot := range []bool{false, true} {
		realRel := "real-bare.txt"
		linkRel := "link-bare.txt"
		if strictRoot {
			realRel = "real-sbx.txt"
			linkRel = "link-sbx.txt"
		}
		mustWrite(realRel, "v1\n", 0o644)
		if err := os.Symlink(realRel, filepath.Join(ws, linkRel)); err != nil {
			t.Fatal(err)
		}
		if _, err := WorkspaceWrite(ws, linkRel, base64.StdEncoding.EncodeToString([]byte("v2\n")), 1<<20, nil, "", strictRoot); err != nil {
			t.Fatalf("WorkspaceWrite(strict=%v) failed: %v", strictRoot, err)
		}
		assertSymlinkAndContent("WorkspaceWrite", linkRel, realRel, "v2\n")
	}

	// 5. Directory symlink + relative ".." leaf symlink: dirlink -> a/b, a/b/doc.md -> ../target.md.
	mustWrite("a/target.md", "orig\n", 0o644)
	if err := os.MkdirAll(filepath.Join(ws, "a/b"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../target.md", filepath.Join(ws, "a/b/doc.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("a/b", filepath.Join(ws, "dirlink")); err != nil {
		t.Fatal(err)
	}
	if _, err := WorkspaceWrite(ws, "dirlink/doc.md", base64.StdEncoding.EncodeToString([]byte("via-dirlink\n")), 1<<20, nil, "", true); err != nil {
		t.Fatalf("WorkspaceWrite through dirlink+leaf symlink failed: %v", err)
	}
	assertSymlinkAndContent("dirlink+leaf", "a/b/doc.md", "a/target.md", "via-dirlink\n")

	// 6. Absolute internal symlink resolves inside root and stays a symlink.
	mustWrite("abs-real.txt", "before\n", 0o644)
	if err := os.Symlink(filepath.Join(ws, "abs-real.txt"), filepath.Join(ws, "abs-link.txt")); err != nil {
		t.Fatal(err)
	}
	if _, err := WorkspaceWrite(ws, "abs-link.txt", base64.StdEncoding.EncodeToString([]byte("after\n")), 1<<20, nil, "", true); err != nil {
		t.Fatalf("WorkspaceWrite through absolute internal symlink failed: %v", err)
	}
	assertSymlinkAndContent("abs-internal", "abs-link.txt", "abs-real.txt", "after\n")

	// 7. Escaping leaf symlink MUST still fail closed (never write outside root).
	extFile := filepath.Join(outside, "secret.txt")
	if err := os.WriteFile(extFile, []byte("keep\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(extFile, filepath.Join(ws, "escape-leaf.txt")); err != nil {
		t.Fatal(err)
	}
	_, err = WorkspaceWrite(ws, "escape-leaf.txt", base64.StdEncoding.EncodeToString([]byte("pwn\n")), 1<<20, nil, "", true)
	var fe *FSError
	if !errors.As(err, &fe) || (fe.Code != "outside-workspace" && fe.Code != "FS_PERMISSION_DENIED") {
		t.Fatalf("escaping leaf symlink expected outside-workspace/FS_PERMISSION_DENIED, got %v", err)
	}
	if got, _ := os.ReadFile(extFile); string(got) != "keep\n" {
		t.Fatalf("escaping leaf symlink modified outside file: %q", string(got))
	}

	// 8. Symlink loop MUST fail cleanly instead of hanging.
	if err := os.Symlink("loop-b", filepath.Join(ws, "loop-a")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("loop-a", filepath.Join(ws, "loop-b")); err != nil {
		t.Fatal(err)
	}
	if _, err := WorkspaceWrite(ws, "loop-a", base64.StdEncoding.EncodeToString([]byte("x")), 1<<20, nil, "", true); err == nil {
		t.Fatalf("symlink loop must fail")
	}
}

func TestMoveFilePreservesPermissionBitsInBareHostAndSandbox(t *testing.T) {
	for _, confined := range []bool{false, true} {
		name := "bare-host"
		if confined {
			name = "sandbox-confined"
		}
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			if err := os.MkdirAll(filepath.Join(root, "existing-bin"), 0o755); err != nil {
				t.Fatal(err)
			}
			cases := []struct {
				srcRel string
				dstRel string
				perm   os.FileMode
			}{
				{"run-existing.sh", "existing-bin/run-existing.sh", 0o755},
				{"run-newdir.sh", "new-bin/sub/run-newdir.sh", 0o755},
				{"secret-existing.txt", "existing-bin/secret-existing.txt", 0o600},
				{"secret-newdir.txt", "new-sec/secret-newdir.txt", 0o600},
			}
			for _, tc := range cases {
				srcPath := filepath.Join(root, tc.srcRel)
				dstPath := filepath.Join(root, tc.dstRel)
				if err := os.WriteFile(srcPath, []byte("#!/bin/sh\necho ok\n"), 0o644); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(srcPath, tc.perm); err != nil {
					t.Fatal(err)
				}
				var srcTgt, dstTgt Target
				var err error
				if confined {
					srcTgt, err = ResolveConfined(root, srcPath, root)
					if err != nil {
						t.Fatal(err)
					}
					dstTgt, err = ResolveConfined(root, dstPath, root)
					if err != nil {
						t.Fatal(err)
					}
					_, err = MoveFileConfined(root, srcTgt, dstTgt, "", nil)
				} else {
					srcTgt, err = Resolve(srcPath, root)
					if err != nil {
						t.Fatal(err)
					}
					dstTgt, err = Resolve(dstPath, root)
					if err != nil {
						t.Fatal(err)
					}
					_, err = MoveFile(srcTgt, dstTgt, "", nil)
				}
				if err != nil {
					t.Fatalf("move %s -> %s failed: %v", tc.srcRel, tc.dstRel, err)
				}
				fi, err := os.Stat(dstPath)
				if err != nil {
					t.Fatalf("stat %s failed: %v", dstPath, err)
				}
				if got := fi.Mode().Perm(); got != tc.perm {
					t.Fatalf("move %s -> %s lost mode: want 0%o, got 0%o", tc.srcRel, tc.dstRel, tc.perm, got)
				}
			}
		})
	}
}
