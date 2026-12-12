package hostfs

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
)

func workspaceFixture(t *testing.T) (string, string) {
	t.Helper()
	root, outside := t.TempDir(), t.TempDir()
	for _, d := range []string{root, outside} {
		if err := os.WriteFile(filepath.Join(d, "sample"), []byte("contents"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return root, outside
}
func workspaceError(t *testing.T, err error, want string) {
	t.Helper()
	var fe *FSError
	if !errors.As(err, &fe) || fe.Code != want {
		t.Fatalf("got %v, want %s", err, want)
	}
}
func workspaceLink(t *testing.T, root, name, target string) {
	t.Helper()
	if err := os.Symlink(target, filepath.Join(root, name)); err != nil {
		t.Fatal(err)
	}
}
func TestWorkspaceReadBoundsAndScope(t *testing.T) {
	root, out := workspaceFixture(t)
	workspaceLink(t, root, "inside", filepath.Join(root, "sample"))
	workspaceLink(t, root, "external", out)
	if err := syscall.Mkfifo(filepath.Join(root, "fifo"), 0600); err != nil {
		t.Fatal(err)
	}
	st, _ := os.Stat(filepath.Join(root, "sample"))
	want := versionOfPath(filepath.Join(root, "sample"), st)
	for _, p := range []string{"sample", "inside"} {
		r, e := WorkspaceRead(root, p, 8, 2, true)
		if e != nil || string(r.Data) != "contents" || r.Info.Version != want || *r.Info.Size != 8 {
			t.Fatalf("%s: %+v %v", p, r, e)
		}
	}
	for _, sz := range []int64{0, 7} {
		r, e := WorkspaceRead(root, "sample", sz, 2, true)
		if e != nil || string(r.Data) != "co" || *r.Info.Size != 8 {
			t.Fatalf("preview: %+v %v", r, e)
		}
	}
	for _, v := range []struct {
		path    string
		n, head int64
		code    string
	}{{"sample", -1, 0, "invalid-limit"}, {"sample", workspaceMaxEditable + 1, 0, "invalid-limit"}, {"sample", 1, workspaceMaxHead + 1, "invalid-limit"}, {"external/sample", 8, 0, "outside-workspace"}, {"external/missing", 8, 0, "outside-workspace"}, {"../sibling", 8, 0, "outside-workspace"}, {out, 8, 0, "outside-workspace"}, {"missing", 8, 0, "FS_NOT_FOUND"}, {".", 8, 0, "FS_IS_DIRECTORY"}, {"fifo", 8, 0, "not-a-file"}, {strings.Repeat("x", 4097), 8, 0, "invalid-path"}} {
		_, e := WorkspaceRead(root, v.path, v.n, v.head, true)
		workspaceError(t, e, v.code)
	}
	alias := filepath.Join(out, "alias")
	if err := os.Symlink(root, alias); err != nil {
		t.Fatal(err)
	}
	_, e := WorkspaceRead(alias, "sample", 8, 0, true)
	workspaceError(t, e, "outside-workspace")
	_, e = WorkspaceList(alias, "", 4, true)
	workspaceError(t, e, "outside-workspace")
	if _, e := WorkspaceRead(alias, "sample", 8, 0, false); e != nil {
		t.Fatal(e)
	}
	// 2 MiB editable threshold in the latency contract, and a file over the 5 MiB editor ceiling.
	big := filepath.Join(root, "big")
	data := bytes.Repeat([]byte("a"), 2<<20)
	if err := os.WriteFile(big, data, 0600); err != nil {
		t.Fatal(err)
	}
	r, e := WorkspaceRead(root, "big", workspaceMaxEditable, workspaceMaxHead, true)
	if e != nil || !bytes.Equal(r.Data, data) {
		t.Fatal("incomplete 2MiB read", e)
	}
	if err := os.Truncate(big, workspaceMaxEditable+1); err != nil {
		t.Fatal(err)
	}
	r, e = WorkspaceRead(root, "big", workspaceMaxEditable, workspaceMaxHead, true)
	if e != nil || len(r.Data) != workspaceMaxHead {
		t.Fatal("unbounded preview", e)
	}
}
func TestWorkspaceListParityAndMetadata(t *testing.T) {
	root, out := workspaceFixture(t)
	workspaceLink(t, root, "external", filepath.Join(out, "sample"))
	workspaceLink(t, root, "alias", "sample")
	workspaceLink(t, root, "broken", "missing")
	for _, p := range []string{"\U00010000", "\ue000"} {
		if e := os.WriteFile(filepath.Join(root, p), nil, 0600); e != nil {
			t.Fatal(e)
		}
	}
	if e := os.Mkdir(filepath.Join(root, "zdir"), 0700); e != nil {
		t.Fatal(e)
	}
	if e := syscall.Mkfifo(filepath.Join(root, "pipe"), 0600); e != nil {
		t.Fatal(e)
	}
	want := []string{"zdir", "alias", "broken", "external", "pipe", "sample", "\U00010000", "\ue000"}
	for n := 0; n <= len(want)+1; n++ {
		r, e := WorkspaceList(root, ".", n, true)
		if e != nil {
			t.Fatal(e)
		}
		got := make([]string, 0, len(r.Entries))
		for _, entry := range r.Entries {
			got = append(got, entry.Name)
			if entry.Type == "file" {
				st, e := os.Stat(filepath.Join(root, entry.Name))
				if e != nil || entry.Size == nil || *entry.Size != st.Size() || entry.Version != versionOf(st) {
					t.Fatalf("invalid file metadata: %+v", entry)
				}
			} else if entry.Version != "" || entry.Size != nil {
				t.Fatalf("unexpected extra metadata: %+v", entry)
			}
			if (entry.Name == "external" || entry.Name == "broken" || entry.Name == "pipe") && entry.Type != "other" {
				t.Fatalf("%+v", entry)
			}
		}
		if !reflect.DeepEqual(got, want[:min(n, len(want))]) || r.Truncated != (n < len(want)) {
			t.Fatalf("n=%d %+v", n, r)
		}
	}
	_, e := WorkspaceList(root, "sample", 1, true)
	workspaceError(t, e, "not-a-directory")
	_, e = WorkspaceList(root, "", workspaceMaxEntries+1, true)
	workspaceError(t, e, "invalid-limit")
	_, e = WorkspaceList(root, "external", 1, true)
	workspaceError(t, e, "outside-workspace")
}

func TestWorkspaceListBatchBoundaries(t *testing.T) {
	for _, count := range []int{0, 127, 128, 129} {
		t.Run(fmt.Sprintf("entries=%d", count), func(t *testing.T) {
			root := t.TempDir()
			name := func(i int) string { return fmt.Sprintf("file-%03d", i) }
			for i := count - 1; i >= 0; i-- {
				if err := os.WriteFile(filepath.Join(root, name(i)), nil, 0600); err != nil {
					t.Fatal(err)
				}
			}
			for _, limit := range []int{0, 1, 126, 127, 128, 129, workspaceMaxEntries} {
				got, err := WorkspaceList(root, ".", limit, true)
				if err != nil {
					t.Fatalf("limit=%d: %v", limit, err)
				}
				if len(got.Entries) != min(count, limit) || got.Truncated != (count > limit) {
					t.Fatalf("limit=%d: got %d entries, truncated=%v", limit, len(got.Entries), got.Truncated)
				}
				if len(got.Entries) == 0 {
					b, err := json.Marshal(got.Entries)
					if err != nil || string(b) != "[]" {
						t.Fatalf("limit=%d: expected JSON [], got %s (%v)", limit, b, err)
					}
				}
				for i, entry := range got.Entries {
					if entry.Name != name(i) || entry.Type != "file" {
						t.Fatalf("limit=%d: entry[%d] = %+v, want file %s", limit, i, entry, name(i))
					}
				}
			}
		})
	}
}
