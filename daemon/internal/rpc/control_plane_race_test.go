package rpc

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/runner"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

func TestBackToBackStartThenCancelOnSingleNDJSONConnAlwaysCancels(t *testing.T) {
	for _, tc := range []struct {
		name       string
		probeDelay time.Duration
	}{
		{name: "instant-probe-never-run-not-found", probeDelay: 0},
		{name: "20ms-probe-never-spawns", probeDelay: 20 * time.Millisecond},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, spawnMarker := setupSlowCodexServer(t, func(ctx context.Context, args []string) (string, string, error) {
				for _, a := range args {
					if a == "info" {
						if tc.probeDelay > 0 {
							select {
							case <-time.After(tc.probeDelay):
							case <-ctx.Done():
								return "", "canceled", ctx.Err()
							}
						}
						return `{"ServerVersion":"27.0.0","SecurityOptions":["name=rootless"]}`, "", nil
					}
				}
				return "", "unexpected", errors.New("unexpected")
			})

			// Write 12 pairs of agent.start + agent.cancel back-to-back with ZERO waiting between frames!
			var reqBuf bytes.Buffer
			const pairs = 12
			for i := 1; i <= pairs; i++ {
				runID := fmt.Sprintf("run-b2b-%d", i)
				startReq, _ := json.Marshal(map[string]any{
					"jsonrpc": "2.0", "id": i * 2, "method": "agent.start",
					"params": proto.AgentStartParams{
						RunID: runID, EnvID: "ws-prep", ContainerID: "cid-prep",
						Backend: proto.BackendCodex, Prompt: "hi",
					},
				})
				cancelReq, _ := json.Marshal(map[string]any{
					"jsonrpc": "2.0", "id": i*2 + 1, "method": "agent.cancel",
					"params": proto.AgentCancelParams{RunID: runID, Force: true},
				})
				reqBuf.Write(startReq)
				reqBuf.WriteByte('\n')
				reqBuf.Write(cancelReq)
				reqBuf.WriteByte('\n')
			}

			var out bytes.Buffer
			if err := srv.ServeConn(context.Background(), &reqBuf, &out); err != nil {
				t.Fatalf("ServeConn failed: %v", err)
			}

			resps := map[string]proto.Response{}
			sc := bufio.NewScanner(&out)
			for sc.Scan() {
				var r proto.Response
				if json.Unmarshal(sc.Bytes(), &r) == nil && len(r.ID) > 0 {
					resps[string(r.ID)] = r
				}
			}
			for i := 1; i <= pairs; i++ {
				cancelID := fmt.Sprintf("%d", i*2+1)
				startID := fmt.Sprintf("%d", i*2)
				cResp, ok := resps[cancelID]
				if !ok || cResp.Error != nil {
					t.Fatalf("pair %d: back-to-back cancel raced ahead of start: %+v", i, cResp)
				}
				sResp, ok := resps[startID]
				if !ok {
					t.Fatalf("pair %d: missing start response", i)
				}
				if tc.probeDelay > 0 {
					if sResp.Error == nil || !strings.Contains(sResp.Error.Message, "run-canceled-during-startup") {
						t.Fatalf("pair %d: start did not observe back-to-back cancel: %+v", i, sResp)
					}
				} else if sResp.Error != nil && !strings.Contains(sResp.Error.Message, "run-canceled-during-startup") {
					t.Fatalf("pair %d: unexpected start error: %+v", i, sResp)
				}
			}
			if tc.probeDelay > 0 {
				if raw, err := os.ReadFile(spawnMarker); err == nil {
					t.Fatalf("back-to-back canceled starts still spawned child process: %s", string(raw))
				}
			}
		})
	}
}

func TestAttachDuringStartupPreparationSucceedsAndStreamsLiveEvents(t *testing.T) {
	t.Run("startup-completes", func(t *testing.T) {
		probeEntered := make(chan struct{})
		probeRelease := make(chan struct{})
		var once sync.Once
		srv, _ := setupSlowCodexServer(t, func(ctx context.Context, args []string) (string, string, error) {
			for _, a := range args {
				if a == "info" {
					once.Do(func() { close(probeEntered) })
					<-probeRelease
					return `{"ServerVersion":"27.0.0","SecurityOptions":["name=rootless"]}`, "", nil
				}
			}
			return "", "unexpected", errors.New("unexpected")
		})
		// Replace fake docker with one that prints a line and exits cleanly so live stdout/exited events flow.
		binDir := filepath.Dir(strings.Split(os.Getenv("PATH"), ":")[0])
		_ = binDir
		firstPath := strings.Split(os.Getenv("PATH"), ":")[0]
		if err := os.WriteFile(filepath.Join(firstPath, "docker"), []byte("#!/bin/sh\necho HELLO_FROM_PREPARED_RUN\nexit 0\n"), 0o755); err != nil {
			t.Fatal(err)
		}

		startDone := make(chan error, 1)
		go func() {
			_, err := srv.Supervisor.Start(proto.AgentStartParams{
				RunID: "run-att-ok", EnvID: "ws-prep", ContainerID: "cid-prep",
				Backend: proto.BackendCodex, Prompt: "hi",
			})
			startDone <- err
		}()
		<-probeEntered

		// List sees run-att-ok AND Attach succeeds during startup preparation!
		listed := srv.Supervisor.List("ws-prep")
		if len(listed.Runs) != 1 || listed.Runs[0].RunID != "run-att-ok" {
			t.Fatalf("expected run-att-ok in List during preparation, got %+v", listed.Runs)
		}
		var evMu sync.Mutex
		var events []proto.AgentEvent
		evCh := make(chan proto.AgentEvent, 16)
		att, unsub, err := srv.Supervisor.Attach("run-att-ok", 0, func(ev proto.AgentEvent) {
			evMu.Lock()
			events = append(events, ev)
			evMu.Unlock()
			evCh <- ev
		})
		if err != nil {
			t.Fatalf("Attach during startup preparation failed: %v", err)
		}
		defer unsub()
		if att.State != proto.RunStatusAt(0) {
			t.Fatalf("expected running state from Attach during preparation, got %+v", att)
		}

		close(probeRelease)
		if err := <-startDone; err != nil {
			t.Fatalf("Start failed after probe release: %v", err)
		}
		deadline := time.After(3 * time.Second)
		var sawStarted, sawStdout, sawExited bool
		for !(sawStarted && sawStdout && sawExited) {
			select {
			case ev := <-evCh:
				switch ev.Kind {
				case "started":
					sawStarted = true
				case "stdout":
					if s, _ := ev.Data["text"].(string); strings.Contains(s, "HELLO_FROM_PREPARED_RUN") {
						sawStdout = true
					}
				case "exited":
					sawExited = true
				}
			case <-deadline:
				evMu.Lock()
				t.Fatalf("timed out waiting for live events after prepare-phase attach; got=%+v", events)
				evMu.Unlock()
			}
		}
	})

	t.Run("startup-canceled-emits-exited", func(t *testing.T) {
		probeEntered := make(chan struct{})
		var once sync.Once
		srv, _ := setupSlowCodexServer(t, func(ctx context.Context, args []string) (string, string, error) {
			for _, a := range args {
				if a == "info" {
					once.Do(func() { close(probeEntered) })
					<-ctx.Done()
					return "", "canceled", ctx.Err()
				}
			}
			return "", "unexpected", errors.New("unexpected")
		})
		startDone := make(chan error, 1)
		go func() {
			_, err := srv.Supervisor.Start(proto.AgentStartParams{
				RunID: "run-att-cancel", EnvID: "ws-prep", ContainerID: "cid-prep",
				Backend: proto.BackendCodex, Prompt: "hi",
			})
			startDone <- err
		}()
		<-probeEntered

		exitedCh := make(chan proto.AgentEvent, 4)
		_, unsub, err := srv.Supervisor.Attach("run-att-cancel", 0, func(ev proto.AgentEvent) {
			if ev.Kind == "exited" {
				exitedCh <- ev
			}
		})
		if err != nil {
			t.Fatalf("Attach during prep failed: %v", err)
		}
		defer unsub()
		if _, err := srv.Supervisor.Cancel(proto.AgentCancelParams{RunID: "run-att-cancel", Force: true}); err != nil {
			t.Fatalf("Cancel failed: %v", err)
		}
		<-startDone
		select {
		case ev := <-exitedCh:
			if ev.Data["state"] != string(proto.RunStatusAt(2)) {
				t.Fatalf("expected interrupted exited event for canceled startup, got %+v", ev)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for terminal exited event on prepare-phase subscriber")
		}
	})
}

func TestBackpressureBusyNeverBlocksTrailingListOrCancel(t *testing.T) {
	t.Run("async-sem-saturated", func(t *testing.T) {
		release := make(chan struct{})
		var releaseOnce sync.Once
		unlock := func() { releaseOnce.Do(func() { close(release) }) }
		defer unlock()
		tmp := t.TempDir()
		managedDir := filepath.Join(tmp, "managed")
		sb := sandbox.NewManager(managedDir, filepath.Join(tmp, "egress"), filepath.Join(tmp, "state"), &probeDockerRunner{
			fn: func(ctx context.Context, _ []string) (string, string, error) {
				select {
				case <-release:
					return "", "done", errors.New("exit 1")
				case <-ctx.Done():
					return "", "canceled", ctx.Err()
				}
			},
		})
		srv := &Server{Sandbox: sb, Supervisor: runner.NewSupervisor(), Syncer: syncer.New(managedDir)}

		inR, inW := io.Pipe()
		outR, outW := io.Pipe()
		done := make(chan error, 1)
		go func() {
			err := srv.ServeConn(context.Background(), inR, outW)
			_ = outW.Close()
			done <- err
		}()
		respCh := make(chan proto.Response, 64)
		go func() {
			br := bufio.NewReader(outR)
			for {
				line, err := br.ReadBytes('\n')
				if err != nil {
					close(respCh)
					return
				}
				var r proto.Response
				if json.Unmarshal(bytes.TrimSpace(line), &r) == nil {
					respCh <- r
				}
			}
		}()

		writeReq := func(v any) {
			raw, _ := json.Marshal(v)
			_, _ = inW.Write(append(raw, '\n'))
		}
		// Saturate all 32 asyncSem slots, then send 33rd slow sandbox.inspect (id=100) + fast agent.list (id=101).
		for i := 1; i <= 32; i++ {
			writeReq(map[string]any{"jsonrpc": "2.0", "id": i, "method": "sandbox.inspect", "params": map[string]any{"container_id": fmt.Sprintf("cid-%d", i)}})
		}
		writeReq(map[string]any{"jsonrpc": "2.0", "id": 100, "method": "sandbox.inspect", "params": map[string]any{"container_id": "cid-overflow"}})
		writeReq(map[string]any{"jsonrpc": "2.0", "id": 101, "method": "agent.list", "params": map[string]any{}})

		got := map[string]proto.Response{}
		deadline := time.After(1 * time.Second)
		for len(got) < 2 {
			select {
			case r, ok := <-respCh:
				if !ok {
					t.Fatalf("response stream closed early; got=%+v", got)
				}
				got[string(r.ID)] = r
			case <-deadline:
				t.Fatalf("timed out waiting for overflow busy + trailing agent.list; got=%+v", got)
			}
		}
		if r100 := got["100"]; r100.Error == nil || !strings.Contains(r100.Error.Message, "daemon-busy") {
			t.Fatalf("expected daemon-busy for 33rd slow RPC, got %+v", r100)
		}
		if r101 := got["101"]; r101.Error != nil {
			t.Fatalf("trailing agent.list failed behind saturated asyncSem: %+v", r101)
		}
		_ = inW.Close()
		unlock()
		for range respCh {
		}
		<-done
	})

	t.Run("profile-sync-queue-saturated", func(t *testing.T) {
		tmp := t.TempDir()
		gw := egress.NewGateway(shortRPCSock(t, "e.sock"))
		if err := gw.Start(); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = gw.Close(context.Background()) }()
		bf := &blockingFetcher{entered: make(chan struct{}), release: make(chan struct{})}
		sy := syncer.New(filepath.Join(tmp, "managed")).WithCacheDir(filepath.Join(tmp, "cache")).WithFetcher(bf)
		srv := &Server{Gateway: gw, Syncer: sy, Supervisor: runner.NewSupervisor()}

		inR, inW := io.Pipe()
		outR, outW := io.Pipe()
		done := make(chan error, 1)
		go func() {
			err := srv.ServeConn(context.Background(), inR, outW)
			_ = outW.Close()
			done <- err
		}()
		respCh := make(chan proto.Response, 64)
		go func() {
			br := bufio.NewReader(outR)
			for {
				line, err := br.ReadBytes('\n')
				if err != nil {
					close(respCh)
					return
				}
				var r proto.Response
				if json.Unmarshal(bytes.TrimSpace(line), &r) == nil {
					respCh <- r
				}
			}
		}()
		writeReq := func(v any) {
			raw, _ := json.Marshal(v)
			_, _ = inW.Write(append(raw, '\n'))
		}
		pSlow := proto.ProfileSyncParams{
			ProfileID: "p-q", Digest: "d1",
			Content: proto.ProfileContent{
				Plugins: []proto.PluginSpec{{Name: "plug-q", Backend: "opencode", SourceKind: "git", Source: "https://git.corp.internal/org/fake-q.git", Ref: "main"}},
			},
		}
		// 1st enters blockingFetcher; next 16 fill profileSyncCh buffer; 18th (id=200) MUST return daemon-busy immediately!
		writeReq(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "profile.sync", "params": pSlow})
		<-bf.entered
		for i := 2; i <= 17; i++ {
			writeReq(map[string]any{"jsonrpc": "2.0", "id": i, "method": "profile.sync", "params": proto.ProfileSyncParams{ProfileID: "p-q", Digest: fmt.Sprintf("d%d", i)}})
		}
		writeReq(map[string]any{"jsonrpc": "2.0", "id": 200, "method": "profile.sync", "params": proto.ProfileSyncParams{ProfileID: "p-q", Digest: "d-overflow"}})
		writeReq(map[string]any{"jsonrpc": "2.0", "id": 201, "method": "agent.list", "params": map[string]any{}})

		got := map[string]proto.Response{}
		deadline := time.After(1 * time.Second)
		for len(got) < 2 {
			select {
			case r, ok := <-respCh:
				if !ok {
					t.Fatalf("response stream closed early; got=%+v", got)
				}
				got[string(r.ID)] = r
			case <-deadline:
				t.Fatalf("timed out waiting for profile.sync busy + trailing agent.list; got=%+v", got)
			}
		}
		if r200 := got["200"]; r200.Error == nil || !strings.Contains(r200.Error.Message, "daemon-busy") {
			t.Fatalf("expected daemon-busy for overflowing profile.sync, got %+v", r200)
		}
		if r201 := got["201"]; r201.Error != nil {
			t.Fatalf("trailing agent.list failed behind saturated profileSyncCh: %+v", r201)
		}
		_ = inW.Close()
		close(bf.release)
		for range respCh {
		}
		<-done
	})
}
