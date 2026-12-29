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
	var egressSource string
	egressRW := false
	egressSeen := false
	for _, mount := range mounts {
		switch mount.Destination {
		case "/workspace":
			if source != "" || mount.Type != "bind" || !filepath.IsAbs(mount.Source) {
				return fmt.Errorf("%w: expected a single workspace bind mount", ErrUnsafeSandboxRoot)
			}
			source = mount.Source
			mountRW = mount.RW == nil || *mount.RW
		case "/run/agent-studio":
			if egressSeen || mount.Type != "bind" || !filepath.IsAbs(mount.Source) {
				return fmt.Errorf("%w: expected a single egress socket bind mount", ErrUnsafeSandboxRoot)
			}
			egressSeen = true
			egressSource = mount.Source
			egressRW = mount.RW == nil || *mount.RW
		}
	}
	if source == "" {
		return fmt.Errorf("%w: workspace bind mount missing", ErrUnsafeSandboxRoot)
	}
	if meta.hasNetworkMode || egressSeen {
		if !egressSeen {
			return fmt.Errorf("%w: egress socket bind mount (/run/agent-studio) missing", ErrUnsafeSandboxRoot)
		}
		if egressRW {
			return fmt.Errorf("%w: egress socket bind mount (/run/agent-studio) must be read-only", ErrUnsafeSandboxRoot)
		}
		wantRO := params.WorkspaceReadOnly || meta.labelReadOnly
		expectedEgress := m.egressSocketDir
		if wantRO {
			expectedEgress = m.egressROSocketDir
		}
		if strings.TrimSpace(expectedEgress) == "" {
			return fmt.Errorf("%w: expected egress socket directory not configured", ErrUnsafeSandboxRoot)
		}
		actualEgress, aErr := evalExistingPrefix(egressSource)
		expEgress, eErr := evalExistingPrefix(expectedEgress)
		if aErr != nil || eErr != nil || actualEgress != expEgress {
			return fmt.Errorf("%w: egress socket mount source mismatch", ErrUnsafeSandboxRoot)
		}
	}
	return m.validateMountForInspect(source, mountRW, meta, params)
}

// Inspect returns the status of a managed sandbox container.
// Only an explicit Docker not-found error reports Exists=false; daemon restarts, socket errors, or timeouts return an error.
func (m *Manager) Inspect(ctx context.Context, containerID string) (proto.SandboxInspectResult, error) {
	return m.InspectWithGuard(ctx, proto.SandboxInspectParams{ContainerID: containerID})
}

func (m *Manager) InspectWithGuard(ctx context.Context, params proto.SandboxInspectParams) (proto.SandboxInspectResult, error) {
	return m.inspectWithGuard(ctx, params, "")
}

// VerifyContainerForExec validates that containerID is a running, agent-studio-managed, --network none
// container with intact workspace and egress mounts (and matching env_id when supplied) before `docker exec` (DAEMON-SEC-03).
func (m *Manager) VerifyContainerForExec(ctx context.Context, containerID, expectedEnvID string) (proto.SandboxInspectResult, error) {
	res, err := m.inspectWithGuard(ctx, proto.SandboxInspectParams{ContainerID: containerID}, expectedEnvID)
	if err != nil {
		return proto.SandboxInspectResult{}, err
	}
	if !res.Exists {
		return proto.SandboxInspectResult{}, fmt.Errorf("container-not-managed: container %s not found", containerID)
	}
	if !res.Running {
		return proto.SandboxInspectResult{}, fmt.Errorf("container-not-running: container %s status=%s", containerID, res.Status)
	}
	return res, nil
}

func (m *Manager) inspectWithGuard(ctx context.Context, params proto.SandboxInspectParams, expectedEnvID string) (proto.SandboxInspectResult, error) {
	id, err := validateContainerID(params.ContainerID)
	if err != nil {
		return proto.SandboxInspectResult{}, err
	}
	host, _ := m.resolveDockerHost(ctx)
	out, stderr, err := m.runner.Run(ctx, m.dockerBin, m.dockerArgs(host, "", "inspect", "--format", inspectFormatWithReadOnly, "--", id)...)
	if err != nil {
		if isDockerNotFoundError(stderr) {
			return proto.SandboxInspectResult{Exists: false, Running: false, Status: "missing", ContainerID: id}, nil
		}
		return proto.SandboxInspectResult{}, fmt.Errorf("docker-inspect-failed: %s (%w)", strings.TrimSpace(stderr), err)
	}
	meta, ok := parseInspectOutput(out)
	if !ok || !meta.managed {
		return proto.SandboxInspectResult{}, errors.New("container-not-managed: expected agent-studio.managed=true")
	}
	if wantEnv := strings.TrimSpace(expectedEnvID); wantEnv != "" && meta.containerEnvID != "" && meta.containerEnvID != wantEnv {
		return proto.SandboxInspectResult{}, fmt.Errorf("%w: container env_id %q does not match expected %q", ErrUnsafeSandboxRoot, meta.containerEnvID, wantEnv)
	}
	if meta.hasNetworkMode && meta.networkMode != "none" {
		return proto.SandboxInspectResult{}, fmt.Errorf("%w: container network_mode must be none (got %q)", ErrUnsafeSandboxRoot, meta.networkMode)
	}
	if err := m.validateWorkspaceMount(meta.mountsJSON, params, meta); err != nil {
		return proto.SandboxInspectResult{}, err
	}
	if m.previewPrepare != nil && meta.running && safeIDRe.MatchString(meta.containerEnvID) {
		_, _ = m.previewPrepare(meta.containerEnvID)
	}
	return proto.SandboxInspectResult{
		Exists:            true,
		Running:           meta.running,
		Status:            meta.status,
		ContainerID:       id,
		Image:             meta.image,
		WorkspaceReadOnly: meta.labelReadOnly,
	}, nil
}
