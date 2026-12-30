package rpc

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/hostexec"
	"github.com/deepseek-ai/agent-studio-daemon/internal/hostfs"
	"github.com/deepseek-ai/agent-studio-daemon/internal/runner"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

func newTestRPCServer(t *testing.T) (*Server, string) {
	t.Helper()
	sock := shortRPCSock(t, "egress.sock")
	root := filepath.Dir(sock)
	gw := egress.NewGateway(sock)
	if err := gw.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = gw.Close(context.Background()) })
	return &Server{
		Gateway:    gw,
		Syncer:     syncer.New(filepath.Join(root, "managed")),
		Sandbox:    sandbox.NewManager(filepath.Join(root, "managed"), root, root, nil),
		Supervisor: runner.NewSupervisor(),
		Exec:       hostexec.NewManager(),
		Uploads:    hostfs.NewUploadManager(),
	}, root
}

func startRPCConn(t *testing.T, srv *Server) (send func(id int, method string, params any), waitResp func(id int, timeout time.Duration) map[string]any, closeConn func()) {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- srv.ServeConn(ctx, inR, outW)
		_ = outW.Close()
	}()
	msgs := make(chan map[string]any, 256)
	go func() {
		sc := bufio.NewScanner(outR)
		sc.Buffer(make([]byte, 0, 64*1024), 8*1024*1024)
		for sc.Scan() {
			var m map[string]any
			if json.Unmarshal(sc.Bytes(), &m) == nil {
				msgs <- m
			}
		}
		close(msgs)
	}()
	buf := make(map[int]map[string]any)
	send = func(id int, method string, params any) {
		raw, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
		_, _ = inW.Write(append(raw, '\n'))
	}
	waitResp = func(id int, timeout time.Duration) map[string]any {
		if m, ok := buf[id]; ok {
			delete(buf, id)
			return m
		}
		dl := time.After(timeout)
		for {
			select {
			case m, ok := <-msgs:
				if !ok {
					t.Fatalf("stream closed waiting for id %d", id)
				}
				if got, ok := m["id"].(float64); ok {
					if int(got) == id {
						return m
					}
					buf[int(got)] = m
				}
			case <-dl:
				t.Fatalf("timed out waiting for id %d", id)
			}
		}
	}
	closeConn = func() {
		cancel()
		_ = inW.Close()
		<-done
	}
	t.Cleanup(closeConn)
	return send, waitResp, closeConn
}

func TestBlockingExecStdinAndFIFODoNotFreezeHostConnection_65(t *testing.T) {
	srv, root := newTestRPCServer(t)
	send, waitResp, _ := startRPCConn(t, srv)

	// 1. Start a process that never reads stdin (sleep 12), flood exec.stdin with 256 KiB,
	//    then immediately issue fs.stat and exec.kill: BOTH must complete in < 1s (#65).
	send(1, "exec.start", map[string]any{
		"id":         "blk-1",
		"argv":       []string{"/bin/sh", "-c", "sleep 12"},
		"cwd":        root,
		"stdin_pipe": true,
	})
	if r := waitResp(1, 2*time.Second); r["error"] != nil {
		t.Fatalf("exec.start failed: %+v", r)
	}
	// Duplicate active ID must be rejected (#57.5).
	send(10, "exec.start", map[string]any{
		"id":   "blk-1",
		"argv": []string{"/bin/sh", "-c", "true"},
		"cwd":  root,
	})
	if r := waitResp(10, 2*time.Second); r["error"] == nil {
		t.Fatalf("expected duplicate exec.start to fail, got %+v", r)
	}

	bigB64 := base64.StdEncoding.EncodeToString(make([]byte, 256*1024))
	start := time.Now()
	send(2, "exec.stdin", map[string]any{"id": "blk-1", "data_b64": bigB64})
	send(3, "fs.stat", map[string]any{"root": root, "target": map[string]any{"targetKey": root, "displayPath": root}})
	send(4, "exec.kill", map[string]any{"id": "blk-1", "grace_ms": 100})

	r3 := waitResp(3, time.Second)
	r4 := waitResp(4, time.Second)
	if r3["error"] != nil || r4["error"] != nil {
		t.Fatalf("fs.stat or exec.kill failed: stat=%+v kill=%+v", r3, r4)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("fs.stat + exec.kill took %v (>1s) behind blocked stdin", elapsed)
	}
	_ = waitResp(2, 2*time.Second)

	// 2. Named pipe (FIFO) in workspace must NEVER block fs.readText/readBytes/readRange or sibling fs.stat (#65).
	fifoPath := filepath.Join(root, "trap.fifo")
	if err := syscall.Mkfifo(fifoPath, 0o600); err != nil {
		t.Skipf("mkfifo unavailable: %v", err)
	}
	tgt := map[string]any{"targetKey": fifoPath, "displayPath": fifoPath}
	startFifo := time.Now()
	send(5, "fs.readText", map[string]any{"root": root, "target": tgt})
	send(6, "fs.readBytes", map[string]any{"root": root, "target": tgt, "maxBytes": 64})
	send(7, "fs.readRange", map[string]any{"root": root, "target": tgt, "offset": 0, "length": 64})
	send(8, "fs.stat", map[string]any{"root": root, "target": map[string]any{"targetKey": root, "displayPath": root}})

	for _, id := range []int{5, 6, 7} {
		r := waitResp(id, time.Second)
		if r["error"] == nil {
			t.Fatalf("FIFO read id=%d must fail closed immediately, got %+v", id, r)
		}
	}
	if r8 := waitResp(8, time.Second); r8["error"] != nil {
		t.Fatalf("sibling fs.stat failed: %+v", r8)
	}
	if elapsed := time.Since(startFifo); elapsed > time.Second {
		t.Fatalf("FIFO reads blocked for %v", elapsed)
	}
}

func TestPTYSurvivesDisconnectAndReplaysViaExecAttach_57(t *testing.T) {
	srv, root := newTestRPCServer(t)

	// Connection 1 starts a PTY that prints before AND after disconnect, then exits 0.
	inR1, inW1 := io.Pipe()
	outR1, outW1 := io.Pipe()
	ctx1, cancel1 := context.WithCancel(context.Background())
	done1 := make(chan error, 1)
	go func() {
		done1 <- srv.ServeConn(ctx1, inR1, outW1)
		_ = outW1.Close()
	}()
	rawStart, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "exec.start",
		"params": map[string]any{
			"id":   "pty-survive-1",
			"argv": []string{"/bin/sh", "-c", "echo BEFORE_DROP; sleep 0.25; echo AFTER_DROP; exit 0"},
			"cwd":  root,
			"pty":  true,
			"cols": 80,
			"rows": 24,
		},
	})
	_, _ = inW1.Write(append(rawStart, '\n'))
	sc1 := bufio.NewScanner(outR1)
	for sc1.Scan() {
		if strings.Contains(sc1.Text(), `"id":1`) {
			break
		}
	}
	// Drop connection 1 immediately while PTY is still running!
	cancel1()
	_ = inW1.Close()
	<-done1

	// Connection 2 polls exec.attach until PTY produces AFTER_DROP and exits while disconnected (#57.3, ENG-06).
	send2, waitResp2, _ := startRPCConn(t, srv)
	var out strings.Builder
	var sawExit bool
	deadline := time.Now().Add(3 * time.Second)
	for reqID := 2; time.Now().Before(deadline); reqID++ {
		send2(reqID, "exec.attach", map[string]any{"id": "pty-survive-1", "last_seq": 0})
		att := waitResp2(reqID, 2*time.Second)
		if att["error"] != nil {
			t.Fatalf("exec.attach failed: %+v", att)
		}
		res := att["result"].(map[string]any)
		rawEvs, _ := json.Marshal(res["events"])
		var evs []hostexec.Event
		_ = json.Unmarshal(rawEvs, &evs)
		out.Reset()
		sawExit = false
		for _, ev := range evs {
			if ev.Kind == "stdout" {
				b, _ := base64.StdEncoding.DecodeString(ev.DataB64)
				out.Write(b)
			} else if ev.Kind == "exit" && ev.ExitCode != nil && *ev.ExitCode == 0 {
				sawExit = true
			}
		}
		if strings.Contains(out.String(), "AFTER_DROP") && sawExit {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !strings.Contains(out.String(), "AFTER_DROP") || !sawExit {
		t.Fatalf("expected missed AFTER_DROP and exit 0 on exec.attach, got out=%q sawExit=%v", out.String(), sawExit)
	}
	_ = os.RemoveAll(root)
}

func startRawExecRPC(t *testing.T) (func(int, string, any), *bufio.Scanner, func()) {
	t.Helper()
	srv := &Server{Exec: hostexec.NewManager(), Supervisor: runner.NewSupervisor()}
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	ctx, c := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { _ = srv.ServeConn(ctx, inR, outW); _ = outW.Close(); close(done) }()
	sc := bufio.NewScanner(outR)
	sc.Buffer(make([]byte, 0, 64*1024), 8*1024*1024)
	return func(id int, method string, params any) {
		raw, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
		_, _ = inW.Write(append(raw, '\n'))
	}, sc, func() { c(); _ = inW.Close(); <-done }
}

// B1: 400 pipelined exec.stdin chunks + EOF for one process must arrive in exact order with zero drops.
func TestReviewPipelinedStdinKeepsOrder_B1(t *testing.T) {
	send, sc, cancel := startRawExecRPC(t)
	defer cancel()
	var out strings.Builder
	exited := make(chan struct{})
	started := make(chan struct{}, 1)
	go func() {
		for sc.Scan() {
			var m map[string]any
			if json.Unmarshal(sc.Bytes(), &m) != nil {
				continue
			}
			if id, ok := m["id"].(float64); ok && id == 1 {
				started <- struct{}{}
			}
			if m["method"] == "exec.event" {
				p := m["params"].(map[string]any)
				switch p["kind"] {
				case "stdout":
					b, _ := base64.StdEncoding.DecodeString(p["data_b64"].(string))
					out.Write(b)
				case "exit":
					close(exited)
				}
			}
		}
	}()
	send(1, "exec.start", map[string]any{"id": "cat1", "argv": []string{"cat"}, "cwd": "/", "stdin_pipe": true})
	<-started
	var want strings.Builder
	for i := 0; i < 400; i++ {
		line := fmt.Sprintf("%04d\n", i)
		want.WriteString(line)
		send(100+i, "exec.stdin", map[string]any{"id": "cat1", "data_b64": base64.StdEncoding.EncodeToString([]byte(line))})
	}
	send(500, "exec.stdin", map[string]any{"id": "cat1", "data_b64": "", "eof": true})
	select {
	case <-exited:
	case <-time.After(10 * time.Second):
		t.Fatalf("cat did not exit; got %d bytes", out.Len())
	}
	if got := out.String(); got != want.String() {
		t.Fatalf("stdin reordered or lost: got %d bytes (want %d); head %q", len(got), want.Len(), got[:min(120, len(got))])
	}
}

// B2: an exec.kill sent immediately after exec.start must stop the process and emit exit.
func TestReviewKillRightAfterStartStopsProcess_B2(t *testing.T) {
	send, sc, cancel := startRawExecRPC(t)
	defer cancel()
	exited := make(chan struct{})
	go func() {
		for sc.Scan() {
			var m map[string]any
			if json.Unmarshal(sc.Bytes(), &m) != nil {
				continue
			}
			if m["method"] == "exec.event" {
				if p := m["params"].(map[string]any); p["kind"] == "exit" {
					close(exited)
				}
			}
		}
	}()
	send(1, "exec.start", map[string]any{"id": "s1", "argv": []string{"sleep", "5"}, "cwd": "/"})
	send(2, "exec.kill", map[string]any{"id": "s1", "grace_ms": 100})
	select {
	case <-exited:
	case <-time.After(3 * time.Second):
		t.Fatalf("process started by exec.start survived an exec.kill sent right after it")
	}
}

// B1 (agent.input): 200 pipelined agent.input calls + EOF for one run must reach the agent in strict FIFO order.
func TestReviewPipelinedAgentInputKeepsOrder_B1(t *testing.T) {
	send, sc, cancel := startRawExecRPC(t)
	defer cancel()
	var out strings.Builder
	exited := make(chan struct{})
	started := make(chan struct{}, 1)
	attached := make(chan struct{}, 1)
	go func() {
		for sc.Scan() {
			var m map[string]any
			if json.Unmarshal(sc.Bytes(), &m) != nil {
				continue
			}
			if id, ok := m["id"].(float64); ok && id == 1 {
				started <- struct{}{}
			}
			if id, ok := m["id"].(float64); ok && id == 2 {
				attached <- struct{}{}
			}
			if m["method"] == "agent.event" {
				p := m["params"].(map[string]any)
				data, _ := p["data"].(map[string]any)
				switch p["kind"] {
				case "stdout":
					if line, ok := data["text"].(string); ok {
						out.WriteString(line + "\n")
					}
				case "exited":
					close(exited)
				}
			}
		}
	}()
	send(1, "agent.start", map[string]any{
		"run_id": "run-fifo-1", "env_id": "env-1", "backend": "dsh", "workdir": "/", "argv": []string{"cat"},
	})
	<-started
	send(2, "agent.attach", map[string]any{"run_id": "run-fifo-1", "last_seq": 0})
	<-attached
	var want strings.Builder
	for i := 0; i < 200; i++ {
		line := fmt.Sprintf("msg-%04d\n", i)
		want.WriteString(line)
		send(100+i, "agent.input", map[string]any{"run_id": "run-fifo-1", "text": line})
	}
	send(400, "agent.input", map[string]any{"run_id": "run-fifo-1", "text": "", "eof": true})
	select {
	case <-exited:
	case <-time.After(10 * time.Second):
		t.Fatalf("agent cat did not exit; got %d bytes", out.Len())
	}
	if got := out.String(); got != want.String() {
		t.Fatalf("agent.input reordered or lost: got %d bytes (want %d); head %q", len(got), want.Len(), got[:min(120, len(got))])
	}
}
