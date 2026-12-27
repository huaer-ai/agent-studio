package preview

import (
	"context"
	"fmt"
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

func TestMuxPingDoesNotResetIdleActivity(t *testing.T) {
	c1, c2 := net.Pipe()
	s1 := NewMuxSession(context.Background(), c1, true, 8, func(_ context.Context, st *Stream, _ []byte) error {
		if err := st.AcceptOpen(); err != nil {
			return err
		}
		go func() {
			buf := make([]byte, 64)
			n, _ := st.Read(buf)
			if n > 0 {
				_, _ = st.Write(buf[:n])
			}
			_ = st.Close()
		}()
		return nil
	})
	s2 := NewMuxSession(context.Background(), c2, false, 8, nil)
	defer func() { _ = s1.Close(); _ = s2.Close() }()

	before1 := s1.LastActivity()
	before2 := s2.LastActivity()
	time.Sleep(25 * time.Millisecond)

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := s2.PingContext(ctx); err != nil {
		t.Fatalf("PingContext failed: %v", err)
	}
	if !s1.LastActivity().Equal(before1) || !s2.LastActivity().Equal(before2) {
		t.Fatalf("FramePing/FramePong must not reset LastActivity (s1 %v->%v, s2 %v->%v)", before1, s1.LastActivity(), before2, s2.LastActivity())
	}

	st, err := s2.Open(ctx, []byte("ping-test"))
	if err != nil {
		t.Fatalf("Open failed: %v", err)
	}
	defer func() { _ = st.Close() }()
	if _, err := st.Write([]byte("hello")); err != nil {
		t.Fatalf("Write failed: %v", err)
	}
	echo := make([]byte, 5)
	if _, err := st.Read(echo); err != nil {
		t.Fatalf("Read failed: %v", err)
	}
	if !s1.LastActivity().After(before1) || !s2.LastActivity().After(before2) {
		t.Fatalf("stream open/data must advance LastActivity (s1 %v->%v, s2 %v->%v)", before1, s1.LastActivity(), before2, s2.LastActivity())
	}
}

func TestHandleCentralOpenRejectsClosedManagerBeforeAcceptOpen(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer func() { _ = ln.Close() }()
	port := ln.Addr().(*net.TCPAddr).Port
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_ = c.Close()
		}
	}()

	mgr := NewManager(context.Background(), ManagerConfig{StateRoot: t.TempDir()})
	mgr.Close()

	c1, c2 := net.Pipe()
	serverSess := NewMuxSession(context.Background(), c1, false, 8, mgr.handleCentralOpen)
	clientSess := NewMuxSession(context.Background(), c2, true, 8, nil)
	defer func() { _ = serverSess.Close(); _ = clientSess.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	payload := []byte(fmt.Sprintf(`{"env_id":"env-1","kind":"host","port":%d}`, port))
	if st, openErr := clientSess.Open(ctx, payload); openErr == nil {
		_ = st.Close()
		t.Fatal("expected Open to fail with FrameOpenErr when manager is closed")
	}
}
