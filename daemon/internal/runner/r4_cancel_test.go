package runner

import (
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestR4CancelForceEscalatesAfterSoftCancel(t *testing.T) {
	prevGrace := cancelGracePeriod
	cancelGracePeriod = 5 * time.Second
	t.Cleanup(func() { cancelGracePeriod = prevGrace })

	sup := NewSupervisor()
	if _, err := sup.Start(proto.AgentStartParams{
		RunID:   "run-force-esc",
		EnvID:   "ws-force-esc",
		Backend: proto.BackendClaudeCode,
		Workdir: t.TempDir(),
		Argv:    []string{"/bin/sh", "-c", "trap '' TERM; echo ready; exec sleep 30"},
	}); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	t.Cleanup(func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-force-esc", Force: true}) })

	readyDeadline := time.Now().Add(2 * time.Second)
	sawReady := false
	for time.Now().Before(readyDeadline) {
		att, unsub, err := sup.Attach("run-force-esc", 0, nil)
		if unsub != nil {
			unsub()
		}
		if err == nil {
			for _, ev := range att.Events {
				if ev.Kind == "stdout" && ev.Data["text"] == "ready" {
					sawReady = true
					break
				}
			}
		}
		if sawReady {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !sawReady {
		t.Fatal("child did not emit ready")
	}

	if _, err := sup.Cancel(proto.AgentCancelParams{RunID: "run-force-esc", Force: false}); err != nil {
		t.Fatalf("soft Cancel failed: %v", err)
	}
	time.Sleep(40 * time.Millisecond)

	escStart := time.Now()
	if _, err := sup.Cancel(proto.AgentCancelParams{RunID: "run-force-esc", Force: true}); err != nil {
		t.Fatalf("force Cancel escalation failed: %v", err)
	}

	sup.mu.RLock()
	run := sup.runs["run-force-esc"]
	if run == nil {
		if entry := sup.terminalRuns["run-force-esc"]; entry != nil {
			run = entry.run
		}
	}
	sup.mu.RUnlock()
	if run == nil {
		t.Fatal("run disappeared unexpectedly")
	}
	waitDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(waitDeadline) {
		if run.processWaitDone.Load() {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !run.processWaitDone.Load() {
		t.Fatal("force Cancel escalation did not kill SIGTERM-ignoring process promptly")
	}
	if elapsed := time.Since(escStart); elapsed > 2*time.Second {
		t.Fatalf("force Cancel took too long (%v); appears to have waited for grace period", elapsed)
	}
}
