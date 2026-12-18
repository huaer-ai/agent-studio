package hostexec

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestPTYExitEventNeverMissedAcrossConcurrentAttachAndOps(t *testing.T) {
	mgr := NewManager()
	for i := 0; i < 15; i++ {
		id := fmt.Sprintf("pty-race-%d", i)
		var wg sync.WaitGroup
		var sawExit atomic.Bool

		// Concurrently race AttachPTY / Resize / InspectForeground / ListPTY right across start and exit.
		wg.Add(3)
		go func() {
			defer wg.Done()
			for j := 0; j < 20; j++ {
				_ = mgr.Resize(id, 80, 24)
				_, _ = mgr.InspectForeground(id)
				_ = mgr.ListPTY()
				time.Sleep(time.Millisecond)
			}
		}()
		go func() {
			defer wg.Done()
			// Repeatedly poll AttachPTY until attached, then verify exit event is seen in replay OR live sub.
			for attempt := 0; attempt < 100; attempt++ {
				res, unsub, err := mgr.AttachPTY(id, 0, func(ev Event) {
					if ev.Kind == "exit" {
						sawExit.Store(true)
					}
				})
				if err != nil {
					time.Sleep(time.Millisecond)
					continue
				}
				for _, ev := range res.Events {
					if ev.Kind == "exit" {
						sawExit.Store(true)
					}
				}
				if !res.Alive && !sawExit.Load() {
					t.Errorf("iter %d: AttachPTY observed Alive=false without exit event in replay (events=%+v)", i, res.Events)
				}
				if unsub != nil {
					deadline := time.Now().Add(2 * time.Second)
					for !sawExit.Load() && time.Now().Before(deadline) {
						time.Sleep(5 * time.Millisecond)
					}
					unsub()
				}
				return
			}
		}()
		go func() {
			defer wg.Done()
			_, err := mgr.Start(StartParams{
				ID:   id,
				Argv: []string{"/bin/sh", "-c", "echo hi; exit 0"},
				Cwd:  "/tmp",
				PTY:  true,
				Cols: 80,
				Rows: 24,
			}, func(Event) {})
			if err != nil {
				t.Errorf("iter %d: Start failed: %v", i, err)
				return
			}
			time.Sleep(50 * time.Millisecond)
		}()
		wg.Wait()
		if !sawExit.Load() {
			// Final archive attach must definitely have the exit event.
			res, unsub, err := mgr.AttachPTY(id, 0, nil)
			if unsub != nil {
				unsub()
			}
			if err != nil {
				t.Fatalf("iter %d: final AttachPTY failed: %v", i, err)
			}
			found := false
			for _, ev := range res.Events {
				if ev.Kind == "exit" {
					found = true
				}
			}
			if !found {
				t.Fatalf("iter %d: final archived PTY missing exit event: %+v", i, res.Events)
			}
		}
	}
}
