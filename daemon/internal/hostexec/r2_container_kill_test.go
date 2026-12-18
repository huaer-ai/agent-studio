package hostexec

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func TestR2ContainerKillEscalatesToContainerSIGKILLBeforeHostCLI(t *testing.T) {
	var mu sync.Mutex
	var signals []string
	var hostAliveAtKill bool

	// Start a long-lived host dummy process pretending to be `docker exec`.
	cmd := exec.Command("sh", "-c", "trap '' TERM; sleep 30")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		_ = cmd.Wait()
	}()

	entry := &procEntry{
		id:                "exec-ctr-1",
		cmd:               cmd,
		pid:               cmd.Process.Pid,
		inContainer:       true,
		containerID:       "abcdef123456",
		containerPGIDFile: "/tmp/.as-exec-test.pgid",
	}

	origFn := signalExecContainerTreeFn
	t.Cleanup(func() { signalExecContainerTreeFn = origFn })
	signalExecContainerTreeFn = func(_, _, _, sigName string, cleanup bool) {
		mu.Lock()
		signals = append(signals, sigName)
		if sigName == "KILL" && cleanup {
			hostAliveAtKill = !entry.reaped.Load() && syscall.Kill(cmd.Process.Pid, 0) == nil
		}
		mu.Unlock()
	}

	mgr := NewManager()
	mgr.killEntry(entry, 120)

	// Wait past graceMs + SIGKILL delivery.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(signals)
		mu.Unlock()
		if n >= 2 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	mu.Lock()
	got := append([]string(nil), signals...)
	alive := hostAliveAtKill
	mu.Unlock()

	if len(got) < 2 || got[0] != "TERM" || got[1] != "KILL" {
		t.Fatalf("expected TERM then KILL escalation on container tree, got %v", got)
	}
	if !alive {
		t.Fatalf("host docker CLI must still be alive when container KILL runs (not killed early on TERM)")
	}
}

func TestR2ExecSignalScriptWaitsForDelayedPGIDFile(t *testing.T) {
	pgidFile := filepath.Join(t.TempDir(), "delayed.pgid")
	child := exec.Command("sh", "-c", "sleep 30")
	child.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- child.Wait() }()
	defer func() { _ = syscall.Kill(-child.Process.Pid, syscall.SIGKILL) }()

	// Write pgid file 60ms AFTER signal script starts (simulating early-cancel race).
	go func() {
		time.Sleep(60 * time.Millisecond)
		_ = os.WriteFile(pgidFile, []byte(strings.TrimSpace(strconvItoa(child.Process.Pid))+"\n"), 0o600)
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	sigCmd := exec.CommandContext(ctx, "sh", "-c", buildExecContainerSignalScript(true), "--", pgidFile, "KILL")
	if out, err := sigCmd.CombinedOutput(); err != nil {
		t.Fatalf("signal script failed: %s (%v)", string(out), err)
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("delayed pgid child was not killed by signal script")
	}
	if _, err := os.Stat(pgidFile); !os.IsNotExist(err) {
		t.Fatalf("expected pgid file to be cleaned up, stat err=%v", err)
	}
}

func strconvItoa(v int) string {
	if v == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	return string(buf[i:])
}
