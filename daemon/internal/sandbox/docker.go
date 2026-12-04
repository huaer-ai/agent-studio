// Package sandbox manages Docker --network none containers with external Egress Gateway UDS mounts (I10, Q11=B).
package sandbox

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

// CommandRunner abstracts exec.CommandContext so Docker invocation arguments are 100% unit-testable.
type CommandRunner interface {
	Run(ctx context.Context, name string, args ...string) (stdout, stderr string, err error)
}

// StdinCommandRunner optionally supplies stdin bytes (used for transient `docker login --password-stdin`).
type StdinCommandRunner interface {
	RunWithStdin(ctx context.Context, stdin, name string, args ...string) (stdout, stderr string, err error)
}

type execRunner struct{}

func (execRunner) Run(ctx context.Context, name string, args ...string) (string, string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	var out, errBuf bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errBuf
	err := cmd.Run()
	return out.String(), errBuf.String(), err
}

func (execRunner) RunWithStdin(ctx context.Context, stdin, name string, args ...string) (string, string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Stdin = strings.NewReader(stdin)
	var out, errBuf bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errBuf
	err := cmd.Run()
	return out.String(), errBuf.String(), err
}

var safeIDRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$`)

// Manager drives Docker container lifecycle on the execution host.
type Manager struct {
	dockerBin        string
	managedConfigDir string
	egressSocketDir  string
	stateRoot        string
	runner           CommandRunner
}

// NewManager creates a Docker sandbox manager.
func NewManager(managedConfigDir, egressSocketDir, stateRoot string, runner CommandRunner) *Manager {
	if runner == nil {
		runner = execRunner{}
	}
	return &Manager{
		dockerBin:        "docker",
		managedConfigDir: managedConfigDir,
		egressSocketDir:  egressSocketDir,
		stateRoot:        stateRoot,
		runner:           runner,
	}
}

// Probe checks Docker daemon availability and detects Rootless Docker (Q11=B).
func (m *Manager) Probe(ctx context.Context) proto.DockerInfo {
	out, _, err := m.runner.Run(ctx, m.dockerBin, "info", "--format", "{{.ServerVersion}}|{{.SecurityOptions}}")
	if err != nil {
		return proto.DockerInfo{Available: false}
	}
	parts := strings.SplitN(strings.TrimSpace(out), "|", 2)
	version := strings.TrimSpace(parts[0])
	rootless := len(parts) > 1 && strings.Contains(strings.ToLower(parts[1]), "rootless")
	return proto.DockerInfo{
		Available:     true,
		Rootless:      rootless,
		ServerVersion: version,
	}
}

// BuildCreateArgs constructs the exact hardened docker run arguments (I10: --network none, :ro managed config, UDS mount, zero secrets).
func (m *Manager) BuildCreateArgs(p proto.SandboxCreateParams, agentStateDir string) ([]string, error) {
	if !safeIDRe.MatchString(p.EnvID) {
		return nil, errors.New("invalid env_id")
	}
	var workspaceMount string
	if strings.TrimSpace(p.WorkspaceVolume) != "" {
		if !safeIDRe.MatchString(p.WorkspaceVolume) {
			return nil, errors.New("invalid workspace_volume")
		}
		workspaceMount = p.WorkspaceVolume + ":/workspace:rw"
	} else {
		if p.WorkspaceRoot == "" || !filepath.IsAbs(p.WorkspaceRoot) {
			return nil, errors.New("workspace_root must be an absolute path")
		}
		workspaceMount = p.WorkspaceRoot + ":/workspace:rw"
	}
	if strings.TrimSpace(p.Image) == "" {
		return nil, errors.New("sandbox image is required")
	}

	cpus := p.CPUs
	if cpus <= 0 {
		cpus = 2
	}
	memMB := p.MemoryMB
	if memMB < 256 {
		memMB = 2048
	}
	pids := p.PIDsLimit
	if pids < 32 {
		pids = 256
	}

	containerName := "agent-studio-" + p.EnvID
	args := []string{
		"run", "-d",
		"--name", containerName,
		"--label", "agent-studio.managed=true",
		"--label", "agent-studio.env_id=" + p.EnvID,
	}
	if strings.TrimSpace(p.Owner) != "" {
		args = append(args, "--label", "agent-studio.owner="+strings.TrimSpace(p.Owner))
	}
	if p.Generation > 0 {
		args = append(args, "--label", "agent-studio.generation="+strconv.Itoa(p.Generation))
	}
	args = append(args,
		// I10: mandatory zero container network interface; all egress goes through host-mounted UDS.
		"--network", "none",
		"--cap-drop", "ALL",
		"--security-opt", "no-new-privileges:true",
		"--cpus", strconv.FormatFloat(cpus, 'f', -1, 64),
		"--memory", fmt.Sprintf("%dm", memMB),
		"--pids-limit", strconv.Itoa(pids),
		"-w", "/workspace",
		// Project workspace (rw)
		"-v", workspaceMount,
		// Host managed non-secret config/skills/plugins/mcp (read-only)
		"-v", m.managedConfigDir+":/etc/agent-studio/managed:ro",
		// Container-external Egress Gateway UDS directory ONLY (zero proxy rules or secrets inside)
		"-v", m.egressSocketDir+":/run/agent-studio:rw",
		// Persistent per-sandbox backend native state (e.g. .claude/ session state survives image rebuild without touching host $HOME)
		"-v", agentStateDir+":/var/lib/agent-studio/state:rw",
		// Only safe non-secret structural environment variables enter the container.
		"-e", "HOME=/var/lib/agent-studio/state",
		"-e", "AGENT_STUDIO_EGRESS_SOCK=/run/agent-studio/egress.sock",
		"-e", "AGENT_STUDIO_MANAGED_DIR=/etc/agent-studio/managed",
		"-e", "AGENT_STUDIO_STATE_DIR=/var/lib/agent-studio/state",
		"-e", "HTTP_PROXY=http://127.0.0.1:18080",
		"-e", "HTTPS_PROXY=http://127.0.0.1:18080",
		"-e", "NO_PROXY=127.0.0.1,localhost",
		p.Image,
	)
	return args, nil
}

// Create starts a new isolated sandbox container.
func (m *Manager) Create(ctx context.Context, p proto.SandboxCreateParams) (proto.SandboxCreateResult, error) {
	info := m.Probe(ctx)
	if !info.Available {
		return proto.SandboxCreateResult{}, errors.New("docker-unavailable")
	}
	if p.RegistryAuth != nil && p.RegistryAuth.Server != "" && p.RegistryAuth.Password != "" {
		if err := m.loginRegistry(ctx, p.RegistryAuth); err != nil {
			return proto.SandboxCreateResult{}, err
		}
	}
	agentStateDir := filepath.Join(m.stateRoot, "sandboxes", p.EnvID, "agent-state")
	if err := os.MkdirAll(agentStateDir, 0o700); err != nil {
		return proto.SandboxCreateResult{}, err
	}
	if err := os.MkdirAll(m.managedConfigDir, 0o750); err != nil {
		return proto.SandboxCreateResult{}, err
	}
	if err := os.MkdirAll(m.egressSocketDir, 0o750); err != nil {
		return proto.SandboxCreateResult{}, err
	}
	args, err := m.BuildCreateArgs(p, agentStateDir)
	if err != nil {
		return proto.SandboxCreateResult{}, err
	}
	out, stderr, err := m.runner.Run(ctx, m.dockerBin, args...)
	if err != nil {
		return proto.SandboxCreateResult{}, fmt.Errorf("docker run failed: %s (%w)", strings.TrimSpace(stderr), err)
	}
	cid := strings.TrimSpace(out)
	return proto.SandboxCreateResult{
		EnvID:             p.EnvID,
		ContainerID:       cid,
		NetworkMode:       "none",
		Rootless:          info.Rootless,
		EgressSocketMount: "/run/agent-studio/egress.sock",
		AgentStateDir:     agentStateDir,
	}, nil
}

func (m *Manager) loginRegistry(ctx context.Context, auth *proto.RegistryAuth) error {
	loginArgs := []string{"login", auth.Server, "--username", auth.Username, "--password-stdin"}
	var stderr string
	var err error
	if sr, ok := m.runner.(StdinCommandRunner); ok {
		_, stderr, err = sr.RunWithStdin(ctx, auth.Password+"\n", m.dockerBin, loginArgs...)
	} else {
		_, stderr, err = m.runner.Run(ctx, m.dockerBin, loginArgs...)
	}
	if err != nil {
		return fmt.Errorf("docker login %s failed: %s (%w)", auth.Server, strings.TrimSpace(stderr), err)
	}
	return nil
}

// Inspect checks whether containerID still exists and is running (used by Q3=B startup reconcile).
func (m *Manager) Inspect(ctx context.Context, containerID string) (proto.SandboxInspectResult, error) {
	if strings.TrimSpace(containerID) == "" {
		return proto.SandboxInspectResult{}, errors.New("container_id required")
	}
	out, _, err := m.runner.Run(ctx, m.dockerBin, "inspect", "--format", "{{.State.Running}}|{{.State.Status}}", containerID)
	if err != nil {
		return proto.SandboxInspectResult{
			Exists:      false,
			Running:     false,
			Status:      "missing",
			ContainerID: containerID,
		}, nil
	}
	parts := strings.SplitN(strings.TrimSpace(out), "|", 2)
	running := len(parts) > 0 && parts[0] == "true"
	status := "unknown"
	if len(parts) > 1 {
		status = parts[1]
	}
	return proto.SandboxInspectResult{
		Exists:      true,
		Running:     running,
		Status:      status,
		ContainerID: containerID,
	}, nil
}

// List enumerates all Docker containers labeled agent-studio.managed=true (Q3=B, E12).
func (m *Manager) List(ctx context.Context) (proto.SandboxListResult, error) {
	out, stderr, err := m.runner.Run(
		ctx,
		m.dockerBin,
		"ps", "-a",
		"--filter", "label=agent-studio.managed=true",
		"--format", "{{.ID}}|{{.Label \"agent-studio.env_id\"}}|{{.State}}|{{.Label \"agent-studio.owner\"}}|{{.Label \"agent-studio.generation\"}}",
	)
	if err != nil {
		return proto.SandboxListResult{}, fmt.Errorf("docker ps failed: %s (%w)", strings.TrimSpace(stderr), err)
	}
	entries := make([]proto.SandboxListEntry, 0)
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.Split(line, "|")
		if len(parts) < 3 {
			continue
		}
		status := strings.TrimSpace(parts[2])
		entry := proto.SandboxListEntry{
			ContainerID: strings.TrimSpace(parts[0]),
			EnvID:       strings.TrimSpace(parts[1]),
			Running:     strings.EqualFold(status, "running"),
			Status:      status,
		}
		if len(parts) >= 4 {
			entry.Owner = strings.TrimSpace(parts[3])
		}
		if len(parts) >= 5 {
			if gen, parseErr := strconv.Atoi(strings.TrimSpace(parts[4])); parseErr == nil {
				entry.Generation = gen
			}
		}
		entries = append(entries, entry)
	}
	return proto.SandboxListResult{Containers: entries}, nil
}

// Remove stops and deletes a sandbox container.
func (m *Manager) Remove(ctx context.Context, containerID string, force bool) (proto.SandboxRemoveResult, error) {
	if strings.TrimSpace(containerID) == "" {
		return proto.SandboxRemoveResult{}, errors.New("container_id required")
	}
	args := []string{"rm"}
	if force {
		args = append(args, "-f")
	}
	args = append(args, containerID)
	_, stderr, err := m.runner.Run(ctx, m.dockerBin, args...)
	if err != nil && !strings.Contains(strings.ToLower(stderr), "no such container") {
		return proto.SandboxRemoveResult{}, fmt.Errorf("docker rm failed: %s (%w)", strings.TrimSpace(stderr), err)
	}
	return proto.SandboxRemoveResult{ContainerID: containerID, Removed: true}, nil
}
