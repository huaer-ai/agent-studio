package runner

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type spyWriteCloser struct {
	writes atomic.Int32
	closed atomic.Bool
}

func (s *spyWriteCloser) Write(p []byte) (int, error) {
	s.writes.Add(1)
	return len(p), nil
}

func (s *spyWriteCloser) Close() error {
	s.closed.Store(true)
	return nil
}

func TestWriteStdinBoundedTimeoutPreventsGhostWriteAndClosesStdin(t *testing.T) {
	var mu sync.Mutex
	w := &spyWriteCloser{}
	// Hold mu so writeStdinBounded times out waiting for the lock.
	mu.Lock()
	err := writeStdinBounded(&mu, w, []byte("allow\n"), 30*time.Millisecond)
	if err == nil {
		mu.Unlock()
		t.Fatal("expected timeout error from writeStdinBounded")
	}
	if !w.closed.Load() {
		mu.Unlock()
		t.Fatal("expected timed-out writeStdinBounded to close w immediately")
	}
	mu.Unlock()
	time.Sleep(40 * time.Millisecond)
	if w.writes.Load() != 0 {
		t.Fatalf("expected zero late ghost writes after timeout, got %d", w.writes.Load())
	}
}
