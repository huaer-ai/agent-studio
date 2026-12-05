package rpc

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/runner"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

type probeDockerRunner struct {
	fn func(ctx context.Context, args []string) (string, string, error)
}

func (p *probeDockerRunner) Run(ctx context.Context, _ string, args ...string) (string, string, error) {
	return p.fn(ctx, args)
}

func setupSlowCodexServer(t *testing.T, probeFn func(ctx context.Context, args []string) (string, string, error)) (*Server, string) {
	t.Helper()
	tmp := t.TempDir()
	managedDir := filepath.Join(tmp, "managed")
	stateRoot := filepath.Join(tmp, "state")
	if _, _, err := syncer.New(managedDir).Sync("p-ctl", "d1", proto.ProfileContent{
		MCPServers: map[string]proto.MCPServerSpec{"r": {Transport: "stdio", Command: "node", Args: []string{"s.mjs"}}},
	}); err != nil {
		t.Fatal(err)
	}
	// Pre-create writable agent-state dir so even if EnsureCodexConfig completes it would proceed to docker exec.
	if err := os.MkdirAll(filepath.Join(stateRoot, "sandboxes", "ws-prep", "agent-state"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(stateRoot, "sandboxes", "ws-mux", "agent-state"), 0o700); err != nil {
		t.Fatal(err)
	}
	// Install fake docker binary in PATH that writes a sentinel file if `docker exec` is ever spawned!
	binDir := filepath.Join(tmp, "bin")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatal(err)
	}
	spawnMarker := filepath.Join(tmp, "docker-spawned.marker")
	fakeDocker := "#!/bin/sh\nprintf 'SPAWNED %s\\n' \"$*\" > " + spawnMarker + "\nexit 0\n"
	if err := os.WriteFile(filepath.Join(binDir, "docker"), []byte(fakeDocker), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir+":"+os.Getenv("PATH"))

	sb := sandbox.NewManager(managedDir, filepath.Join(tmp, "egress"), stateRoot, &probeDockerRunner{fn: probeFn})
	sup := runner.NewSupervisor().WithManagedDir(managedDir).WithSandboxCodexSetup(sb.EnsureCodexConfig)
	return &Server{Sandbox: sb, Supervisor: sup, Syncer: syncer.New(managedDir)}, spawnMarker
}

func TestPreparingRunIsVisibleToListAndCancelNeverSpawnsChild(t *testing.T) {
	for _, tc := range []struct {
		name     string
		stubborn bool // simulates Docker probe finishing successfully right after Cancel ran
	}{
		{name: "ctx-aware-probe", stubborn: false},
		{name: "stubborn-probe-completes-after-cancel", stubborn: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			probeEntered := make(chan struct{})
			probeRelease := make(chan struct{})
			var once sync.Once
			srv, spawnMarker := setupSlowCodexServer(t, func(ctx context.Context, args []string) (string, string, error) {
				for _, a := range args {
					if a == "info" {
						once.Do(func() { close(probeEntered) })
						if tc.stubborn {
							<-probeRelease
							return `{"ServerVersion":"27.0.0","SecurityOptions":["name=rootless"]}`, "", nil
						}
						select {
						case <-ctx.Done():
							return "", "canceled", ctx.Err()
						case <-probeRelease:
							return `{"ServerVersion":"27.0.0","SecurityOptions":["name=rootless"]}`, "", nil
						}
					}
				}
				return "", "unexpected", errors.New("unexpected")
			})

			// Connection A starts container Codex (blocked inside Docker probe).
			startRespCh := make(chan proto.Response, 1)
			go func() {
				reqRaw, _ := json.Marshal(map[string]any{
					"jsonrpc": "2.0", "id": 10, "method": "agent.start",
					"params": proto.AgentStartParams{
						RunID: "run-prep-1", EnvID: "ws-prep", ContainerID: "cid-prep",
						Backend: proto.BackendCodex, Prompt: "hi",
					},
				})
				var out bytes.Buffer
				_ = srv.ServeConn(context.Background(), bytes.NewReader(append(reqRaw, '\n')), &out)
				var resp proto.Response
				_ = json.Unmarshal(bytes.TrimSpace(out.Bytes()), &resp)
				startRespCh <- resp
			}()

			<-probeEntered

			// Connection B queries agent.list(env_id="ws-prep") -> MUST see preparing run!
			listReq, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 11, "method": "agent.list", "params": map[string]any{"env_id": "ws-prep"}})
			var listOut bytes.Buffer
			if err := srv.ServeConn(context.Background(), bytes.NewReader(append(listReq, '\n')), &listOut); err != nil {
				t.Fatalf("conn B list failed: %v", err)
			}
			if !strings.Contains(listOut.String(), `"run_id":"run-prep-1"`) || !strings.Contains(listOut.String(), `"env_id":"ws-prep"`) {
				t.Fatalf("conn B agent.list missed preparing run: %s", listOut.String())
			}

			// Connection B cancels exact run_id while still preparing -> MUST succeed (not run-not-found)!
			cancelReq, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 12, "method": "agent.cancel", "params": proto.AgentCancelParams{RunID: "run-prep-1", Force: true}})
			var cancelOut bytes.Buffer
			if err := srv.ServeConn(context.Background(), bytes.NewReader(append(cancelReq, '\n')), &cancelOut); err != nil {
				t.Fatalf("conn B cancel failed: %v", err)
			}
			var cancelResp proto.Response
			if err := json.Unmarshal(bytes.TrimSpace(cancelOut.Bytes()), &cancelResp); err != nil || cancelResp.Error != nil {
				t.Fatalf("conn B cancel rejected preparing run: %s (err=%v)", cancelOut.String(), err)
			}
			if tc.stubborn {
				close(probeRelease)
			} else {
				defer close(probeRelease)
			}

			// Connection A MUST fail with run-canceled-during-startup and MUST NEVER spawn docker exec!
			select {
			case startResp := <-startRespCh:
				if startResp.Error == nil || !strings.Contains(startResp.Error.Message, "run-canceled-during-startup") {
					t.Fatalf("expected run-canceled-during-startup from conn A, got: %+v", startResp)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("timed out waiting for canceled agent.start on conn A")
			}
			if raw, err := os.ReadFile(spawnMarker); err == nil {
				t.Fatalf("canceled preparing run still spawned child process: %s", string(raw))
			}
		})
	}
}

func TestSingleNDJSONConnSlowAgentStartDoesNotBlockListOrCancel(t *testing.T) {
	probeEntered := make(chan struct{})
	probeRelease := make(chan struct{})
	defer close(probeRelease)
	var once sync.Once
	srv, spawnMarker := setupSlowCodexServer(t, func(ctx context.Context, args []string) (string, string, error) {
		for _, a := range args {
			if a == "info" {
				once.Do(func() { close(probeEntered) })
				select {
				case <-ctx.Done():
					return "", "canceled", ctx.Err()
				case <-probeRelease:
					return `{"ServerVersion":"27.0.0","SecurityOptions":["name=rootless"]}`, "", nil
				case <-time.After(2 * time.Second):
					return "", "slow-timeout", errors.New("slow")
				}
			}
		}
		return "", "unexpected", errors.New("unexpected")
	})

	// Single full-duplex NDJSON stream (same ServeConn path used by UDS & Reverse WebSocket).
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	serveDone := make(chan error, 1)
	go func() {
		err := srv.ServeConn(context.Background(), inR, outW)
		_ = outW.Close()
		serveDone <- err
	}()

	writeReq := func(v any) {
		raw, _ := json.Marshal(v)
		_, _ = inW.Write(append(raw, '\n'))
	}
	br := bufio.NewReader(outR)
	readResp := func(timeout time.Duration) proto.Response {
		ch := make(chan proto.Response, 1)
		go func() {
			line, err := br.ReadBytes('\n')
			if err != nil {
				return
			}
			var r proto.Response
			_ = json.Unmarshal(bytes.TrimSpace(line), &r)
			ch <- r
		}()
		select {
		case r := <-ch:
			return r
		case <-time.After(timeout):
			t.Fatalf("timed out after %v waiting for response on multiplexed NDJSON conn", timeout)
			return proto.Response{}
		}
	}

	// 1. Send slow agent.start (id=1) on the single connection.
	writeReq(map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "agent.start",
		"params": proto.AgentStartParams{
			RunID: "run-mux-1", EnvID: "ws-mux", ContainerID: "cid-mux",
			Backend: proto.BackendCodex, Prompt: "hi",
		},
	})
	<-probeEntered

	// 2. Immediately send agent.list (id=2) on the EXACT SAME connection -> MUST return in <500ms!
	t0 := time.Now()
	writeReq(map[string]any{"jsonrpc": "2.0", "id": 2, "method": "agent.list", "params": map[string]any{"env_id": "ws-mux"}})
	rList := readResp(600 * time.Millisecond)
	if string(rList.ID) != "2" || rList.Error != nil {
		t.Fatalf("expected immediate id=2 agent.list response while id=1 blocked, got %+v", rList)
	}
	if time.Since(t0) > 500*time.Millisecond {
		t.Fatalf("agent.list waited %v behind slow agent.start on same connection", time.Since(t0))
	}
	listJSON, _ := json.Marshal(rList.Result)
	if !strings.Contains(string(listJSON), `"run_id":"run-mux-1"`) {
		t.Fatalf("same-conn agent.list missed preparing run: %s", string(listJSON))
	}

	// 3. Send agent.cancel (id=3) on the SAME connection -> BOTH id=3 and canceled id=1 return cleanly!
	writeReq(map[string]any{"jsonrpc": "2.0", "id": 3, "method": "agent.cancel", "params": proto.AgentCancelParams{RunID: "run-mux-1", Force: true}})
	seen := map[string]proto.Response{}
	for i := 0; i < 2; i++ {
		r := readResp(600 * time.Millisecond)
		seen[string(r.ID)] = r
	}
	if r3, ok := seen["3"]; !ok || r3.Error != nil {
		t.Fatalf("expected id=3 cancel ok, got %+v", seen)
	}
	if r1, ok := seen["1"]; !ok || r1.Error == nil || !strings.Contains(r1.Error.Message, "run-canceled-during-startup") {
		t.Fatalf("expected id=1 run-canceled-during-startup, got %+v", seen)
	}
	_ = inW.Close()
	<-serveDone
	if raw, err := os.ReadFile(spawnMarker); err == nil {
		t.Fatalf("canceled run spawned child process: %s", string(raw))
	}
}
