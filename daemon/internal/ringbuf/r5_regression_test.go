package ringbuf

import (
	"strings"
	"testing"
)

func TestR5RingBufferByteCapEvictionAndZeroing(t *testing.T) {
	b := NewWithMaxBytes("run-r5-bytes", 1000, 4096)
	payload := strings.Repeat("x", 1024)
	for i := 1; i <= 20; i++ {
		ev := b.Append("stdout", map[string]any{"text": payload, "i": i})
		if ev.Seq != uint64(i) {
			t.Fatalf("expected seq %d, got %d", i, ev.Seq)
		}
	}

	b.mu.RLock()
	retained := b.count
	totalBytes := b.totalBytes
	active := make(map[int]bool, b.count)
	for i := 0; i < b.count; i++ {
		active[(b.head+i)%len(b.ring)] = true
	}
	for i := range b.ring {
		if !active[i] && (b.ring[i].ev.Data != nil || b.ring[i].bytes != 0) {
			b.mu.RUnlock()
			t.Fatalf("evicted circular ring slot %d was not zeroed for GC: %+v", i, b.ring[i])
		}
	}
	b.mu.RUnlock()

	if retained >= 20 || retained < 1 {
		t.Fatalf("expected byte-bounded eviction to drop old items, retained=%d", retained)
	}
	if totalBytes > 4096 {
		t.Fatalf("totalBytes=%d exceeded maxBytes=4096", totalBytes)
	}

	// Replay from seq 0 must report truncated=true and return exact retained tail.
	evs, last, trunc := b.Replay(0)
	if !trunc || last != 20 || len(evs) != retained {
		t.Fatalf("unexpected Replay(0): len=%d last=%d trunc=%v retained=%d", len(evs), last, trunc, retained)
	}
	oldest := evs[0].Seq
	if oldest <= 1 || evs[len(evs)-1].Seq != 20 {
		t.Fatalf("unexpected retained seq range [%d..%d]", oldest, evs[len(evs)-1].Seq)
	}
	// Replay from oldest-1 is NOT truncated; Replay from oldest-2 IS truncated.
	evsExact, _, truncExact := b.Replay(oldest - 1)
	if truncExact || len(evsExact) != retained {
		t.Fatalf("Replay(oldest-1) should not be truncated: len=%d trunc=%v", len(evsExact), truncExact)
	}
	_, _, truncOlder, _, _ := b.ReplayBounded(oldest-2, 1024*1024)
	if !truncOlder {
		t.Fatalf("ReplayBounded(oldest-2) must report truncated=true")
	}

	// Oversized single event evicts all older items while retaining itself, then gets evicted on next small event.
	big := strings.Repeat("B", 10*1024)
	b.Append("stdout", map[string]any{"blob": big})
	evsBig, lastBig, truncBig := b.Replay(0)
	if !truncBig || lastBig != 21 || len(evsBig) != 1 || evsBig[0].Seq != 21 {
		t.Fatalf("expected only newest oversized event seq=21 retained, got len=%d last=%d trunc=%v", len(evsBig), lastBig, truncBig)
	}
	b.Append("stdout", map[string]any{"text": "tiny"})
	evsSmall, lastSmall, truncSmall := b.Replay(0)
	if !truncSmall || lastSmall != 22 || len(evsSmall) != 1 || evsSmall[0].Seq != 22 {
		t.Fatalf("expected oversized seq=21 evicted when tiny seq=22 arrived, got %+v", evsSmall)
	}
	b.mu.RLock()
	afterBytes := b.totalBytes
	b.mu.RUnlock()
	if afterBytes > 4096 {
		t.Fatalf("expected totalBytes <= 4096 after evicting oversized event, got %d", afterBytes)
	}
}
