package rpc

import (
	"sync/atomic"
	"testing"
)

func TestWaveG3ConnSubsReserveAndBindReplacesOverflowedSubscription(t *testing.T) {
	subs := newConnSubs()
	var unsub1Calls atomic.Int32
	var unsub2Calls atomic.Int32

	h1 := subs.reserveRun("run-r1")
	subs.bindRun("run-r1", h1, func() { unsub1Calls.Add(1) })
	if unsub1Calls.Load() != 0 {
		t.Fatalf("initial bind must not invoke unsub1")
	}

	// Re-attaching the same run (e.g. after subscriber_queue_overflow resync_required) must unsubscribe h1 immediately.
	h2 := subs.reserveRun("run-r1")
	if unsub1Calls.Load() != 1 {
		t.Fatalf("expected reserveRun replacement to invoke previous unsub exactly once, got %d", unsub1Calls.Load())
	}
	subs.bindRun("run-r1", h2, func() { unsub2Calls.Add(1) })
	if unsub2Calls.Load() != 0 {
		t.Fatalf("fresh subscription h2 must remain active")
	}

	// Stale delRun(h1) must not evict h2.
	subs.delRun("run-r1", h1)
	if unsub2Calls.Load() != 0 {
		t.Fatalf("stale delRun for h1 must not tear down h2")
	}

	// Closing all subs tears down active h2 exactly once.
	subs.cleanup()
	if unsub2Calls.Load() != 1 || unsub1Calls.Load() != 1 {
		t.Fatalf("expected exact-once cleanup on cleanup(): u1=%d u2=%d", unsub1Calls.Load(), unsub2Calls.Load())
	}
}
