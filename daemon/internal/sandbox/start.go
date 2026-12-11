package sandbox

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

// Start restarts an existing stopped sandbox container in place (`docker start`), preserving its container_id and generation (N-a).
func (m *Manager) Start(ctx context.Context, containerID string) (proto.SandboxInspectResult, error) {
	if strings.TrimSpace(containerID) == "" {
		return proto.SandboxInspectResult{}, errors.New("container_id required")
	}
	host, _ := m.resolveDockerHost(ctx)
	_, stderr, err := m.runner.Run(ctx, m.dockerBin, m.dockerArgs(host, "", "start", containerID)...)
	if err != nil {
		if isDockerNotFoundError(stderr) {
			return proto.SandboxInspectResult{
				Exists:      false,
				Running:     false,
				Status:      "missing",
				ContainerID: containerID,
			}, nil
		}
		return proto.SandboxInspectResult{}, fmt.Errorf("docker-start-failed: %s (%w)", strings.TrimSpace(stderr), err)
	}
	return m.Inspect(ctx, containerID)
}
