package ringbuf

import (
	"sync"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestD_REL_04_CriticalErrorStormCapsQueueAndEmitsResyncRequired(t *testing.T) {
	b := New("run-r7-oom", 64)
	gate := make(chan struct{})
	entered := make(chan struct{}, 1)
	var (
		mu       sync.Mutex
		received []proto.AgentEvent
	)
	unsub := b.Subscribe(func(ev proto.AgentEvent) {
		select {
		case entered <- struct{}{}:
			<-gate
		default:
		}
		mu.Lock()
		received = append(received, ev)
		mu.Unlock()
	})
	defer unsub()

	// Trigger subscriber callback in background so it blocks on gate while we flood error events.
	firstDone := make(chan struct{})
	go func() {
		b.Append("error", map[string]any{"msg": "first"})
		close(firstDone)
	}()
	<-entered

	// Flood 3000 critical "error" events using AppendOnly (simulating concurrent producers while drain is blocked).
	var subs []*subscriber
	for i := 0; i < 3000; i++ {
		_, subs = b.AppendOnly("error", map[string]any{"msg": "storm", "i": i})
	}
	// Append terminal exited event after overflow.
	_, subs = b.AppendOnly("exited", map[string]any{"exit_code": 1})

	for _, s := range subs {
		s.qmu.Lock()
		qlen := len(s.queue) - s.head
		ov := s.overflowed
		s.qmu.Unlock()
		if !ov {
			t.Fatalf("expected subscriber overflowed=true after 3000 critical errors")
		}
		if qlen > 2 {
			t.Fatalf("expected overflowed queue collapsed to resync_required + exited (<=2), got %d", qlen)
		}
	}

	close(gate)
	<-firstDone
	Notify(proto.AgentEvent{}, subs)

	mu.Lock()
	defer mu.Unlock()
	var sawResync, sawExited bool
	for _, ev := range received {
		if ev.Kind == "resync_required" {
			sawResync = true
		}
		if ev.Kind == "exited" {
			sawExited = true
		}
	}
	if !sawResync || !sawExited {
		t.Fatalf("expected both resync_required and exited delivered, got resync=%v exited=%v count=%d", sawResync, sawExited, len(received))
	}
}
