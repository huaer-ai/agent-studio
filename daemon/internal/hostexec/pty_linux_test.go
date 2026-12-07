//go:build linux

package hostexec

import (
	"encoding/base64"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestIssue14RealLinuxPTYResizeAndForegroundSignal(t *testing.T) {
	mgr := NewManager()

	var mu sync.Mutex
	var outBuf strings.Builder
	exited := make(chan Event, 1)

	emit := func(ev Event) {
		if ev.Kind == "stdout" && ev.DataB64 != "" {
			if raw, err := base64.StdEncoding.DecodeString(ev.DataB64); err == nil {
				mu.Lock()
				outBuf.Write(raw)
				mu.Unlock()
			}
		} else if ev.Kind == "exit" {
			select {
			case exited <- ev:
			default:
			}
		}
	}

	waitForOutput := func(substr string, timeout time.Duration) string {
		t.Helper()
		deadline := time.Now().Add(timeout)
		for time.Now().Before(deadline) {
			mu.Lock()
			s := outBuf.String()
			mu.Unlock()
			if strings.Contains(s, substr) {
				return s
			}
			time.Sleep(20 * time.Millisecond)
		}
		mu.Lock()
		got := outBuf.String()
		mu.Unlock()
		t.Fatalf("timed out waiting for %q in PTY output; got:\n%s", substr, got)
		return ""
	}

	writeLine := func(id, line string) {
		t.Helper()
		b64 := base64.StdEncoding.EncodeToString([]byte(line + "\n"))
		if err := mgr.WriteStdin(id, b64, false); err != nil {
			t.Fatalf("WriteStdin(%q) failed: %v", line, err)
		}
	}

	pid, err := mgr.Start(StartParams{
		ID:   "pty-1",
		Argv: []string{"/bin/bash", "--norc", "--noprofile", "-i"},
		Cwd:  t.TempDir(),
		PTY:  true,
		Cols: 80,
		Rows: 24,
	}, emit)
	if err != nil {
		t.Fatalf("Start PTY failed: %v", err)
	}
	if pid <= 0 {
		t.Fatalf("expected positive PID, got %d", pid)
	}
	defer func() { _ = mgr.Kill("pty-1", 500) }()

	// 1. Verify interactive shell sees a real TTY and initial 24x80 dimensions.
	writeLine("pty-1", `if [ -t 0 ]; then echo "TTY_OK:$(tty):$(stty size)"; else echo "TTY_NO"; fi`)
	out := waitForOutput("TTY_OK:/dev/pts/", 5*time.Second)
	if !strings.Contains(out, "24 80") {
		t.Fatalf("expected initial stty size '24 80', got:\n%s", out)
	}

	// 2. Resize window and verify kernel updated dimensions (stty size reflects 42 132).
	if err := mgr.Resize("pty-1", 132, 42); err != nil {
		t.Fatalf("Resize failed: %v", err)
	}
	writeLine("pty-1", `echo "RESIZED:$(stty size)"`)
	waitForOutput("RESIZED:42 132", 5*time.Second)

	// 3. Start a foreground job (sleep 30), wait until foreground PGID differs from shell PID,
	// send SIGINT to foreground group -> job ends while shell stays alive and executes next command!
	writeLine("pty-1", `sleep 30; echo "AFTER_SLEEP:$?"`)
	fgDeadline := time.Now().Add(5 * time.Second)
	var fgPID int
	for time.Now().Before(fgDeadline) {
		info, err := mgr.InspectForeground("pty-1")
		if err == nil && info != nil && info.PID > 0 && info.PID != pid {
			fgPID = info.PID
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if fgPID == 0 {
		t.Fatalf("foreground job did not take over PTY foreground group (shell pid=%d)", pid)
	}
	signaledPID, sigName, err := mgr.SignalForeground("pty-1", "SIGINT")
	if err != nil {
		t.Fatalf("SignalForeground(SIGINT) failed: %v", err)
	}
	if signaledPID != fgPID || sigName != "SIGINT" {
		t.Fatalf("expected signaled pgid=%d SIGINT, got %d %s", fgPID, signaledPID, sigName)
	}
	waitForOutput("AFTER_SLEEP:", 5*time.Second)

	// Confirm shell is STILL alive and responsive.
	writeLine("pty-1", `echo "SHELL_ALIVE_OK"`)
	waitForOutput("SHELL_ALIVE_OK", 5*time.Second)

	// Clean exit.
	writeLine("pty-1", "exit 0")
	select {
	case ev := <-exited:
		if ev.ExitCode == nil || *ev.ExitCode != 0 {
			t.Fatalf("expected exit 0, got %+v", ev)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for PTY shell exit")
	}

	// 4. Non-PTY pipe process must explicitly return capability error on Resize & SignalForeground (no silent no-op).
	pipeExit := make(chan Event, 1)
	if _, err := mgr.Start(StartParams{
		ID:        "pipe-1",
		Argv:      []string{"/bin/sh", "-c", "sleep 10"},
		Cwd:       t.TempDir(),
		StdinPipe: true,
	}, func(ev Event) {
		if ev.Kind == "exit" {
			select {
			case pipeExit <- ev:
			default:
			}
		}
	}); err != nil {
		t.Fatalf("Start pipe failed: %v", err)
	}
	defer func() { _ = mgr.Kill("pipe-1", 200) }()
	if err := mgr.Resize("pipe-1", 100, 30); err == nil || !strings.Contains(err.Error(), "pty-not-supported") {
		t.Fatalf("expected pty-not-supported on pipe Resize, got %v", err)
	}
	if _, _, err := mgr.SignalForeground("pipe-1", "SIGINT"); err == nil || !strings.Contains(err.Error(), "pty-not-supported") {
		t.Fatalf("expected pty-not-supported on pipe SignalForeground, got %v", err)
	}
}
