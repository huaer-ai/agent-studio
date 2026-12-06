package ringbuf

import (
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestBufferMonotonicReplayAndTruncation(t *testing.T) {
	b := New("run-1", 3)
	for i := 1; i <= 5; i++ {
		ev := b.Append("stdout", map[string]any{"n": i})
		if ev.Seq != uint64(i) {
			t.Fatalf("expected seq %d, got %d", i, ev.Seq)
		}
	}
	if b.LastSeq() != 5 {
		t.Fatalf("expected lastSeq=5, got %d", b.LastSeq())
	}
	// Replay from seq 3 -> events 4, 5, not truncated (oldest retained is 3).
	evs, last, trunc := b.Replay(3)
	if trunc || last != 5 || len(evs) != 2 || evs[0].Seq != 4 || evs[1].Seq != 5 {
		t.Fatalf("unexpected replay(3): len=%d last=%d trunc=%v", len(evs), last, trunc)
	}
	// Replay from seq 1 -> truncated because seq 2 was evicted (oldest retained is 3).
	evs, _, trunc = b.Replay(1)
	if !trunc || len(evs) != 3 || evs[0].Seq != 3 {
		t.Fatalf("expected truncated replay(1), got len=%d trunc=%v", len(evs), trunc)
	}
	// Replay from seq 5 -> empty, not truncated.
	evs, _, trunc = b.Replay(5)
	if trunc || len(evs) != 0 {
		t.Fatalf("expected empty replay(5), got len=%d trunc=%v", len(evs), trunc)
	}
}

func TestBufferSubscribeAndUnsubscribe(t *testing.T) {
	b := New("run-2", 16)
	var seen []uint64
	unsub := b.Subscribe(func(ev proto.AgentEvent) { seen = append(seen, ev.Seq) })
	b.Append("stdout", nil)
	b.Append("stdout", nil)
	unsub()
	b.Append("stdout", nil)
	if len(seen) != 2 || seen[0] != 1 || seen[1] != 2 {
		t.Fatalf("unexpected subscriber sequence: %v", seen)
	}
}

func TestBufferConcurrentAppendOnlyDeliversStrictlyInSeqOrder(t *testing.T) {
	b := New("run-ord", 16)
	var seen []uint64
	unsub := b.Subscribe(func(ev proto.AgentEvent) { seen = append(seen, ev.Seq) })
	defer unsub()

	// Simulates goroutine 1 recording seq=1 and pausing BEFORE Notify while goroutine 2 records & notifies seq=2.
	ev1, subs1 := b.AppendOnly("assistant_delta", map[string]any{"delta": "hello"})
	ev2, subs2 := b.AppendOnly("model_switched", map[string]any{"model": "c"})
	Notify(ev2, subs2)
	Notify(ev1, subs1)

	if len(seen) != 2 || seen[0] != 1 || seen[1] != 2 {
		t.Fatalf("subscriber must receive strictly ordered [1 2] even when Notify(2) runs before Notify(1), got: %v", seen)
	}
}
