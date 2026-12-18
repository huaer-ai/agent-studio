package rpc

import (
	"bufio"
	"context"
	"io"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/runner"
)

func TestR3ServeConnWriteDeadlineClosesStalledPeerAndUnblocksScanner(t *testing.T) {
	sup := runner.NewSupervisor()
	srv := &Server{
		Supervisor:   sup,
		WriteTimeout: 80 * time.Millisecond,
	}

	if _, err := sup.Start(proto.AgentStartParams{
		RunID:   "run-r3-stall",
		EnvID:   "ws-r3-stall",
		Backend: proto.BackendClaudeCode,
		Workdir: t.TempDir(),
		Argv:    []string{"/bin/sh", "-c", `while IFS= read -r line; do echo "out:$line"; done`},
	}); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	t.Cleanup(func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-r3-stall", Force: true}) })

	serverConn, clientConn := net.Pipe()
	defer func() { _ = clientConn.Close() }()

	serveDone := make(chan error, 1)
	go func() {
		serveDone <- srv.ServeConn(context.Background(), serverConn, serverConn)
	}()

	// Subscribe via agent.attach and read ONLY the attach response, then stop reading completely.
	attachReq := `{"jsonrpc":"2.0","id":1,"method":"agent.attach","params":{"run_id":"run-r3-stall","last_seq":0}}` + "\n"
	if _, err := io.WriteString(clientConn, attachReq); err != nil {
		t.Fatalf("write agent.attach failed: %v", err)
	}
	br := bufio.NewReader(clientConn)
	_ = clientConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	respLine, err := br.ReadString('\n')
	if err != nil || !strings.Contains(respLine, `"id":1`) {
		t.Fatalf("expected agent.attach response, got %q err=%v", respLine, err)
	}

	// Trigger live event emission while peer is stalled (not reading from clientConn).
	if _, err := sup.SendInput(proto.AgentInputParams{RunID: "run-r3-stall", Text: "trigger-event\n"}); err != nil {
		t.Fatalf("SendInput failed: %v", err)
	}

	// Write deadline must trip, close the stalled peer, unblock sc.Scan(), and exit ServeConn promptly.
	select {
	case <-serveDone:
	case <-time.After(2 * time.Second):
		t.Fatal("ServeConn did not terminate stalled subscriber after write deadline")
	}

	// The supervised AgentRun MUST survive the stalled client disconnect (I11).
	runs := sup.List("ws-r3-stall").Runs
	if len(runs) != 1 || runs[0].State != proto.RunStatusAt(0) {
		t.Fatalf("expected run to remain running after stalled client dropped, got %+v", runs)
	}
}

func TestR3ServeConnContextCancelUnblocksIdleConn(t *testing.T) {
	srv := &Server{Supervisor: runner.NewSupervisor()}
	serverConn, clientConn := net.Pipe()
	defer func() { _ = clientConn.Close() }()

	ctx, cancel := context.WithCancel(context.Background())
	serveDone := make(chan error, 1)
	go func() {
		serveDone <- srv.ServeConn(ctx, serverConn, serverConn)
	}()

	cancel()
	select {
	case <-serveDone:
	case <-time.After(1 * time.Second):
		t.Fatal("ServeConn did not unblock immediately when context was canceled")
	}
}
