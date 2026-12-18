package syncer

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

type cancelingFetcher struct {
	cancel context.CancelFunc
}

func (f cancelingFetcher) SyncGit(_ context.Context, destDir, _, _, _ string) error {
	if err := os.MkdirAll(destDir, 0o750); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(destDir, "plugin.json"), []byte(`{"ok":true}`), 0o640); err != nil {
		return err
	}
	// Simulate caller disconnecting right after plugin staging finishes, before the commit point.
	f.cancel()
	return nil
}

func TestR4SyncDetailedRespectsCanceledContextBeforeEntryAndCommit(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "managed")
	s := New(dir)

	// 1. Pre-canceled context aborts at function entry without creating managedDir.
	preCtx, preCancel := context.WithCancel(context.Background())
	preCancel()
	if _, err := s.SyncDetailed(preCtx, "p-pre", "d-pre", proto.ProfileContent{}, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled at SyncDetailed entry, got: %v", err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("pre-canceled SyncDetailed must not create managedDir, stat err=%v", err)
	}

	// 2. Commit v1 cleanly, then run v2 whose ctx cancels before the commit loop -> v1 MUST remain intact!
	if _, err := s.SyncDetailed(context.Background(), "p-1", "digest-v1", proto.ProfileContent{
		Env: map[string]string{"VER": "1"},
	}, nil); err != nil {
		t.Fatalf("v1 SyncDetailed failed: %v", err)
	}

	v2Ctx, v2Cancel := context.WithCancel(context.Background())
	s2 := New(dir).WithFetcher(cancelingFetcher{cancel: v2Cancel})
	_, err := s2.SyncDetailed(v2Ctx, "p-1", "digest-v2", proto.ProfileContent{
		Env: map[string]string{"VER": "2"},
		Plugins: []proto.PluginSpec{
			{Name: "plug-v2", Backend: "claude-code", SourceKind: "github", Repo: "org/plug-v2", Ref: "main"},
		},
	}, nil)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled before commit point, got: %v", err)
	}
	raw, rErr := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if rErr != nil {
		t.Fatalf("read manifest after aborted v2: %v", rErr)
	}
	if !strings.Contains(string(raw), `"digest-v1"`) || strings.Contains(string(raw), `"digest-v2"`) {
		t.Fatalf("aborted v2 overwrote committed v1 manifest: %s", string(raw))
	}
}

func TestR4SyncDetailedRecordsMirrorFileInPlaceError(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "managed")
	codexDir := filepath.Join(dir, "backends", "codex")
	// Pre-create a directory at .live-config.toml so mirrorFileInPlace fails.
	if err := os.MkdirAll(filepath.Join(codexDir, ".live-config.toml"), 0o700); err != nil {
		t.Fatal(err)
	}
	out, err := New(dir).SyncDetailed(context.Background(), "p-mirror", "d-mirror", proto.ProfileContent{}, nil)
	if err != nil {
		t.Fatalf("SyncDetailed unexpected hard error: %v", err)
	}
	found := false
	for _, w := range out.Warnings {
		if strings.Contains(w, "codex live config mirror warning") {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected mirrorFileInPlace error to be recorded in SyncOutcome.Warnings, got: %+v", out.Warnings)
	}
}
