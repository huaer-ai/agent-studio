package rpc

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"path/filepath"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/runner"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

// Regression for PR #3 review #6208238058 Finding 5 (#4814999947):
// Calling agent.attach multiple times for the same run on one connection must keep at most ONE live
// subscription on the wire (never emitting N duplicate stdout/exited frames for one input).
func TestRepeatedAttachOnSameConnEmitsExactOnceOnWire(t *testing.T) {
	tmp := t.TempDir()
	egressDir := filepath.Join(tmp, "egress")
	srv := &Server{
		Syncer:     syncer.New(filepath.Join(tmp, "managed")),
		Gateway:    egress.NewGateway(filepath.Join(egressDir, "egress.sock")),
		Sandbox:    sandbox.NewManager(filepath.Join(tmp, "managed"), egressDir, filepath.Join(tmp, "state"), nil),
		Supervisor: runner.NewSupervisor(),
	}

	c2sR, c2sW := io.Pipe()
	s2cR, s2cW := io.Pipe()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	serveDone := make(chan error, 1)
	go func() {
		serveDone <- srv.ServeConn(ctx, c2sR, s2cW)
		_ = s2cW.Close()
	}()

	type wireFrame struct {
		ID     json.RawMessage `json:"id,omitempty"`
		Method string          `json:"method,omitempty"`
		Params json.RawMessage `json:"params,omitempty"`
		Result json.RawMessage `json:"result,omitempty"`
		Error  *proto.RPCError `json:"error,omitempty"`
	}
	resps := make(chan wireFrame, 32)
	events := make(chan proto.AgentEvent, 64)
	go func() {
		sc := bufio.NewScanner(s2cR)
		sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
		for sc.Scan() {
			var f wireFrame
			if err := json.Unmarshal(sc.Bytes(), &f); err != nil {
				continue
			}
			if f.Method == "agent.event" {
				var ev proto.AgentEvent
				if err := json.Unmarshal(f.Params, &ev); err == nil {
					events <- ev
				}
			} else if len(f.ID) > 0 {
				resps <- f
			}
		}
		close(events)
	}()

	sendRPC := func(id int, method string, params any) wireFrame {
		t.Helper()
		raw, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := c2sW.Write(append(raw, '\n')); err != nil {
			t.Fatal(err)
		}
		select {
		case resp := <-resps:
			if resp.Error != nil {
				t.Fatalf("rpc %s failed: %+v", method, resp.Error)
			}
			return resp
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for rpc %s", method)
			return wireFrame{}
		}
	}

	runID := "run-attach-dedupe-1"
	sendRPC(1, "agent.start", proto.AgentStartParams{
		RunID: runID, EnvID: "ws-dedupe", Backend: proto.BackendDsh, Workdir: tmp, Argv: []string{"cat"},
	})
	// Attach 3 times on the exact same stdio/NDJSON connection (e.g. reopening logs 3 times).
	for i := 0; i < 3; i++ {
		sendRPC(2+i, "agent.attach", proto.AgentAttachParams{RunID: runID, LastSeq: 0})
	}
	// Send ONE line of input + EOF.
	sendRPC(10, "agent.input", proto.AgentInputParams{RunID: runID, Text: "hello-once\n", EOF: true})

	var stdoutFrames, exitedFrames int
	deadline := time.After(5 * time.Second)
	for exitedFrames == 0 {
		select {
		case ev, ok := <-events:
			if !ok {
				t.Fatal("event stream closed before exited")
			}
			if ev.RunID != runID {
				continue
			}
			if ev.Kind == "stdout" && ev.Data["text"] == "hello-once" {
				stdoutFrames++
			}
			if ev.Kind == "exited" {
				exitedFrames++
			}
		case <-deadline:
			t.Fatalf("timed out waiting for exited; got stdout=%d exited=%d", stdoutFrames, exitedFrames)
		}
	}
	// Drain briefly to catch any duplicate frames that would have been emitted by duplicate subscribers.
	drain := time.After(150 * time.Millisecond)
	for {
		select {
		case ev, ok := <-events:
			if !ok {
				goto doneDrain
			}
			if ev.RunID != runID {
				continue
			}
			if ev.Kind == "stdout" && ev.Data["text"] == "hello-once" {
				stdoutFrames++
			}
			if ev.Kind == "exited" {
				exitedFrames++
			}
		case <-drain:
			goto doneDrain
		}
	}
doneDrain:
	_ = c2sW.Close()
	<-serveDone

	if stdoutFrames != 1 {
		t.Fatalf("expected EXACTLY 1 stdout frame on wire after 3 attaches, got %d", stdoutFrames)
	}
	if exitedFrames != 1 {
		t.Fatalf("expected EXACTLY 1 exited frame on wire after 3 attaches, got %d", exitedFrames)
	}
}
