package sandbox

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEnsureAgyTokenProjectionNoFollow(t *testing.T) {
	stateDir := t.TempDir()
	if err := ensureAgyTokenProjectionNoFollow(stateDir, 0o700); err != nil {
		t.Fatalf("initial projection failed: %v", err)
	}
	linkPath := filepath.Join(stateDir, ".gemini", "antigravity-cli", "antigravity-oauth-token")
	target, err := os.Readlink(linkPath)
	if err != nil || target != managedContainerAgyToken {
		t.Fatalf("want symlink %s, got %q (err=%v)", managedContainerAgyToken, target, err)
	}

	// Stale symlink gets replaced safely.
	_ = os.Remove(linkPath)
	_ = os.Symlink("/tmp/evil", linkPath)
	if err := ensureAgyTokenProjectionNoFollow(stateDir, 0o700); err != nil {
		t.Fatalf("stale symlink repair failed: %v", err)
	}
	target2, _ := os.Readlink(linkPath)
	if target2 != managedContainerAgyToken {
		t.Fatalf("want repaired symlink %s, got %q", managedContainerAgyToken, target2)
	}

	// Regular file at token path fails closed.
	_ = os.Remove(linkPath)
	_ = os.WriteFile(linkPath, []byte("tampered"), 0o600)
	if err := ensureAgyTokenProjectionNoFollow(stateDir, 0o700); err == nil || !strings.Contains(err.Error(), "unsafe-sandbox-agy-auth") {
		t.Fatalf("expected unsafe-sandbox-agy-auth on regular file, got %v", err)
	}

	// Symlinked .gemini directory fails closed.
	stateDir2 := t.TempDir()
	_ = os.Symlink(t.TempDir(), filepath.Join(stateDir2, ".gemini"))
	if err := ensureAgyTokenProjectionNoFollow(stateDir2, 0o700); err == nil || !strings.Contains(err.Error(), "unsafe-sandbox-agy-auth") {
		t.Fatalf("expected unsafe-sandbox-agy-auth on symlinked .gemini, got %v", err)
	}
}
