package sandbox

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

var safeContainerIDRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$`)

func validateContainerID(containerID string) (string, error) {
	id := strings.TrimSpace(containerID)
	if !safeContainerIDRe.MatchString(id) {
		return "", errors.New("invalid-container-id")
	}
	return id, nil
}

// Start restarts an existing stopped managed sandbox container in place (`docker start`),
// preserving its container_id and generation (N-a) and refusing containers without agent-studio.managed=true (N2).
func (m *Manager) Start(ctx context.Context, containerID string) (proto.SandboxInspectResult, error) {
	id, err := validateContainerID(containerID)
	if err != nil {
		return proto.SandboxInspectResult{}, err
	}
	host, _ := m.resolveDockerHost(ctx)
	managedOut, inspectStderr, inspectErr := m.runner.Run(
		ctx,
		m.dockerBin,
		m.dockerArgs(host, "", "inspect", "--format", `{{index .Config.Labels "agent-studio.managed"}}`, "--", id)...,
	)
	if inspectErr != nil {
		if isDockerNotFoundError(inspectStderr) {
			return proto.SandboxInspectResult{
				Exists:      false,
				Running:     false,
				Status:      "missing",
				ContainerID: id,
			}, nil
		}
		return proto.SandboxInspectResult{}, fmt.Errorf("docker-inspect-failed: %s (%w)", strings.TrimSpace(inspectStderr), inspectErr)
	}
	if strings.TrimSpace(managedOut) != "true" {
		return proto.SandboxInspectResult{}, errors.New("container-not-managed: refusing to start container without agent-studio.managed=true label")
	}
	_, stderr, err := m.runner.Run(ctx, m.dockerBin, m.dockerArgs(host, "", "start", "--", id)...)
	if err != nil {
		if isDockerNotFoundError(stderr) {
			return proto.SandboxInspectResult{
				Exists:      false,
				Running:     false,
				Status:      "missing",
				ContainerID: id,
			}, nil
		}
		return proto.SandboxInspectResult{}, fmt.Errorf("docker-start-failed: %s (%w)", strings.TrimSpace(stderr), err)
	}
	return m.Inspect(ctx, id)
}
