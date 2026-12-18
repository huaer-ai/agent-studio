package rpc

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/hostexec"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/runner"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

func TestServeConnAcceptsFull16MiBFrameWithoutErrTooLong(t *testing.T) {
	tmp := t.TempDir()
	gw := egress.NewGateway(tmp + "/egress.sock")
	srv := &Server{
		Gateway:    gw,
		Syncer:     syncer.New(tmp + "/managed"),
		Sandbox:    sandbox.NewManager(tmp+"/managed", tmp+"/egress", tmp, nil),
		Supervisor: runner.NewSupervisor(),
		Exec:       hostexec.NewManager(),
	}
	// Construct an RPC line right at 16 MiB (e.g. a 16 MiB WS frame + '\n') and verify Scanner does not hit ErrTooLong.
	padLen := 16*1024*1024 - 128
	line := `{"jsonrpc":"2.0","id":1,"method":"egress.status","params":{"pad":"` + strings.Repeat("a", padLen) + `"}}` + "\n"
	var out bytes.Buffer
	if err := srv.ServeConn(context.Background(), strings.NewReader(line), &out); err != nil {
		t.Fatalf("ServeConn failed on 16 MiB line: %v", err)
	}
	var resp proto.Response
	if err := json.Unmarshal(bytes.TrimSpace(out.Bytes()), &resp); err != nil {
		t.Fatalf("failed decoding response: %v (raw=%q)", err, out.String())
	}
	if resp.Error != nil {
		t.Fatalf("unexpected RPC error: %+v", resp.Error)
	}
}

type blockingDockerRunner struct {
	started chan struct{}
}

func (b *blockingDockerRunner) Run(ctx context.Context, _ string, _ ...string) (string, string, error) {
	select {
	case b.started <- struct{}{}:
	default:
	}
	<-ctx.Done()
	return "", "canceled", ctx.Err()
}

func TestServeConnCancelsInFlightSlowRPCOnWriteFailure(t *testing.T) {
	tmp := t.TempDir()
	br := &blockingDockerRunner{started: make(chan struct{}, 1)}
	srv := &Server{
		Gateway:    egress.NewGateway(tmp + "/egress.sock"),
		Syncer:     syncer.New(tmp + "/managed"),
		Sandbox:    sandbox.NewManager(tmp+"/managed", tmp+"/egress", tmp, br),
		Supervisor: runner.NewSupervisor(),
		Exec:       hostexec.NewManager(),
	}
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	_ = outR.Close() // Force writer failures immediately on next write.

	done := make(chan error, 1)
	go func() {
		done <- srv.ServeConn(context.Background(), inR, outW)
	}()
	// 1. Trigger a slow async sandbox.list blocked inside blockingDockerRunner.
	_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":1,"method":"sandbox.list","params":{}}`+"\n")
	select {
	case <-br.started:
	case <-time.After(2 * time.Second):
		t.Fatal("slow sandbox.list did not start")
	}
	// 2. Trigger any response write to the broken pipe (egress.status) and close input.
	_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":2,"method":"egress.status","params":{}}`+"\n")
	_ = inW.Close()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("ServeConn remained blocked on slow sandbox.list after write failure")
	}
}
