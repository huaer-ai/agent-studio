package runner

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

func TestDisconnectedSubscriberReplaysTerminalStateAfterStartupCancelOrFailure(t *testing.T) {
	for _, tc := range []struct {
		name      string
		cancelRun bool
		wantState proto.WireRunStatus
	}{
		{name: "startup-canceled", cancelRun: true, wantState: proto.RunStatusAt(2)},
		{name: "startup-failed", cancelRun: false, wantState: proto.RunStatusAt(3)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tmp := t.TempDir()
			managedDir := filepath.Join(tmp, "managed")
			stateRoot := filepath.Join(tmp, "state")
			if _, _, err := syncer.New(managedDir).Sync("p-rep", "d1", proto.ProfileContent{
				MCPServers: map[string]proto.MCPServerSpec{"r": {Transport: "stdio", Command: "node", Args: []string{"s.mjs"}}},
			}); err != nil {
				t.Fatal(err)
			}
			probeEntered := make(chan struct{})
			probeRelease := make(chan struct{})
			var once sync.Once
			sb := sandbox.NewManager(managedDir, filepath.Join(tmp, "egress"), stateRoot, &fakeDockerRunner{
				fn: func(ctx context.Context, args []string) (string, string, error) {
					for _, a := range args {
						if a == "info" {
							once.Do(func() { close(probeEntered) })
							select {
							case <-ctx.Done():
								return "", "canceled", ctx.Err()
							case <-probeRelease:
								return "", "docker-down", errors.New("exit 1")
							}
						}
					}
					return "", "unexpected", errors.New("unexpected")
				},
			})
			sup := NewSupervisor().WithManagedDir(managedDir).WithSandboxCodexSetup(sb.EnsureCodexConfig)

			runID := "run-replay-" + tc.name
			res, err := sup.ReserveStart(proto.AgentStartParams{
				RunID: runID, EnvID: "ws-rep", ContainerID: "cid-rep",
				Backend: proto.BackendCodex, Prompt: "hi",
			})
			if err != nil {
				t.Fatal(err)
			}

			done := make(chan error, 1)
			go func() {
				_, runErr := sup.RunReserved(res)
				done <- runErr
			}()
			<-probeEntered

			// Continuously poll Attach across the starting -> terminal transition to prove ZERO visibility gap!
			stopPoll := make(chan struct{})
			var pollErr error
			var pollWG sync.WaitGroup
			pollWG.Add(1)
			go func() {
				defer pollWG.Done()
				for {
					select {
					case <-stopPoll:
						return
					default:
						if _, _, aErr := sup.Attach(runID, 0, nil); aErr != nil && pollErr == nil {
							pollErr = aErr
						}
					}
				}
			}()

			if tc.cancelRun {
				if _, err := sup.Cancel(proto.AgentCancelParams{RunID: runID, Force: true}); err != nil {
					t.Fatal(err)
				}
				defer close(probeRelease)
			} else {
				close(probeRelease)
			}
			if runErr := <-done; runErr == nil {
				t.Fatal("expected startup error")
			}
			close(stopPoll)
			pollWG.Wait()
			if pollErr != nil {
				t.Fatalf("visibility gap during starting -> terminal transition: Attach failed with %v", pollErr)
			}

			// Reconnected subscriber calling Attach AFTER startup already failed/canceled MUST still replay exited!
			att, unsub, err := sup.Attach(runID, 0, nil)
			if err != nil {
				t.Fatalf("reconnected Attach after %s got error instead of terminal replay: %v", tc.name, err)
			}
			if unsub != nil {
				unsub()
			}
			if att.State != tc.wantState || att.LastSeq == 0 || len(att.Events) == 0 {
				t.Fatalf("expected terminal state=%s with replayed exited event, got %+v", tc.wantState, att)
			}
			last := att.Events[len(att.Events)-1]
			if last.Kind != "exited" || last.Data["state"] != string(tc.wantState) {
				t.Fatalf("expected terminal exited event with state=%s, got %+v", tc.wantState, last)
			}
			if tc.cancelRun && !strings.Contains(last.Data["error"].(string), "run-canceled-during-startup") {
				t.Fatalf("expected startup cancel reason in exited event, got %+v", last)
			}
			// List must stay active-only (aborted startups live in replay-only abortedRuns).
			if len(sup.List("ws-rep").Runs) != 0 {
				t.Fatalf("expected active List to stay empty after aborted startup, got %+v", sup.List("ws-rep").Runs)
			}
		})
	}
}

func TestDisconnectedSubscriberReplaysTerminalStateAfterACPHandshakeFailure(t *testing.T) {
	dir := t.TempDir()
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	failShim := `#!/bin/sh
while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      if [ "$FAIL_MODE" = "exit0" ]; then
        exit 0
      elif [ "$FAIL_MODE" = "init" ]; then
        printf '{"jsonrpc":"2.0","id":"%s","error":{"code":-32602,"message":"bad init"}}\n' "$rid"
      else
        printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid"
      fi
      ;;
    *'"method":"session/load"'*)
      printf '{"jsonrpc":"2.0","id":"%s","error":{"code":-32602,"message":"session not found"}}\n' "$rid"
      ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(failShim), 0o755); err != nil {
		t.Fatalf("write fail shim: %v", err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	sup := NewSupervisor()

	for _, tc := range []struct {
		name      string
		runID     string
		mode      string
		resumeID  string
		wantSub   string
	}{
		{name: "initialize-fail", runID: "run-acp-rep-init", mode: "init", wantSub: "acp-initialize-failed"},
		{name: "initialize-exit0", runID: "run-acp-rep-exit0", mode: "exit0", wantSub: "acp-initialize-failed"},
		{name: "session-load-fail", runID: "run-acp-rep-resume", mode: "resume", resumeID: "stale-ses", wantSub: "acp-session-resume-failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := sup.Start(proto.AgentStartParams{
				RunID: tc.runID, EnvID: "ws-acp-replay", Backend: proto.BackendOpencode,
				Workdir: dir, NativeSessionID: tc.resumeID, Env: map[string]string{"FAIL_MODE": tc.mode},
			}); err == nil || !strings.Contains(err.Error(), tc.wantSub) {
				t.Fatalf("expected %s error, got: %v", tc.wantSub, err)
			}
			// Give monitor() goroutine time to reap the killed child and prove no duplicate exited is appended.
			time.Sleep(50 * time.Millisecond)

			if len(sup.List("ws-acp-replay").Runs) != 0 {
				t.Fatalf("List must exclude aborted ACP run, got: %+v", sup.List("ws-acp-replay").Runs)
			}
			att, unsub, err := sup.Attach(tc.runID, 0, nil)
			if err != nil {
				t.Fatalf("reconnected Attach after ACP %s must replay terminal failure, got error: %v", tc.name, err)
			}
			if unsub != nil {
				unsub()
			}
			if att.State != proto.RunStatusAt(3) {
				t.Fatalf("expected failed state, got %+v", att)
			}
			exitedCount := 0
			var lastExited proto.AgentEvent
			for _, ev := range att.Events {
				if ev.Kind == "exited" {
					exitedCount++
					lastExited = ev
				}
			}
			if exitedCount != 1 {
				t.Fatalf("expected exactly 1 exited event, got %d (%+v)", exitedCount, att.Events)
			}
			if lastExited.Data["state"] != string(proto.RunStatusAt(3)) || !strings.Contains(lastExited.Data["error"].(string), tc.wantSub) {
				t.Fatalf("expected exited with state=failed and %s, got %+v", tc.wantSub, lastExited)
			}
			if lastExited.Data["exit_code"] == 0 || lastExited.Data["exit_code"] == float64(0) {
				t.Fatalf("failed ACP handshake must NEVER publish exit_code=0, got %+v", lastExited)
			}
			cancelRes, err := sup.Cancel(proto.AgentCancelParams{RunID: tc.runID})
			if err != nil || cancelRes.State != proto.RunStatusAt(3) {
				t.Fatalf("expected idempotent Cancel returning failed state, got res=%+v err=%v", cancelRes, err)
			}
		})
	}
}
