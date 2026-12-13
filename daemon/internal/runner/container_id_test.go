package runner

import (
	"context"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

// A container id is placed before argv in `docker exec`; one that starts with "-" must never reach docker.
func TestBuildCommandRejectsFlagLikeContainerID(t *testing.T) {
	managed := t.TempDir()
	for _, id := range []string{"--privileged", "-u", "a b"} {
		p := proto.AgentStartParams{ContainerID: id, Workdir: "/workspace", Prompt: "hello"}
		if _, err := buildCommand(context.Background(), p, proto.BackendDsh, []string{"dsh"}, managed, "", "", nil, nil); err == nil {
			t.Errorf("container id %q: expected invalid-container-id", id)
		}
	}
}
