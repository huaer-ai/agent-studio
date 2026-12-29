package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/hostexec"
	"github.com/deepseek-ai/agent-studio-daemon/internal/hostfs"
	"github.com/deepseek-ai/agent-studio-daemon/internal/preview"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestR7DRel01_PreviewStreamSetReadDeadline(t *testing.T) {
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	serverStreamCh := make(chan *preview.Stream, 1)
	srv := preview.NewMuxSession(ctx, c1, false, 8, func(_ context.Context, st *preview.Stream, _ []byte) error {
		if err := st.AcceptOpen(); err != nil {
			return err
		}
		serverStreamCh <- st
		return nil
	})
	defer srv.Close()

	cli := preview.NewMuxSession(ctx, c2, true, 8, nil)
	defer cli.Close()

	openCtx, openCancel := context.WithTimeout(ctx, 2*time.Second)
	defer openCancel()
	cst, err := cli.Open(openCtx, []byte(`{"env":"env-1"}`))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer cst.Close()

	var sst *preview.Stream
	select {
	case sst = <-serverStreamCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for server stream")
	}
	defer sst.Close()

	if err := sst.SetReadDeadline(time.Now().Add(60 * time.Millisecond)); err != nil {
		t.Fatalf("SetReadDeadline: %v", err)
	}
	start := time.Now()
	buf := make([]byte, 32)
	_, rerr := sst.Read(buf)
	if !errors.Is(rerr, os.ErrDeadlineExceeded) {
		t.Fatalf("expected os.ErrDeadlineExceeded, got %v", rerr)
	}
	if time.Since(start) > time.Second {
		t.Fatalf("Read deadline took too long: %v", time.Since(start))
	}
}

func TestR7DRel02_PreviewStreamCloseNonBlockingOnStalledPeer(t *testing.T) {
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	accepted := make(chan *preview.Stream, 1)
	srv := preview.NewMuxSession(ctx, c1, false, 8, func(_ context.Context, st *preview.Stream, _ []byte) error {
		if err := st.AcceptOpen(); err != nil {
			return err
		}
		accepted <- st
		return nil
	})
	defer srv.Close()

	cli := preview.NewMuxSession(ctx, c2, true, 8, nil)
	defer cli.Close()

	cst, err := cli.Open(ctx, []byte(`{"env":"env-close"}`))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	sst := <-accepted
	defer sst.Close()

	done := make(chan error, 1)
	go func() {
		done <- cst.Close()
	}()
	select {
	case cerr := <-done:
		if cerr != nil {
			t.Fatalf("Stream.Close returned error: %v", cerr)
		}
	case <-time.After(time.Second):
		t.Fatal("D-REL-02: Stream.Close blocked")
	}
}

func TestR7DRel07_EgressAtomicPolicyAndFastClose(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "egress.sock")
	gw := egress.NewGateway(sock)
	if err := gw.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			for j := 0; j < 20; j++ {
				gw.UpdatePolicyAndTokens(egress.BuildPolicy(proto.ProfileContent{
					EgressRules: []proto.EgressRule{{Match: fmt.Sprintf("h-%d-%d.example.com", idx, j), Action: "direct"}},
				}, nil), map[string]proto.SubscriptionTokenProjection{
					"codex": {AccessToken: fmt.Sprintf("tok-%d-%d", idx, j)},
				})
			}
		}(i)
	}
	wg.Wait()
	start := time.Now()
	if err := gw.Close(context.Background()); err != nil {
		t.Fatalf("Gateway.Close: %v", err)
	}
	if time.Since(start) > 3*time.Second {
		t.Fatalf("D-REL-07: Gateway.Close took too long: %v", time.Since(start))
	}
}

func TestR7DRel08_PTYSlowSubscriberDoesNotBlockExitAndKillClampsGrace(t *testing.T) {
	mgr := hostexec.NewManager()

	var exitSeen atomic.Bool
	exitCh := make(chan hostexec.Event, 1)
	firstSlow := atomic.Bool{}
	_, unsub, err := mgr.StartWithUnsub(hostexec.StartParams{
		ID:   "pty-slow-sub",
		Argv: []string{"sh", "-c", "for i in $(seq 1 40); do echo line-$i; done"},
		PTY:  true,
		Cols: 80,
		Rows: 24,
	}, func(ev hostexec.Event) {
		if firstSlow.CompareAndSwap(false, true) {
			time.Sleep(150 * time.Millisecond)
		}
		if ev.Kind == "exit" {
			exitSeen.Store(true)
			select {
			case exitCh <- ev:
			default:
			}
		}
	})
	if err != nil {
		t.Fatalf("StartWithUnsub PTY: %v", err)
	}
	if unsub != nil {
		defer unsub()
	}
	select {
	case ev := <-exitCh:
		if ev.ExitCode == nil || *ev.ExitCode != 0 {
			t.Fatalf("expected exit 0, got %+v", ev)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("D-REL-08: slow PTY subscriber stalled exit delivery")
	}
	if !exitSeen.Load() {
		t.Fatal("expected exit event delivered")
	}

	// Kill with huge grace_ms should still finish promptly once reaped.
	killExit := make(chan struct{}, 1)
	_, err = mgr.Start(hostexec.StartParams{
		ID:   "kill-clamp",
		Argv: []string{"sh", "-c", "sleep 30"},
	}, func(ev hostexec.Event) {
		if ev.Kind == "exit" {
			select {
			case killExit <- struct{}{}:
			default:
			}
		}
	})
	if err != nil {
		t.Fatalf("Start sleep: %v", err)
	}
	start := time.Now()
	if err := mgr.Kill("kill-clamp", 9999999); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	select {
	case <-killExit:
	case <-time.After(3 * time.Second):
		t.Fatal("D-REL-08: Kill did not reap promptly")
	}
	if time.Since(start) > 3*time.Second {
		t.Fatalf("D-REL-08: Kill took too long: %v", time.Since(start))
	}
}

func TestR7DRel09_NonPTYLeakedGrandchildPipeDoesNotHangExit(t *testing.T) {
	mgr := hostexec.NewManager()

	exitCh := make(chan hostexec.Event, 1)
	var outChunks int32
	_, err := mgr.Start(hostexec.StartParams{
		ID:   "grandchild-fd",
		Argv: []string{"sh", "-c", "sleep 10 & echo parent-done; exit 0"},
	}, func(ev hostexec.Event) {
		if ev.Kind == "stdout" {
			atomic.AddInt32(&outChunks, 1)
		}
		if ev.Kind == "exit" {
			select {
			case exitCh <- ev:
			default:
			}
		}
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	start := time.Now()
	select {
	case ev := <-exitCh:
		if ev.ExitCode == nil || *ev.ExitCode != 0 {
			t.Fatalf("expected exit 0, got %+v", ev)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("D-REL-09: leaked grandchild stdout FD hung exec exit beyond grace")
	}
	if elapsed := time.Since(start); elapsed > 4*time.Second {
		t.Fatalf("expected exit within ~1.5s drain grace, got %v", elapsed)
	}
	if atomic.LoadInt32(&outChunks) == 0 {
		t.Fatal("expected stdout output before exit")
	}
}

func TestR7DRel10_UploadManagerActiveCap(t *testing.T) {
	dir := t.TempDir()
	um := hostfs.NewUploadManager()
	defer um.AbortOwner("owner-1")

	for i := 0; i < 128; i++ {
		if _, err := um.Begin("owner-1", dir, ".", fmt.Sprintf("f-%d.txt", i), 4, 1024, true); err != nil {
			t.Fatalf("Begin %d failed unexpectedly: %v", i, err)
		}
	}
	if _, err := um.Begin("owner-1", dir, ".", "f-overflow.txt", 4, 1024, true); err == nil {
		t.Fatal("D-REL-10: expected active upload cap error on 129th concurrent upload")
	}
}
