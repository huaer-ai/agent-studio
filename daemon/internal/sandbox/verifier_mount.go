package sandbox

import (
	"context"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

type sandboxEnvLock struct {
	mu   sync.Mutex
	refs int
}

func (m *Manager) lockSandboxEnv(envID string) func() {
	key := strings.TrimSpace(envID)
	if key == "" {
		return func() {}
	}
	m.mu.Lock()
	if m.envOpMu == nil {
		m.envOpMu = make(map[string]*sandboxEnvLock)
	}
	el := m.envOpMu[key]
	if el == nil {
		el = &sandboxEnvLock{}
		m.envOpMu[key] = el
	}
	el.refs++
	m.mu.Unlock()
	el.mu.Lock()
	return func() {
		el.mu.Unlock()
		m.mu.Lock()
		el.refs--
		if el.refs == 0 && m.envOpMu[key] == el {
			delete(m.envOpMu, key)
		}
		m.mu.Unlock()
	}
}

func (m *Manager) hasManagedContainerForEnv(ctx context.Context, host, envID string) (bool, error) {
	key := strings.TrimSpace(envID)
	if !safeIDRe.MatchString(key) {
		return false, nil
	}
	out, _, err := m.runner.Run(ctx, m.dockerBin, m.dockerArgs(host, "", "ps", "-a", "-q",
		"--filter", "label=agent-studio.managed=true",
		"--filter", "label=agent-studio.env_id="+key)...)
	if err != nil {
		return false, err
	}
	return strings.TrimSpace(out) != "", nil
}

func (m *Manager) cleanupEnvState(envID string) {
	envID = strings.TrimSpace(envID)
	if !safeIDRe.MatchString(envID) {
		return
	}
	if m.previewRemove != nil {
		m.previewRemove(envID)
	}
	if m.stateRoot != "" {
		base := filepath.Clean(filepath.Join(m.stateRoot, "sandboxes"))
		target := filepath.Clean(filepath.Join(base, envID))
		if strings.HasPrefix(target, base+string(filepath.Separator)) {
			removeSandboxStateDir(target)
		}
	}
}

// removeSandboxStateDir relaxes read-only directory modes (such as 0555/0500 Go module caches)
// without ever following symlinks so non-root daemons can cleanly reclaim sandbox state trees (#225).
func removeSandboxStateDir(target string) {
	_ = filepath.WalkDir(target, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if d.Type()&fs.ModeSymlink != 0 {
			return nil
		}
		if d.IsDir() {
			_ = os.Chmod(path, 0o700)
		}
		return nil
	})
	_ = os.RemoveAll(target)
}

func (m *Manager) cleanupEnvStateIfUnused(ctx context.Context, host, envID string) {
	key := strings.TrimSpace(envID)
	if !safeIDRe.MatchString(key) {
		return
	}
	unlock := m.lockSandboxEnv(key)
	defer unlock()
	cleanCtx, cleanCancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cleanCancel()
	if has, err := m.hasManagedContainerForEnv(cleanCtx, host, key); err == nil && !has {
		m.cleanupEnvState(key)
	}
}

// ValidateWorkspaceRootForSandbox enforces M2/M6 workspace mount boundaries (I10, I15).
// Cross-environment verification via VerifySourceEnvID is strictly allowed ONLY when
// WorkspaceReadOnly is true and the path matches the authoritative managed worktree directory
// registered for VerifySourceEnvID with zero symlink traversal.
func (m *Manager) ValidateWorkspaceRootForSandbox(p proto.SandboxCreateParams, agentStateDir string, protectedHomes ...string) (string, error) {
	srcEnvID := strings.TrimSpace(p.VerifySourceEnvID)
	if srcEnvID != "" {
		if !p.WorkspaceReadOnly {
			return "", fmt.Errorf("%w: verify_source_env_id requires workspace_read_only=true", ErrUnsafeSandboxRoot)
		}
		if !safeIDRe.MatchString(srcEnvID) {
			return "", fmt.Errorf("%w: invalid verify_source_env_id", ErrUnsafeSandboxRoot)
		}
		if m.managedWorktreeLookup == nil {
			return "", fmt.Errorf("%w: managed worktree lookup unavailable for verify_source_env_id", ErrUnsafeSandboxRoot)
		}
		managedPath, ok := m.managedWorktreeLookup(srcEnvID)
		if !ok || strings.TrimSpace(managedPath) == "" {
			return "", fmt.Errorf("%w: verify_source_env_id %s has no registered managed worktree", ErrUnsafeSandboxRoot, srcEnvID)
		}
		cleanRaw := filepath.Clean(p.WorkspaceRoot)
		if !filepath.IsAbs(cleanRaw) {
			return "", fmt.Errorf("%w: workspace_root must be absolute", ErrUnsafeSandboxRoot)
		}
		rawInfo, rawErr := os.Lstat(cleanRaw)
		if rawErr != nil || !rawInfo.IsDir() || rawInfo.Mode()&os.ModeSymlink != 0 {
			return "", fmt.Errorf("%w: verify_source_env_id workspace_root must be an existing non-symlink directory", ErrUnsafeSandboxRoot)
		}
		realRoot, err := evalExistingPrefix(cleanRaw)
		if err != nil || realRoot != filepath.Clean(managedPath) {
			return "", fmt.Errorf("%w: workspace_root does not match managed worktree for verify_source_env_id %s", ErrUnsafeSandboxRoot, srcEnvID)
		}
		fi, lerr := os.Lstat(realRoot)
		if lerr != nil || !fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 {
			return "", fmt.Errorf("%w: managed worktree target must be a non-symlink directory", ErrUnsafeSandboxRoot)
		}
		return realRoot, nil
	}
	return m.ValidateWorkspaceRootForEnv(p.EnvID, p.WorkspaceRoot, agentStateDir, protectedHomes...)
}

func workspaceMountSpec(resolvedRoot string, readOnly bool) string {
	if readOnly {
		return resolvedRoot + ":/workspace:ro"
	}
	return resolvedRoot + ":/workspace:rw"
}

func verifierLabelArgs(p proto.SandboxCreateParams) []string {
	var args []string
	if p.WorkspaceReadOnly {
		args = append(args, "--label", "agent-studio.read_only=true")
	}
	if src := strings.TrimSpace(p.VerifySourceEnvID); src != "" && p.WorkspaceReadOnly && safeIDRe.MatchString(src) {
		args = append(args, "--label", "agent-studio.verify_source_env_id="+src)
	}
	return args
}

// inspectFormatWithReadOnly appends read-only, verify_source_env_id labels, Config.Image, and HostConfig.NetworkMode before mounts JSON.
const inspectFormatWithReadOnly = `{{.State.Running}}|{{.State.Status}}|{{index .Config.Labels "agent-studio.managed"}}|{{index .Config.Labels "agent-studio.env_id"}}|{{index .Config.Labels "agent-studio.read_only"}}|{{index .Config.Labels "agent-studio.verify_source_env_id"}}|{{.Config.Image}}|{{.HostConfig.NetworkMode}}|{{json .Mounts}}`

type parsedInspectLine struct {
	running           bool
	status            string
	managed           bool
	containerEnvID    string
	labelReadOnly     bool
	labelVerifySource string
	image             string
	networkMode       string
	hasNetworkMode    bool
	mountsJSON        string
}

// parseInspectOutput parses both the 9-field hardened inspect format and legacy 4/5/7-field mock outputs in existing tests.
func parseInspectOutput(out string) (parsedInspectLine, bool) {
	trimmed := strings.TrimSpace(out)
	parts := strings.Split(trimmed, "|")
	if len(parts) < 4 {
		return parsedInspectLine{}, false
	}
	res := parsedInspectLine{
		running: parts[0] == "true",
		status:  parts[1],
		managed: parts[2] == "true",
	}
	// Locate the mounts JSON array using json.Valid so IPv6 registry images like [::1]:5000/img are never misparsed (C2-P2-5).
	mountIdx := -1
	for i := len(parts) - 1; i >= 3; i-- {
		if strings.HasPrefix(strings.TrimSpace(parts[i]), "[") {
			cand := strings.Join(parts[i:], "|")
			if json.Valid([]byte(cand)) {
				mountIdx = i
				break
			}
		}
	}
	if mountIdx == -1 {
		return parsedInspectLine{}, false
	}
	res.mountsJSON = strings.Join(parts[mountIdx:], "|")
	if mountIdx > 3 {
		res.containerEnvID = strings.TrimSpace(parts[3])
	}
	if mountIdx > 4 {
		res.labelReadOnly = strings.TrimSpace(parts[4]) == "true"
	}
	if mountIdx > 5 {
		res.labelVerifySource = strings.TrimSpace(parts[5])
	}
	if mountIdx > 6 {
		res.image = strings.TrimSpace(parts[6])
	}
	if mountIdx > 7 {
		res.networkMode = strings.TrimSpace(parts[7])
		res.hasNetworkMode = true
	}
	return res, true
}

func (m *Manager) validateMountForInspect(source string, mountRW bool, meta parsedInspectLine, params proto.SandboxInspectParams) error {
	wantRO := params.WorkspaceReadOnly || meta.labelReadOnly
	if wantRO {
		if !meta.labelReadOnly {
			return fmt.Errorf("%w: container missing agent-studio.read_only=true label", ErrUnsafeSandboxRoot)
		}
		if mountRW {
			return fmt.Errorf("%w: read-only verifier workspace mount is writable (RW=true)", ErrUnsafeSandboxRoot)
		}
	}
	verifySrc := strings.TrimSpace(params.VerifySourceEnvID)
	if verifySrc != "" && meta.labelVerifySource != verifySrc {
		return fmt.Errorf("%w: verify_source_env_id label mismatch", ErrUnsafeSandboxRoot)
	}
	effectiveSrc := verifySrc
	if effectiveSrc == "" {
		effectiveSrc = meta.labelVerifySource
	}
	check := proto.SandboxCreateParams{
		EnvID:             meta.containerEnvID,
		WorkspaceRoot:     source,
		WorkspaceReadOnly: wantRO,
		VerifySourceEnvID: effectiveSrc,
	}
	actual, err := m.ValidateWorkspaceRootForSandbox(check, "", params.ProtectedRoots...)
	if err != nil || params.WorkspaceRoot == "" {
		return err
	}
	expCheck := check
	expCheck.WorkspaceRoot = params.WorkspaceRoot
	expected, err := m.ValidateWorkspaceRootForSandbox(expCheck, "", params.ProtectedRoots...)
	if err != nil || actual != expected {
		return fmt.Errorf("%w: workspace mount no longer matches the registered root", ErrUnsafeSandboxRoot)
	}
	return nil
}
