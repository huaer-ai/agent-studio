package hostexec

import (
	"encoding/base64"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestExecStreamStdinStdoutAndExit(t *testing.T) {
	mgr := NewManager()
	var mu sync.Mutex
	var out strings.Builder
	done := make(chan Event, 1)
	pid, err := mgr.Start(StartParams{
		ID:        "p-1",
		Argv:      []string{"/bin/sh", "-c", "cat; echo done-marker"},
		Cwd:       t.TempDir(),
		StdinPipe: true,
	}, func(ev Event) {
		if ev.Kind == "stdout" {
			raw, _ := base64.StdEncoding.DecodeString(ev.DataB64)
			mu.Lock()
			out.Write(raw)
			mu.Unlock()
		}
		if ev.Kind == "exit" {
			done <- ev
		}
	})
	if err != nil || pid <= 0 {
		t.Fatalf("Start failed: pid=%d err=%v", pid, err)
	}
	if err := mgr.WriteStdin("p-1", base64.StdEncoding.EncodeToString([]byte("hello-ws\n")), true); err != nil {
		t.Fatalf("WriteStdin failed: %v", err)
	}
	select {
	case ev := <-done:
		if ev.ExitCode == nil || *ev.ExitCode != 0 {
			t.Fatalf("unexpected exit: %+v", ev)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for exit")
	}
	mu.Lock()
	got := out.String()
	mu.Unlock()
	if !strings.Contains(got, "hello-ws") || !strings.Contains(got, "done-marker") {
		t.Fatalf("unexpected stdout: %q", got)
	}
}
