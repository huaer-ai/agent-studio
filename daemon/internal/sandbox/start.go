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

func (m *Manager) validateWorkspaceMount(raw string, params proto.SandboxInspectParams, meta parsedInspectLine) error {
	var mounts []struct {
		Type, Source, Destination string
		RW                        *bool
	}
	if err := json.Unmarshal([]byte(raw), &mounts); err != nil {
		return fmt.Errorf("%w: invalid mount metadata: %v", ErrUnsafeSandboxRoot, err)
	}
	var source string
	mountRW := true
	for _, mount := range mounts {
		if mount.Destination != "/workspace" {
			continue
		}
		if source != "" || mount.Type != "bind" || !filepath.IsAbs(mount.Source) {
			return fmt.Errorf("%w: expected a single workspace bind mount", ErrUnsafeSandboxRoot)
		}
		source = mount.Source
		mountRW = mount.RW == nil || *mount.RW
	}
	if source == "" {
		return fmt.Errorf("%w: workspace bind mount missing", ErrUnsafeSandboxRoot)
	}
	return m.validateMountForInspect(source, mountRW, meta, params)
}
