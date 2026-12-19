package sandbox

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func validateContainerID(containerID string) (string, error) {
	id := strings.TrimSpace(containerID)
	if !proto.ValidContainerID(id) {
		return "", errors.New("invalid-container-id")
	}
	return id, nil
}

// Start restarts an existing stopped managed sandbox container in place (`docker start`),
// preserving its container_id and generation (N-a) and refusing containers without agent-studio.managed=true (N2).
func (m *Manager) Start(ctx context.Context, containerID string) (proto.SandboxInspectResult, error) {
	return m.StartWithGuard(ctx, proto.SandboxInspectParams{ContainerID: containerID})
}

func (m *Manager) StartWithGuard(ctx context.Context, params proto.SandboxInspectParams) (proto.SandboxInspectResult, error) {
	inspected, err := m.InspectWithGuard(ctx, params)
	if err != nil || !inspected.Exists {
		return inspected, err
	}
	id := inspected.ContainerID
	host, _ := m.resolveDockerHost(ctx)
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
	return m.InspectWithGuard(ctx, params)
}

func (m *Manager) validateWorkspaceMount(raw string, params proto.SandboxInspectParams, containerEnvID string) error {
	var mounts []struct{ Type, Source, Destination string }
	if err := json.Unmarshal([]byte(raw), &mounts); err != nil {
		return fmt.Errorf("%w: invalid mount metadata: %v", ErrUnsafeSandboxRoot, err)
	}
	var source string
	for _, mount := range mounts {
		if mount.Destination != "/workspace" {
			continue
		}
		if source != "" || mount.Type != "bind" || !filepath.IsAbs(mount.Source) {
			return fmt.Errorf("%w: expected a single workspace bind mount", ErrUnsafeSandboxRoot)
		}
		source = mount.Source
	}
	if source == "" {
		return fmt.Errorf("%w: workspace bind mount missing", ErrUnsafeSandboxRoot)
	}
	actual, err := m.ValidateWorkspaceRootForEnv(containerEnvID, source, "", params.ProtectedRoots...)
	if err != nil || params.WorkspaceRoot == "" {
		return err
	}
	expected, err := m.ValidateWorkspaceRootForEnv(containerEnvID, params.WorkspaceRoot, "", params.ProtectedRoots...)
	if err != nil || actual != expected {
		return fmt.Errorf("%w: workspace mount no longer matches the registered root", ErrUnsafeSandboxRoot)
	}
	return nil
}
