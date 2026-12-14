package testutil

import (
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSocketDirWithLongTempRoot(t *testing.T) {
	root := filepath.Join(t.TempDir(), strings.Repeat("项目", 20))
	if err := os.Mkdir(root, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("TMPDIR", root)
	var dirs []string
	t.Run("two independent gateways", func(t *testing.T) {
		for range 2 {
			dir := SocketDir(t)
			dirs = append(dirs, dir)
			if st, err := os.Stat(dir); err != nil || st.Mode().Perm() != 0o700 {
				t.Fatalf("expected a private socket directory, got %v (%v)", st, err)
			}
			if err := os.Mkdir(filepath.Join(dir, "egress"), 0o700); err != nil {
				t.Fatal(err)
			}
			ln, err := net.Listen("unix", filepath.Join(dir, "egress", "egress.sock"))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				if err := ln.Close(); err != nil {
					t.Error(err)
				}
			})
		}
	})
	for _, dir := range dirs {
		if _, err := os.Stat(dir); !os.IsNotExist(err) {
			t.Errorf("socket directory was not cleaned up: %s (%v)", dir, err)
		}
	}
}
