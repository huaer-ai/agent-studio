package runner

import (
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestIssue8BoundedTerminalReplayCacheAndExpiryFeedback(t *testing.T) {
	sup := NewSupervisor().WithTerminalRetention(4, 0)
	workdir := t.TempDir()

	for i := 0; i < 10; i++ {
		id := fmt.Sprintf("run-cap-%02d", i)
		if _, err := sup.Start(proto.AgentStartParams{
			RunID:   id,
			EnvID:   "ws-cap",
			Backend: proto.BackendDsh,
			Workdir: workdir,
			Argv:    []string{"/bin/sh", "-c", fmt.Sprintf("echo hello-%d", i)},
		}); err != nil {
			t.Fatalf("Start(%s) failed: %v", id, err)
		}
		waitForState(t, sup, id, proto.RunStatusAt(1))
	}

	// Active s.runs must be empty and bounded terminal cache capped at 4.
	active, terminal, _ := sup.RetainedCounts()
	if active != 0 {
		t.Fatalf("expected 0 active runs after completion, got %d", active)
	}
	if terminal != 4 {
		t.Fatalf("expected terminal cache bounded at 4, got %d", terminal)
	}
	listed := sup.List("ws-cap")
	if len(listed.Runs) != 4 {
		t.Fatalf("expected List to stay bounded at 4, got %d", len(listed.Runs))
	}

	// Recent runs (06..09) within retention window must still replay events cleanly (I11).
	for i := 6; i < 10; i++ {
		id := fmt.Sprintf("run-cap-%02d", i)
		att, unsub, err := sup.Attach(id, 0, nil)
		if err != nil {
			t.Fatalf("Attach(%s) within window failed: %v", id, err)
		}
		if unsub != nil {
			unsub()
		}
		if att.State != proto.RunStatusAt(1) || len(att.Events) == 0 {
			t.Fatalf("Attach(%s) missing replayed terminal history: %+v", id, att)
		}
	}

	// Evicted runs (00..05) must return explicit ErrRunReplayExpired, distinct from run-not-found.
	for i := 0; i < 6; i++ {
		id := fmt.Sprintf("run-cap-%02d", i)
		_, _, err := sup.Attach(id, 0, nil)
		if !errors.Is(err, ErrRunReplayExpired) {
			t.Fatalf("Attach(%s) expected ErrRunReplayExpired, got %v", id, err)
		}
	}
	if _, _, err := sup.Attach("never-existed-run", 0, nil); err == nil || err.Error() != "run-not-found" {
		t.Fatalf("expected run-not-found for unknown run, got %v", err)
	}
}

func TestIssue8TerminalReplayCacheTTLExpiry(t *testing.T) {
	sup := NewSupervisor().WithTerminalRetention(32, 80*time.Millisecond)
	workdir := t.TempDir()

	if _, err := sup.Start(proto.AgentStartParams{
		RunID:   "run-ttl-1",
		EnvID:   "ws-ttl",
		Backend: proto.BackendDsh,
		Workdir: workdir,
		Argv:    []string{"/bin/sh", "-c", "echo ttl-ok"},
	}); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	waitForState(t, sup, "run-ttl-1", proto.RunStatusAt(1))

	// Within TTL window: Attach succeeds and replays.
	att, unsub, err := sup.Attach("run-ttl-1", 0, nil)
	if err != nil {
		t.Fatalf("Attach within TTL failed: %v", err)
	}
	if unsub != nil {
		unsub()
	}
	if len(att.Events) == 0 {
		t.Fatalf("expected replayed events within TTL, got %+v", att)
	}

	time.Sleep(120 * time.Millisecond)

	// After TTL: Attach explicitly reports run-replay-expired and List/counts drop to 0.
	if _, _, err := sup.Attach("run-ttl-1", 0, nil); !errors.Is(err, ErrRunReplayExpired) {
		t.Fatalf("expected ErrRunReplayExpired after TTL, got %v", err)
	}
	active, terminal, _ := sup.RetainedCounts()
	if active != 0 || terminal != 0 {
		t.Fatalf("expected 0 active / 0 terminal after TTL expiry, got active=%d terminal=%d", active, terminal)
	}
	if len(sup.List("ws-ttl").Runs) != 0 {
		t.Fatalf("expected empty List after TTL expiry, got %+v", sup.List("ws-ttl").Runs)
	}
}
