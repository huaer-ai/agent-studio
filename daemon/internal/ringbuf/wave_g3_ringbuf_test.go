package ringbuf

import (
	"strings"
	"sync"
	"testing"
)

func TestWaveG3CircularRingWrapGrowthAndConcurrentReplayBounded(t *testing.T) {
	b := New("run-g3-wrap", 160)
	for i := 1; i <= 500; i++ {
		ev := b.Append("stdout", map[string]any{"i": i, "pad": strings.Repeat("a", 32)})
		if ev.Seq != uint64(i) {
			t.Fatalf("expected seq %d, got %d", i, ev.Seq)
		}
	}
	evs, last, trunc := b.Replay(0)
	if !trunc || last != 500 || len(evs) != 160 || evs[0].Seq != 341 || evs[len(evs)-1].Seq != 500 {
		t.Fatalf("unexpected wrapped replay: len=%d first=%d last=%d trunc=%v", len(evs), evs[0].Seq, last, trunc)
	}
	// Paged ReplayBounded across wrapped ring must reconstruct exact monotonic sequence without holding RLock during marshal.
	var paged []uint64
	cursor := uint64(340)
	for {
		chunk, curLast, tr, more, next := b.ReplayBounded(cursor, 512)
		if curLast != 500 {
			t.Fatalf("expected currentLast=500, got %d", curLast)
		}
		if cursor == 340 && tr {
			t.Fatalf("cursor=oldest-1 must not be marked truncated")
		}
		for _, e := range chunk {
			paged = append(paged, e.Seq)
		}
		cursor = next
		if !more {
			break
		}
	}
	if len(paged) != 160 || paged[0] != 341 || paged[len(paged)-1] != 500 {
		t.Fatalf("paged replay mismatch: len=%d", len(paged))
	}

	// Concurrent Append + ReplayBounded under -race.
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := 0; i < 200; i++ {
			b.Append("assistant_delta", map[string]any{"delta": "chunk"})
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 50; i++ {
			_, _, _, _, _ = b.ReplayBounded(450, 1024)
		}
	}()
	wg.Wait()
}
