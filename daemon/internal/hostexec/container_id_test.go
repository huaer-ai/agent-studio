package hostexec

import "testing"

// A container id is placed before argv in `docker exec`; one that starts with "-" must never reach docker.
func TestBuildCommandRejectsFlagLikeContainerID(t *testing.T) {
	mgr := NewManager()
	for _, id := range []string{"--privileged", "-u", "--user=0", "a b", "cid;rm"} {
		if _, err := mgr.BuildCommand(StartParams{ID: "p-1", Argv: []string{"id"}, ContainerID: id}); err == nil {
			t.Errorf("container id %q: expected invalid-container-id", id)
		}
	}
	cmd, err := mgr.BuildCommand(StartParams{ID: "p-1", Argv: []string{"id"}, ContainerID: "agent-studio-ws-1"})
	if err != nil {
		t.Fatalf("valid container id rejected: %v", err)
	}
	if got := cmd.Args[len(cmd.Args)-2]; got != "agent-studio-ws-1" {
		t.Fatalf("expected container id right before argv, got %q in %v", got, cmd.Args)
	}
}
