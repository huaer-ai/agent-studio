package hostexec

import (
	"os/exec"
	"strings"
	"testing"
)

func TestStartPTYAbortsBeforeForkWhenKillPending_N3(t *testing.T) {
	mgr := NewManager()
	res, err := mgr.ReserveStart(StartParams{
		ID:   "pty-kill-early",
		Argv: []string{"/bin/sh", "-c", "sleep 30"},
		Cwd:  "/tmp",
		PTY:  true,
		Cols: 80,
		Rows: 24,
	})
	if err != nil {
		t.Fatalf("ReserveStart failed: %v", err)
	}
	if err := mgr.Kill("pty-kill-early", 100); err != nil {
		t.Fatalf("Kill during starting failed: %v", err)
	}

	var events []Event
	cmd := exec.Command("/bin/sh", "-c", "sleep 30")
	cmd.Dir = "/tmp"
	pid, unsub, err := mgr.startPTY(cmd, res.params, res.entry, "", "", func(ev Event) {
		events = append(events, ev)
	})
	if err == nil || !strings.Contains(err.Error(), "exec-killed-before-start") {
		t.Fatalf("expected exec-killed-before-start, got pid=%d err=%v", pid, err)
	}
	if pid != 0 || unsub != nil || cmd.Process != nil {
		t.Fatalf("expected no forked process, got pid=%d proc=%v", pid, cmd.Process)
	}
	if len(events) != 1 || events[0].Kind != "exit" {
		t.Fatalf("expected single exit event, got %+v", events)
	}
	mgr.mu.Lock()
	_, stillPresent := mgr.procs["pty-kill-early"]
	mgr.mu.Unlock()
	if stillPresent {
		t.Fatalf("expected entry to be removed from procs map")
	}
}
