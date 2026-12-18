package ringbuf

import (
	"math"
	"testing"
)

func TestR3RingbufNoUint64WraparoundOnMaxUint64LastSeq(t *testing.T) {
	b := New("run-r3-wrap", 3)
	for i := 1; i <= 5; i++ {
		b.Append("stdout", map[string]any{"n": i})
	}
	// Retained seqs are [3, 4, 5]; oldest=3.
	if evs, last, trunc := b.Replay(math.MaxUint64); trunc || len(evs) != 0 || last != 5 {
		t.Fatalf("Replay(MaxUint64) wrapped around: len=%d last=%d trunc=%v", len(evs), last, trunc)
	}
	if evs, last, trunc, more, next := b.ReplayBounded(math.MaxUint64, 4096); trunc || more || len(evs) != 0 || last != 5 || next != 5 {
		t.Fatalf("ReplayBounded(MaxUint64) wrapped around: len=%d last=%d trunc=%v more=%v next=%d", len(evs), last, trunc, more, next)
	}
	// Exact boundary: lastSeq == oldest-1 (2) has zero gap -> trunc must be false.
	if evs, _, trunc := b.Replay(2); trunc || len(evs) != 3 || evs[0].Seq != 3 {
		t.Fatalf("Replay(2) should not be truncated when oldest=3: len=%d trunc=%v", len(evs), trunc)
	}
	if evs, _, trunc, _, _ := b.ReplayBounded(2, 4096); trunc || len(evs) != 3 || evs[0].Seq != 3 {
		t.Fatalf("ReplayBounded(2) should not be truncated when oldest=3: len=%d trunc=%v", len(evs), trunc)
	}
	// Missing seq 2 (lastSeq == 1 or 0) -> trunc must be true.
	for _, seq := range []uint64{0, 1} {
		if _, _, trunc := b.Replay(seq); !trunc {
			t.Fatalf("Replay(%d) must report truncated=true when oldest=3", seq)
		}
		if _, _, trunc, _, _ := b.ReplayBounded(seq, 4096); !trunc {
			t.Fatalf("ReplayBounded(%d) must report truncated=true when oldest=3", seq)
		}
	}
}
