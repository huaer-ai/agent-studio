//go:build !linux

package preview

import (
	"fmt"
	"net"
	"os"
)

func verifyPreviewDirOwner(path string) error {
	fi, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
		return fmt.Errorf("unsafe-preview-dir: %s is a symlink or non-directory", path)
	}
	return nil
}

func verifyPreviewPeer(_ net.Conn) bool {
	return true
}
