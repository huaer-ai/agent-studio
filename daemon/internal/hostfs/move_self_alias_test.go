package hostfs

import (
	"os"
	"path/filepath"
	"testing"
)

func TestMoveFileAndMoveFileConfinedSelfMoveAndSymlinkAliasesPreserveFiles(t *testing.T) {
	for _, confined := range []bool{false, true} {
		name := "bare-host"
		if confined {
			name = "sandbox-confined"
		}
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			realDir := filepath.Join(root, "realdir")
			if err := os.MkdirAll(realDir, 0o755); err != nil {
				t.Fatal(err)
			}
			aPath := filepath.Join(realDir, "a.txt")
			if err := os.WriteFile(aPath, []byte("precious\n"), 0o640); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink("realdir", filepath.Join(root, "dirlink")); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink("a.txt", filepath.Join(realDir, "link.txt")); err != nil {
				t.Fatal(err)
			}

			doMove := func(srcRel, dstRel string, dstIntent *WriteIntent) (MoveResult, error) {
				sp, dp := filepath.Join(root, srcRel), filepath.Join(root, dstRel)
				if confined {
					st, err := ResolveConfined(root, sp, root)
					if err != nil {
						return MoveResult{}, err
					}
					dt, err := ResolveConfined(root, dp, root)
					if err != nil {
						return MoveResult{}, err
					}
					return MoveFileConfined(root, st, dt, "", dstIntent)
				}
				st, err := Resolve(sp, root)
				if err != nil {
					return MoveResult{}, err
				}
				dt, err := Resolve(dp, root)
				if err != nil {
					return MoveResult{}, err
				}
				return MoveFile(st, dt, "", dstIntent)
			}

			// 1. Direct self-move a.txt -> a.txt must NOT delete a.txt, and must still honor CAS.
			if _, err := doMove("realdir/a.txt", "realdir/a.txt", &WriteIntent{Kind: "createIfAbsent"}); err == nil {
				t.Fatal("expected createIfAbsent self-move to fail with FS_ALREADY_EXISTS")
			}
			if _, err := doMove("realdir/a.txt", "realdir/a.txt", &WriteIntent{Kind: "replaceIfVersion", Version: "wrong"}); err == nil {
				t.Fatal("expected replaceIfVersion mismatch on self-move to fail")
			}
			res, err := doMove("realdir/a.txt", "realdir/a.txt", nil)
			if err != nil {
				t.Fatalf("self-move failed: %v", err)
			}
			if res.SourceDeleted {
				t.Fatalf("self-move must report SourceDeleted=false")
			}
			if raw, err := os.ReadFile(aPath); err != nil || string(raw) != "precious\n" {
				t.Fatalf("self-move destroyed a.txt: err=%v raw=%q", err, string(raw))
			}

			// 2. Directory symlink alias dirlink/a.txt -> realdir/a.txt must NOT delete a.txt.
			res, err = doMove("dirlink/a.txt", "realdir/a.txt", nil)
			if err != nil {
				t.Fatalf("dirlink self-move failed: %v", err)
			}
			if res.SourceDeleted {
				t.Fatalf("dirlink self-move must report SourceDeleted=false")
			}
			if raw, err := os.ReadFile(aPath); err != nil || string(raw) != "precious\n" {
				t.Fatalf("dirlink self-move destroyed a.txt: err=%v raw=%q", err, string(raw))
			}

			// 3. Moving real file onto a leaf symlink pointing to itself (a.txt -> link.txt -> a.txt) must NOT delete a.txt.
			res, err = doMove("realdir/a.txt", "realdir/link.txt", nil)
			if err != nil {
				t.Fatalf("move a.txt -> link.txt failed: %v", err)
			}
			if res.SourceDeleted {
				t.Fatalf("move a.txt -> link.txt must not delete underlying a.txt")
			}
			if raw, err := os.ReadFile(aPath); err != nil || string(raw) != "precious\n" {
				t.Fatalf("move onto symlink alias destroyed a.txt: err=%v raw=%q", err, string(raw))
			}

			// 4. Moving symlink onto its own target (link.txt -> a.txt) must preserve a.txt
			// (Resolve/ResolveConfined canonicalize link.txt to a.txt, making it a self-move).
			res, err = doMove("realdir/link.txt", "realdir/a.txt", nil)
			if err != nil {
				t.Fatalf("move link.txt -> a.txt failed: %v", err)
			}
			if res.SourceDeleted {
				t.Fatalf("move link.txt -> a.txt must not delete canonical target a.txt")
			}
			if raw, err := os.ReadFile(aPath); err != nil || string(raw) != "precious\n" {
				t.Fatalf("move link.txt -> a.txt damaged a.txt: err=%v raw=%q", err, string(raw))
			}

			// 5. Distinct hardlinks h1 -> h2 must preserve h2 and remove h1.
			h1 := filepath.Join(realDir, "h1.txt")
			h2 := filepath.Join(realDir, "h2.txt")
			if err := os.WriteFile(h1, []byte("hardlink-data\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Link(h1, h2); err != nil {
				t.Fatal(err)
			}
			res, err = doMove("realdir/h1.txt", "realdir/h2.txt", nil)
			if err != nil {
				t.Fatalf("hardlink move failed: %v", err)
			}
			if !res.SourceDeleted {
				t.Fatalf("expected distinct hardlink source h1 to be removed")
			}
			if raw, err := os.ReadFile(h2); err != nil || string(raw) != "hardlink-data\n" {
				t.Fatalf("hardlink move damaged h2: err=%v raw=%q", err, string(raw))
			}
		})
	}
}
