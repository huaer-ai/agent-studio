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

type execRunner struct{}

func (execRunner) Run(ctx context.Context, name string, args ...string) (string, string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	var out, errBuf bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errBuf
	err := cmd.Run()
	return out.String(), errBuf.String(), err
}

var (
	safeIDRe        = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$`)
	containerUserRe = regexp.MustCompile(`^[0-9]+:[0-9]+$`)
)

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

// bindIdentity chooses the container process identity and daemon-owned mount modes without
// importing host supplementary groups.
//   - Rootless Docker (Q11 primary): container 0:0 maps inside RootlessKit's userns to the
//     unprivileged host user, preserving repo file ownership, git safety, and host cleanup.
//     Paired with --cap-drop ALL, no-new-privileges, and --read-only rootfs.
//   - Standard rootful Docker with non-root daemon: align with host euid:egid (non-root).
//   - Standard rootful Docker with root daemon (uid 0): drop to non-root 10001:<gid> with
//     group-accessible daemon directories (never run rootful containers as host UID 0).
func bindIdentity(rootless bool, uid, gid int) (user string, stateMode, sharedDirMode os.FileMode) {
	if rootless {
		return "0:0", 0o700, 0o700
	}
	if uid == 0 {
		return "10001:" + strconv.Itoa(gid), 0o770, 0o750
	}
	return strconv.Itoa(uid) + ":" + strconv.Itoa(gid), 0o700, 0o700
}

func parseContainerUser(user string, rootless bool) (int, int, error) {
	if !containerUserRe.MatchString(user) {
		return 0, 0, errors.New("container user must be numeric uid:gid")
	}
	parts := strings.SplitN(user, ":", 2)
	uid, err1 := strconv.ParseUint(parts[0], 10, 32)
	gid, err2 := strconv.ParseUint(parts[1], 10, 32)
	if err1 != nil || err2 != nil {
		return 0, 0, errors.New("container user uid/gid out of range")
	}
	if !rootless && uid == 0 {
		return 0, 0, errors.New("rootful sandbox user must be non-root (uid > 0)")
	}
	if rootless && uid == 0 && gid != 0 {
		return 0, 0, errors.New("rootless uid 0 must pair with gid 0")
	}
	return int(uid), int(gid), nil
}

// writeContainerIdentityFiles synthesizes minimal read-only /etc/passwd and /etc/group files
// so arbitrary mapped host UIDs resolve cleanly in getpwuid_r / Node os.userInfo() / Python getpass / git.
func writeContainerIdentityFiles(identityDir string, uid, gid int) error {
	if err := os.MkdirAll(identityDir, 0o700); err != nil {
		return err
	}
	if err := os.Chmod(identityDir, 0o700); err != nil {
		return err
	}

	var passwd strings.Builder
	var group strings.Builder
	if uid == 0 {
		passwd.WriteString("root:x:0:0:root:/var/lib/agent-studio/state:/bin/bash\n")
		passwd.WriteString("agent:x:10001:10001:Agent Studio:/var/lib/agent-studio/state:/bin/bash\n")
		passwd.WriteString("nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n")
		group.WriteString("root:x:0:\n")
		group.WriteString("agent:x:10001:\n")
		group.WriteString("nogroup:x:65534:\n")
	} else {
		passwd.WriteString("root:x:0:0:root:/root:/bin/bash\n")
		fmt.Fprintf(&passwd, "agent:x:%d:%d:Agent Studio:/var/lib/agent-studio/state:/bin/bash\n", uid, gid)
		if uid != 65534 {
			passwd.WriteString("nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n")
		}
		if gid == 0 {
			group.WriteString("root:x:0:agent\n")
		} else {
			group.WriteString("root:x:0:\n")
			fmt.Fprintf(&group, "agent:x:%d:\n", gid)
		}
		if gid != 65534 {
			group.WriteString("nogroup:x:65534:\n")
		}
	}

	for name, body := range map[string]string{"passwd": passwd.String(), "group": group.String()} {
		if err := writeIdentityFile(identityDir, name, body); err != nil {
			return err
		}
	}
	return nil
}

func writeIdentityFile(dir, name, body string) error {
	// Stage beside the target for an atomic rename. A file left by an
	// interrupted writer may already be read-only; never reopen its path.
	tmp, err := os.CreateTemp(dir, name+".tmp-*")
	if err != nil {
		return err
	}
	if _, err = tmp.WriteString(body); err == nil {
		err = tmp.Chmod(0o444)
	}
	err = errors.Join(err, tmp.Close())
	if err == nil {
		err = os.Rename(tmp.Name(), filepath.Join(dir, name))
	}
	if err != nil {
		return errors.Join(err, os.Remove(tmp.Name()))
	}
	return nil
}

// BuildCreateArgs constructs the exact hardened docker run arguments (I10).
func (m *Manager) BuildCreateArgs(p proto.SandboxCreateParams, agentStateDir, user string, rootless bool) ([]string, error) {
	if !safeIDRe.MatchString(p.EnvID) {
		return nil, errors.New("invalid env_id")
	}
	if p.WorkspaceRoot == "" || !filepath.IsAbs(p.WorkspaceRoot) {
		return nil, errors.New("workspace_root must be an absolute path")
	}
	if strings.TrimSpace(p.Image) == "" {
		return nil, errors.New("sandbox image is required")
	}
	uid, _, err := parseContainerUser(user, rootless)
	if err != nil {
		return nil, err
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

	identityDir := filepath.Join(filepath.Dir(agentStateDir), "identity")
	userName := "agent"
	if uid == 0 {
		userName = "root"
	}

	containerName := "agent-studio-" + p.EnvID
	args := []string{
		"run", "-d",
		"--name", containerName,
		"--user", user,
		"--label", "agent-studio.managed=true",
		"--label", "agent-studio.env_id=" + p.EnvID,
		// I10: mandatory zero container network interface; all egress goes through host-mounted UDS.
		"--network", "none",
		"--cap-drop", "ALL",
		"--security-opt", "no-new-privileges:true",
	}
	if rootless {
		// Prevent rootless container UID 0 from modifying container rootfs (/etc, /usr, /bin).
		args = append(args,
			"--read-only",
			"--tmpfs", "/tmp:rw,nosuid,nodev",
			"--tmpfs", "/var/tmp:rw,nosuid,nodev",
		)
	}
	args = append(args,
		"--cpus", strconv.FormatFloat(cpus, 'f', -1, 64),
		"--memory", fmt.Sprintf("%dm", memMB),
		"--pids-limit", strconv.Itoa(pids),
		"-w", "/workspace",
		// Project workspace (rw)
		"-v", p.WorkspaceRoot+":/workspace:rw",
		// Host managed non-secret config/skills/plugins/mcp (read-only)
		"-v", m.managedConfigDir+":/etc/agent-studio/managed:ro",
		// Container-external Egress Gateway UDS directory ONLY (zero proxy rules or secrets inside)
		"-v", m.egressSocketDir+":/run/agent-studio:ro",
		// Persistent per-sandbox backend native state (e.g. .claude/ session state survives image rebuild without touching host $HOME)
		"-v", agentStateDir+":/var/lib/agent-studio/state:rw",
		// Synthesized read-only identity files so getpwuid / os.userInfo() / getpass work for any mapped host UID.
		"-v", filepath.Join(identityDir, "passwd")+":/etc/passwd:ro",
		"-v", filepath.Join(identityDir, "group")+":/etc/group:ro",
		// Only safe non-secret structural environment variables enter the container.
		"-e", "HOME=/var/lib/agent-studio/state",
		"-e", "USER="+userName,
		"-e", "LOGNAME="+userName,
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
	agentStateDir := filepath.Join(m.stateRoot, "sandboxes", p.EnvID, "agent-state")
	user, stateMode, sharedDirMode := bindIdentity(info.Rootless, os.Geteuid(), os.Getegid())
	args, err := m.BuildCreateArgs(p, agentStateDir, user, info.Rootless)
	if err != nil {
		return proto.SandboxCreateResult{}, err
	}
	uid, gid, err := parseContainerUser(user, info.Rootless)
	if err != nil {
		return proto.SandboxCreateResult{}, err
	}
	// Parents stay private; explicitly Chmod daemon-owned directories so restrictive umask (e.g. 0077)
	// or pre-existing modes cannot break container access. Never chmod the user's project directory.
	if err := os.MkdirAll(agentStateDir, 0o700); err != nil {
		return proto.SandboxCreateResult{}, err
	}
	if err := os.Chmod(agentStateDir, stateMode); err != nil {
		return proto.SandboxCreateResult{}, err
	}
	if err := os.MkdirAll(m.managedConfigDir, sharedDirMode); err != nil {
		return proto.SandboxCreateResult{}, err
	}
	if err := os.Chmod(m.managedConfigDir, sharedDirMode); err != nil {
		return proto.SandboxCreateResult{}, err
	}
	if err := os.MkdirAll(m.egressSocketDir, sharedDirMode); err != nil {
		return proto.SandboxCreateResult{}, err
	}
	if err := os.Chmod(m.egressSocketDir, sharedDirMode); err != nil {
		return proto.SandboxCreateResult{}, err
	}
	identityDir := filepath.Join(filepath.Dir(agentStateDir), "identity")
	if err := writeContainerIdentityFiles(identityDir, uid, gid); err != nil {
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
		"--format", "{{.ID}}|{{.Label \"agent-studio.env_id\"}}|{{.State}}",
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
		parts := strings.SplitN(line, "|", 3)
		if len(parts) < 3 {
			continue
		}
		status := strings.TrimSpace(parts[2])
		entries = append(entries, proto.SandboxListEntry{
			ContainerID: strings.TrimSpace(parts[0]),
			EnvID:       strings.TrimSpace(parts[1]),
			Running:     strings.EqualFold(status, "running"),
			Status:      status,
		})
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
