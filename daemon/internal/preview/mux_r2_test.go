package preview

import (
	"context"
	"net"
	"testing"
	"time"
)

func TestMuxPingContextWaitsForPongAndFailsWhenPeerStalls(t *testing.T) {
	c1, c2 := net.Pipe()
	s1 := NewMuxSession(context.Background(), c1, true, 8, nil)
	s2 := NewMuxSession(context.Background(), c2, false, 8, nil)
	defer func() { _ = s1.Close(); _ = s2.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := s1.PingContext(ctx); err != nil {
		t.Fatalf("expected PingContext to succeed on live peer, got %v", err)
	}

	// Half-open / stalled peer that never reads or sends FramePong must time out PingContext.
	deadA, deadB := net.Pipe()
	defer func() { _ = deadA.Close(); _ = deadB.Close() }()
	drainDone := make(chan struct{})
	go func() {
		defer close(drainDone)
		buf := make([]byte, 256)
		_, _ = deadB.Read(buf) // accept the Ping frame, never reply Pong
	}()
	sDead := NewMuxSession(context.Background(), deadA, true, 8, nil)
	defer func() { _ = sDead.Close() }()
	tctx, tcancel := context.WithTimeout(context.Background(), 80*time.Millisecond)
	defer tcancel()
	if err := sDead.PingContext(tctx); err == nil {
		t.Fatal("expected PingContext to fail when peer does not reply Pong")
	}
	<-drainDone
}
