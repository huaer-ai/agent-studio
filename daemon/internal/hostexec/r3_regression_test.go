package hostexec

import (
	"errors"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestR3ContainerPTYTracksPGIDAndKillSignalsContainerTree(t *testing.T) {
	dir := t.TempDir()
	argsLog := filepath.Join(dir, "docker-args.log")
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	fakeDocker := "#!/bin/sh\nprintf '%s\\n' \"$*\" > " + argsLog + "\nsleep 30\n"
	if err := os.WriteFile(filepath.Join(binDir, "docker"), []byte(fakeDocker), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	var mu sync.Mutex
	type sigCall struct {
		cid, pgidFile, sig string
		cleanup            bool
	}
	var calls []sigCall
	calledCh := make(chan struct{}, 2)

	prevFn := signalExecContainerTreeFn
	signalExecContainerTreeFn = func(_, containerID, pgidFile, sigName string, cleanup bool) {
		mu.Lock()
		calls = append(calls, sigCall{cid: containerID, pgidFile: pgidFile, sig: sigName, cleanup: cleanup})
		mu.Unlock()
		select {
		case calledCh <- struct{}{}:
		default:
		}
	}
	t.Cleanup(func() { signalExecContainerTreeFn = prevFn })

	prevCleanupFn := cleanupExecContainerPGIDFn
	cleanupExecContainerPGIDFn = func(string, string, string) {}
	t.Cleanup(func() { cleanupExecContainerPGIDFn = prevCleanupFn })

	mgr := NewManager()
	exitCh := make(chan struct{}, 1)
	pid, err := mgr.Start(StartParams{
		ID:          "pty-container-1",
		ContainerID: "cid-pty-1",
		PTY:         true,
		Argv:        []string{"sh"},
	}, func(ev Event) {
		if ev.Kind == "exit" {
			select {
			case exitCh <- struct{}{}:
			default:
			}
		}
	})
	if err != nil || pid <= 0 {
		t.Fatalf("Start container PTY failed: pid=%d err=%v", pid, err)
	}
	t.Cleanup(func() {
		_ = mgr.Kill("pty-container-1", 50)
		select {
		case <-exitCh:
		case <-time.After(2 * time.Second):
		}
	})

	// Wait until fake docker has logged its args.
	deadline := time.Now().Add(2 * time.Second)
	var logged string
	for time.Now().Before(deadline) {
		if b, err := os.ReadFile(argsLog); err == nil && len(b) > 0 {
			logged = string(b)
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !strings.Contains(logged, "exec -i -t cid-pty-1 sh -c") || !strings.Contains(logged, "/tmp/.as-exec-") || !strings.Contains(logged, `exec "$@"`) || !strings.Contains(logged, `exec env -- "$@"`) {
		t.Fatalf("expected container PTY to be wrapped with PTY pgid recorder, got docker args: %q", logged)
	}

	if err := mgr.Kill("pty-container-1", 150); err != nil {
		t.Fatalf("Kill container PTY failed: %v", err)
	}
	select {
	case <-calledCh:
	case <-time.After(2 * time.Second):
		t.Fatal("expected signalExecContainerTreeFn to be called for container PTY kill")
	}

	mu.Lock()
	gotCalls := append([]sigCall(nil), calls...)
	mu.Unlock()
	if len(gotCalls) == 0 || gotCalls[0].cid != "cid-pty-1" || !strings.HasPrefix(gotCalls[0].pgidFile, "/tmp/.as-exec-") || gotCalls[0].sig != "TERM" {
		t.Fatalf("unexpected container PTY kill signal calls: %+v", gotCalls)
	}
}

func TestR3ExecContainerPGIDNonceAndNormalExitCleanup(t *testing.T) {
	p1 := execContainerPGIDFile("same-exec-id")
	p2 := execContainerPGIDFile("same-exec-id")
	if p1 == p2 {
		t.Fatalf("expected per-launch random nonce in execContainerPGIDFile, got identical %q", p1)
	}
	tmpPgid := filepath.Join(t.TempDir(), "exec.pgid")
	argv := wrapExecContainerPGID(tmpPgid, []string{"sh", "-c", "test -s " + tmpPgid + " && exit 5"})
	cmd := exec.Command(argv[0], argv[1:]...)
	err := cmd.Run()
	var ee *exec.ExitError
	if !errors.As(err, &ee) || ee.ExitCode() != 5 {
		t.Fatalf("expected wrapped exec exit code 5, got err=%v", err)
	}
	if _, statErr := os.Stat(tmpPgid); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected exec pgid file removed on normal exit, statErr=%v", statErr)
	}
}

func TestR3PTYArchiveOrderDeduplicatesReusedID(t *testing.T) {
	mgr := NewManager()
	runOnce := func(msg string) {
		done := make(chan struct{}, 1)
		_, unsub, err := mgr.StartWithUnsub(StartParams{
			ID:   "pty-reuse",
			Argv: []string{"/bin/sh", "-c", "echo " + msg},
			Cwd:  t.TempDir(),
			PTY:  true,
		}, func(ev Event) {
			if ev.Kind == "exit" {
				select {
				case done <- struct{}{}:
				default:
				}
			}
		})
		if err != nil {
			t.Fatalf("StartWithUnsub(%s) failed: %v", msg, err)
		}
		if unsub != nil {
			defer unsub()
		}
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for PTY %s exit", msg)
		}
		// Wait briefly for archive goroutine to move procs -> ptyArchive.
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			mgr.mu.Lock()
			_, inProcs := mgr.procs["pty-reuse"]
			_, inArchive := mgr.ptyArchive["pty-reuse"]
			mgr.mu.Unlock()
			if !inProcs && inArchive {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("PTY %s did not archive in time", msg)
	}

	runOnce("first")
	runOnce("second")

	list := mgr.ListPTY()
	count := 0
	for _, s := range list {
		if s.ID == "pty-reuse" {
			count++
		}
	}
	if count != 1 {
		t.Fatalf("expected exactly 1 ListPTY entry for reused ID, got %d (%+v)", count, list)
	}
	mgr.mu.Lock()
	orderLen := len(mgr.ptyArchiveOrder)
	mgr.mu.Unlock()
	if orderLen != 1 {
		t.Fatalf("expected ptyArchiveOrder length 1 without stale duplicates, got %d", orderLen)
	}
}

func TestR3SnapshotPTYNotStickyTruncatedAndNoUint64Overflow(t *testing.T) {
	e := &procEntry{
		id:         "pty-trunc",
		isPTY:      true,
		ptyNextSeq: 8,
		ptyRing: []Event{
			{ID: "pty-trunc", Seq: 5, Kind: "stdout"},
			{ID: "pty-trunc", Seq: 6, Kind: "stdout"},
			{ID: "pty-trunc", Seq: 7, Kind: "stdout"},
			{ID: "pty-trunc", Seq: 8, Kind: "stdout"},
		},
	}

	// Gaps before oldest=5 must report truncated=true.
	for _, seq := range []uint64{0, 3} {
		res, _ := e.snapshotPTY(seq, nil)
		if !res.Truncated {
			t.Fatalf("snapshotPTY(%d) must report Truncated=true when oldest=5", seq)
		}
	}
	// Contiguous or within retained window must report truncated=false (no sticky ptyTruncated!).
	for _, seq := range []uint64{4, 6, 8} {
		res, _ := e.snapshotPTY(seq, nil)
		if res.Truncated {
			t.Fatalf("snapshotPTY(%d) falsely reported Truncated=true when oldest=5", seq)
		}
	}
	// math.MaxUint64 must NOT overflow lastSeq+1 to 0!
	res, _ := e.snapshotPTY(math.MaxUint64, nil)
	if res.Truncated || len(res.Events) != 0 {
		t.Fatalf("snapshotPTY(MaxUint64) wrapped around: %+v", res)
	}
}
