//go:build !linux

package hostfs

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
)

func lockKeyFromParentInfo(_ os.FileInfo, base string) (string, error) {
	sum := sha256.Sum256([]byte(base))
	return hex.EncodeToString(sum[:]), nil
}

func targetLockKey(canonicalPath string) (string, error) {
	if _, err := os.Stat(filepath.Dir(canonicalPath)); err != nil {
		return "", mapOS(err)
	}
	sum := sha256.Sum256([]byte(canonicalPath))
	return hex.EncodeToString(sum[:]), nil
}

func tryAcquireCrossProcessLock(_ string) (func(), bool, error) {
	return func() {}, true, nil
}

func acquireCrossProcessLock(_ string) (func(), error) {
	return func() {}, nil
}
