package rpc

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/hostexec"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/runner"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
)

type switchingContextRunner struct {
	activeEndpoint string
	calls          [][]string
}

func (r *switchingContextRunner) Run(_ context.Context, name string, args ...string) (string, string, error) {
	r.calls = append(r.calls, append([]string{name}, args...))
	sub := args[0]
	for i := 0; i < len(args); {
		if (args[i] == "-H" || args[i] == "--config") && i+1 < len(args) {
			i += 2
			continue
		}
		sub = args[i]
		break
	}
	switch sub {
	case "context":
		return r.activeEndpoint + "\n", "", nil
	case "info":
		return "29.4.3|[name=rootless]", "", nil
	case "run":
		return "cid-pinned-a\n", "", nil
	case "inspect":
		return `true|running|true|[{"Type":"bind","Source":"/srv/project","Destination":"/workspace"}]`, "", nil
	case "rm":
		return "cid-pinned-a\n", "", nil
	default:
		return "", "unexpected", errors.New("unexpected")
	}
}

func TestPinnedDockerEngineSharedAcrossCreateInspectAgentAndHostExecAfterContextSwitch(t *testing.T) {
	t.Setenv("DOCKER_HOST", "")
	const engineA = "unix:///run/user/1000/docker-a.sock"
	const engineB = "unix:///run/user/1000/docker-b.sock"

	dir := t.TempDir()
	fakeDocker := &switchingContextRunner{activeEndpoint: engineA}
	sb := sandbox.NewManager(dir+"/managed", dir+"/egress", dir+"/state", fakeDocker)
	sup := runner.NewSupervisor().WithDockerHost(sb.DockerHost)
	execMgr := hostexec.NewManager().WithDockerHost(sb.DockerHost)

	// 1. Create sandbox while active docker context is engine A -> pins engine A.
	created, err := sb.Create(context.Background(), proto.SandboxCreateParams{
		EnvID:         "ws-pin",
		WorkspaceRoot: "/srv/project",
		Image:         "ghcr.io/org/sandbox:v1",
	})
	if err != nil || created.ContainerID != "cid-pinned-a" {
		t.Fatalf("Create failed: res=%+v err=%v", created, err)
	}

	// 2. Host operator switches active docker context from A to B while daemon is still running!
	fakeDocker.activeEndpoint = engineB

	// 3. Inspect MUST still pin engine A.
	if insp, err := sb.Inspect(context.Background(), created.ContainerID); err != nil || !insp.Exists {
		t.Fatalf("Inspect failed: %+v err=%v", insp, err)
	}
	lastInspect := fakeDocker.calls[len(fakeDocker.calls)-1]
	if !slices.Contains(lastInspect, "-H") || !slices.Contains(lastInspect, engineA) || slices.Contains(lastInspect, engineB) {
		t.Fatalf("Inspect did not keep pinned engine A: %v", lastInspect)
	}

	// 4. Agent runner `docker exec` MUST also pin engine A (NOT B).
	agentCmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		Backend:     proto.BackendClaudeCode,
		ContainerID: created.ContainerID,
		Workdir:     "/workspace",
		Prompt:      "hello",
	})
	if err != nil {
		t.Fatalf("runner BuildCommand failed: %v", err)
	}
	agentJoined := strings.Join(agentCmd.Args, " ")
	if !strings.HasPrefix(agentJoined, "docker -H "+engineA+" exec -i ") || strings.Contains(agentJoined, engineB) {
		t.Fatalf("runner docker exec must use pinned engine A, got: %s", agentJoined)
	}

	// 5. Terminal / data-plane `hostexec.Manager` `docker exec` MUST also pin engine A (NOT B).
	termCmd, err := execMgr.BuildCommand(hostexec.StartParams{
		ID:          "exec-1",
		ContainerID: created.ContainerID,
		Cwd:         "/workspace",
		Argv:        []string{"/bin/sh", "-c", "pwd"},
	})
	if err != nil {
		t.Fatalf("hostexec BuildCommand failed: %v", err)
	}
	termJoined := strings.Join(termCmd.Args, " ")
	if !strings.HasPrefix(termJoined, "docker -H "+engineA+" exec -i ") || strings.Contains(termJoined, engineB) {
		t.Fatalf("hostexec docker exec must use pinned engine A, got: %s", termJoined)
	}

	// 6. Remove MUST still pin engine A.
	if rm, err := sb.Remove(context.Background(), created.ContainerID, true); err != nil || !rm.Removed {
		t.Fatalf("Remove failed: %+v err=%v", rm, err)
	}
	lastRm := fakeDocker.calls[len(fakeDocker.calls)-1]
	if !slices.Contains(lastRm, engineA) || slices.Contains(lastRm, engineB) {
		t.Fatalf("Remove did not keep pinned engine A: %v", lastRm)
	}
}
