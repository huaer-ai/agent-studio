package runner

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"testing"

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
		})
	}
}
