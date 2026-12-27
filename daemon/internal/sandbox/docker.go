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
	"sync"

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

var safeIDRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$`)

// Manager drives Docker container lifecycle on the execution host.
type Manager struct {
	dockerBin             string
	managedConfigDir      string
	egressSocketDir       string
	egressROSocketDir     string
	stateRoot             string
	installDir            string
	protectedPaths        []string
	managedWorktreeLookup func(envID string) (string, bool)
	previewPrepare        func(envID string) (string, error)
	previewRemove         func(envID string)
	runner                CommandRunner
	mu                    sync.Mutex
	envOpMu               map[string]*sandboxEnvLock
	dockerHost            string
	hostResolved          bool
	lastProbeErr          string
}

// NewManager creates a Docker sandbox manager.
func NewManager(managedConfigDir, egressSocketDir, stateRoot string, runner CommandRunner) *Manager {
	if runner == nil {
		runner = execRunner{}
	}
	return &Manager{
		dockerBin:         "docker",
		managedConfigDir:  managedConfigDir,
		egressSocketDir:   egressSocketDir,
		egressROSocketDir: filepath.Join(filepath.Dir(egressSocketDir), "ro"),
		stateRoot:         stateRoot,
		installDir:        defaultDaemonInstallDir(),
		runner:            runner,
	}
}

// WithReadOnlyEgressDir overrides the host directory holding the read-only Verifier Egress UDS (SEC-P1-2).
func (m *Manager) WithReadOnlyEgressDir(dir string) *Manager {
	if strings.TrimSpace(dir) != "" {
		m.egressROSocketDir = dir
	}
	return m
}

// resolveDockerHost pins the effective Docker engine endpoint (DOCKER_HOST or active docker context)
// before isolated `--config` runs so private-registry pulls never jump from a named rootless context to rootful.
func (m *Manager) resolveDockerHost(ctx context.Context) (string, error) {
	m.mu.Lock()
	if m.hostResolved {
		h := m.dockerHost
		m.mu.Unlock()
		return h, nil
	}
	m.mu.Unlock()

	if envHost := strings.TrimSpace(os.Getenv("DOCKER_HOST")); envHost != "" {
		m.mu.Lock()
		m.dockerHost = envHost
		m.hostResolved = true
		m.mu.Unlock()
		return envHost, nil
	}
	out, stderr, err := m.runner.Run(ctx, m.dockerBin, "context", "inspect", "--format", "{{.Endpoints.docker.Host}}")
	if err != nil {
		return "", fmt.Errorf("resolve docker context endpoint: %s (%w)", strings.TrimSpace(stderr), err)
	}
	ep := strings.TrimSpace(out)
	if ep == "" {
		return "", errors.New("resolve docker context endpoint: empty endpoint")
	}
	m.mu.Lock()
	m.dockerHost = ep
	m.hostResolved = true
	m.mu.Unlock()
	return ep, nil
}

// DockerHost returns the pinned Docker engine endpoint shared across sandbox lifecycle,
// runner `docker exec`, and hostexec `docker exec` so mid-lifetime context switches cannot split engines.
func (m *Manager) DockerHost(ctx context.Context) (string, error) {
	return m.resolveDockerHost(ctx)
}

func (m *Manager) dockerArgs(host, cfgDir string, subcmd ...string) []string {
	prefix := make([]string, 0, 4+len(subcmd))
	if host != "" {
		prefix = append(prefix, "-H", host)
	}
	if cfgDir != "" {
		prefix = append(prefix, "--config", cfgDir)
	}
	return append(prefix, subcmd...)
}

// Probe checks Docker daemon availability and detects Rootless Docker (Q11=B).
func (m *Manager) Probe(ctx context.Context) proto.DockerInfo {
	host, _ := m.resolveDockerHost(ctx)
	out, stderr, err := m.runner.Run(ctx, m.dockerBin, m.dockerArgs(host, "", "info", "--format", "{{.ServerVersion}}|{{.SecurityOptions}}")...)
	if err != nil {
		detail := strings.TrimSpace(stderr)
		if detail == "" {
			detail = strings.TrimSpace(err.Error())
		}
		if len(detail) > 240 {
			detail = detail[:240]
		}
		m.mu.Lock()
		m.lastProbeErr = detail
		m.mu.Unlock()
		return proto.DockerInfo{Available: false}
	}
	m.mu.Lock()
	m.lastProbeErr = ""
	m.mu.Unlock()
	parts := strings.SplitN(strings.TrimSpace(out), "|", 2)
	version := strings.TrimSpace(parts[0])
	rootless := len(parts) > 1 && strings.Contains(strings.ToLower(parts[1]), "rootless")
	return proto.DockerInfo{
		Available:     true,
		Rootless:      rootless,
		ServerVersion: version,
	}
}

// BuildCreateArgs constructs the exact hardened docker run arguments (I10).
func (m *Manager) BuildCreateArgs(p proto.SandboxCreateParams, agentStateDir, user string, rootless bool) ([]string, error) {
	if !safeIDRe.MatchString(p.EnvID) {
		return nil, errors.New("invalid env_id")
	}
	if strings.TrimSpace(p.WorkspaceVolume) != "" {
		return nil, errors.New("unsupported-workspace-volume: named workspace_volume is not supported because host file access reads workspace_root")
	}
	resolvedRoot, err := m.ValidateWorkspaceRootForSandbox(p, agentStateDir, append([]string{p.GuardDshHome}, p.ProtectedRoots...)...)
	if err != nil {
		return nil, err
	}
	workspaceMount := workspaceMountSpec(resolvedRoot, p.WorkspaceReadOnly)
	img := strings.TrimSpace(p.Image)
	if img == "" || strings.HasPrefix(img, "-") || strings.ContainsAny(img, " \t\r\n\x00") {
		return nil, errors.New("invalid sandbox image")
	}
	uid, gid, err := parseContainerUser(user, rootless)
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
	}
	if !rootless && os.Geteuid() == 0 && gid != UnprivilegedStudioGID {
		// Allow root-daemon workspace-aligned containers to access 0:10001 managed & egress mounts without GID 0 (#58).
		args = append(args, "--group-add", strconv.Itoa(UnprivilegedStudioGID))
	}
	if strings.TrimSpace(p.Owner) != "" {
		owner := strings.TrimSpace(p.Owner)
		if strings.ContainsAny(owner, "\r\n|") {
			return nil, errors.New("invalid owner label")
		}
		args = append(args, "--label", "agent-studio.owner="+owner)
	}
	if p.Generation > 0 {
		args = append(args, "--label", "agent-studio.generation="+strconv.Itoa(p.Generation))
	}
	args = append(args, verifierLabelArgs(p)...)
	args = append(args,
		// I10: mandatory zero container network interface; all egress goes through host-mounted UDS.
		"--network", "none",
		"--cap-drop", "ALL",
		"--security-opt", "no-new-privileges:true",
		// #58: enforce --read-only rootfs and bounded /tmp tmpfs in BOTH rootless and rootful modes.
		"--read-only",
		"--tmpfs", "/tmp:rw,nosuid,nodev,size=512m",
		"--tmpfs", "/var/tmp:rw,nosuid,nodev,size=256m",
	)
	codexStateDir := filepath.Join(filepath.Dir(agentStateDir), codexStateDirName)
	codexManagedFile := filepath.Join(m.managedConfigDir, "backends", "codex", ".live-config.toml")
	egressMountDir := m.egressSocketDir
	if p.WorkspaceReadOnly && strings.TrimSpace(m.egressROSocketDir) != "" {
		egressMountDir = m.egressROSocketDir
	}
	args = append(args,
		"--cpus", strconv.FormatFloat(cpus, 'f', -1, 64),
		"--memory", fmt.Sprintf("%dm", memMB),
		"--pids-limit", strconv.Itoa(pids),
		"-w", "/workspace",
		// Project workspace (rw or :ro for Verifier)
		"-v", workspaceMount,
		// Host managed non-secret config/skills/plugins/mcp (read-only)
		"-v", m.managedConfigDir+":/etc/agent-studio/managed:ro",
		// Container-external Egress Gateway UDS directory ONLY (read-only socket for :ro Verifier, SEC-P1-2)
		"-v", egressMountDir+":/run/agent-studio:ro",
		// Persistent per-sandbox backend native state (e.g. .claude/ session state survives image rebuild without touching host $HOME)
		"-v", agentStateDir+":/var/lib/agent-studio/state:rw",
		// #215: bind-mount .codex as its own mountpoint BEFORE config.toml:ro so Linux VFS rejects rename(.codex) with EBUSY.
		"-v", codexStateDir+":/var/lib/agent-studio/state/.codex:rw",
		// #58: bind-mount Codex config.toml read-only so container processes cannot unlink/tamper with it.
		"-v", codexManagedFile+":/var/lib/agent-studio/state/.codex/config.toml:ro",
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
	)
	args = append(args, m.previewMountArgs(p.EnvID)...)
	args = append(args, img)
	return args, nil
}

// Create starts a new isolated sandbox container.
func (m *Manager) Create(ctx context.Context, p proto.SandboxCreateParams) (proto.SandboxCreateResult, error) {
	info := m.Probe(ctx)
	if !info.Available {
		m.mu.Lock()
		reason := m.lastProbeErr
		m.mu.Unlock()
		if reason != "" {
			return proto.SandboxCreateResult{}, fmt.Errorf("docker-unavailable: %s", reason)
		}
		return proto.SandboxCreateResult{}, errors.New("docker-unavailable")
	}
	host, hostErr := m.resolveDockerHost(ctx)
	agentStateDir := filepath.Join(m.stateRoot, "sandboxes", p.EnvID, "agent-state")
	resolvedRoot, err := m.ValidateWorkspaceRootForSandbox(p, agentStateDir, append([]string{p.GuardDshHome}, p.ProtectedRoots...)...)
	if err != nil {
		return proto.SandboxCreateResult{}, err
	}
	user, stateMode, sharedDirMode := bindIdentityForWorkspace(info.Rootless, os.Geteuid(), os.Getegid(), resolvedRoot)
	args, err := m.BuildCreateArgs(p, agentStateDir, user, info.Rootless)
	if err != nil {
		return proto.SandboxCreateResult{}, err
	}
	uid, gid, err := parseContainerUser(user, info.Rootless)
	if err != nil {
		return proto.SandboxCreateResult{}, err
	}
	needsRegistryAuth := p.RegistryAuth != nil && strings.TrimSpace(p.RegistryAuth.Server) != "" && p.RegistryAuth.Password != ""
	if needsRegistryAuth && host == "" {
		return proto.SandboxCreateResult{}, fmt.Errorf("cannot isolate private registry auth without pinned docker host endpoint: %w", hostErr)
	}
	unlockEnv := m.lockSandboxEnv(p.EnvID)
	defer unlockEnv()
	// Parents stay private; explicitly Chmod daemon-owned directories so restrictive umask (e.g. 0077)
	// or pre-existing modes cannot break container access. Never chmod the user's project directory.
	if err := os.MkdirAll(agentStateDir, 0o700); err != nil {
		return proto.SandboxCreateResult{}, err
	}
	chownUID, chownGID := 0, 0
	if os.Geteuid() == 0 && !info.Rootless && uid > 0 && gid > 0 {
		chownUID, chownGID = uid, gid
	}
	codexStubStat, err := prepareCodexMountpointWithStat(agentStateDir, stateMode, chownUID, chownGID)
	if err != nil {
		return proto.SandboxCreateResult{}, err
	}
	if err := os.WriteFile(filepath.Join(filepath.Dir(agentStateDir), codexROMountSentinel), []byte(formatCodexMountSentinel(codexStubStat)), 0o600); err != nil {
		return proto.SandboxCreateResult{}, fmt.Errorf("write codex mount sentinel: %w", err)
	}
	if err := os.MkdirAll(m.managedConfigDir, sharedDirMode); err != nil {
		return proto.SandboxCreateResult{}, err
	}
	if err := os.Chmod(m.managedConfigDir, sharedDirMode); err != nil {
		return proto.SandboxCreateResult{}, err
	}
	if err := prepareLiveCodexConfig(m.managedConfigDir, sharedDirMode); err != nil {
		return proto.SandboxCreateResult{}, err
	}
	if err := os.MkdirAll(m.egressSocketDir, sharedDirMode); err != nil {
		return proto.SandboxCreateResult{}, err
	}
	if err := os.Chmod(m.egressSocketDir, sharedDirMode); err != nil {
		return proto.SandboxCreateResult{}, err
	}
	if os.Geteuid() == 0 {
		_ = os.Chown(m.managedConfigDir, 0, UnprivilegedStudioGID)
		_ = os.Chown(m.egressSocketDir, 0, UnprivilegedStudioGID)
	}
	identityDir := filepath.Join(filepath.Dir(agentStateDir), "identity")
	if err := writeContainerIdentityFiles(identityDir, uid, gid); err != nil {
		return proto.SandboxCreateResult{}, err
	}
	if m.previewPrepare != nil {
		if _, pErr := m.previewPrepare(p.EnvID); pErr != nil {
			return proto.SandboxCreateResult{}, fmt.Errorf("prepare preview socket failed: %w", pErr)
		}
	}
	cleanupPreviewIfUnused := func() {
		if m.previewRemove == nil {
			return
		}
		if has, psErr := m.hasManagedContainerForEnv(ctx, host, p.EnvID); psErr == nil && !has {
			m.previewRemove(p.EnvID)
		}
	}
	var tmpCfgDir string
	if needsRegistryAuth {
		var cleanup func()
		var cfgErr error
		tmpCfgDir, cleanup, cfgErr = writeEphemeralDockerConfig(p.RegistryAuth)
		if cfgErr != nil {
			cleanupPreviewIfUnused()
			return proto.SandboxCreateResult{}, cfgErr
		}
		defer cleanup()
	}
	out, stderr, err := m.runner.Run(ctx, m.dockerBin, m.dockerArgs(host, tmpCfgDir, args...)...)
	if err != nil {
		cleanupPreviewIfUnused()
		return proto.SandboxCreateResult{}, fmt.Errorf("docker run failed: %s (%w)", strings.TrimSpace(stderr), err)
	}
	cid := strings.TrimSpace(out)
	return proto.SandboxCreateResult{
		EnvID:             p.EnvID,
		ContainerID:       cid,
		NetworkMode:       "none",
		Rootless:          info.Rootless,
		WorkspaceReadOnly: p.WorkspaceReadOnly,
		EgressSocketMount: "/run/agent-studio/egress.sock",
		AgentStateDir:     agentStateDir,
	}, nil
}

// Inspect checks whether containerID still exists and is running (used by Q3=B startup reconcile).
// Only an explicit Docker not-found error reports Exists=false; daemon restarts, socket errors, or timeouts return an error.
func (m *Manager) Inspect(ctx context.Context, containerID string) (proto.SandboxInspectResult, error) {
	return m.InspectWithGuard(ctx, proto.SandboxInspectParams{ContainerID: containerID})
}

func (m *Manager) InspectWithGuard(ctx context.Context, params proto.SandboxInspectParams) (proto.SandboxInspectResult, error) {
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

// Remove stops and deletes a managed sandbox container and reclaims its host <stateRoot>/sandboxes/<env_id> dir (#58, #198).
func (m *Manager) Remove(ctx context.Context, containerID string, force bool) (proto.SandboxRemoveResult, error) {
	return m.RemoveEnv(ctx, containerID, "", force)
}

func (m *Manager) RemoveEnv(ctx context.Context, containerID, fallbackEnvID string, force bool) (proto.SandboxRemoveResult, error) {
	id, err := validateContainerID(containerID)
	if err != nil {
		return proto.SandboxRemoveResult{}, err
	}
	host, _ := m.resolveDockerHost(ctx)
	labelOut, labelErr, lerr := m.runner.Run(ctx, m.dockerBin, m.dockerArgs(host, "", "inspect", "--format", `{{index .Config.Labels "agent-studio.managed"}}|{{index .Config.Labels "agent-studio.env_id"}}`, "--", id)...)
	if lerr != nil {
		if isDockerNotFoundError(labelErr) {
			m.cleanupEnvStateIfUnused(ctx, host, fallbackEnvID)
			return proto.SandboxRemoveResult{ContainerID: id, Removed: true}, nil
		}
		return proto.SandboxRemoveResult{}, fmt.Errorf("docker inspect failed before remove: %s (%w)", strings.TrimSpace(labelErr), lerr)
	}
	parts := strings.SplitN(strings.TrimSpace(labelOut), "|", 2)
	if strings.TrimSpace(parts[0]) != "true" {
		return proto.SandboxRemoveResult{}, fmt.Errorf("container-not-managed: refusing to remove container %s without agent-studio.managed=true label", id)
	}
	envID := fallbackEnvID
	if len(parts) == 2 && strings.TrimSpace(parts[1]) != "" {
		envID = parts[1]
	}
	unlockEnv := m.lockSandboxEnv(envID)
	defer unlockEnv()
	args := []string{"rm"}
	if force {
		args = append(args, "-f")
	}
	if _, stderr, err := m.runner.Run(ctx, m.dockerBin, m.dockerArgs(host, "", append(args, "--", id)...)...); err != nil && !isDockerNotFoundError(stderr) {
		return proto.SandboxRemoveResult{}, fmt.Errorf("docker rm failed: %s (%w)", strings.TrimSpace(stderr), err)
	}
	if has, psErr := m.hasManagedContainerForEnv(ctx, host, envID); psErr == nil && !has {
		m.cleanupEnvState(envID)
	}
	return proto.SandboxRemoveResult{ContainerID: id, Removed: true}, nil
}
