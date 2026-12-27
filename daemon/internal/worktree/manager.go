// Package worktree implements M2 task-isolated Git copies (sandbox-clone & host-worktree),
// execution-location separation, Second-Line-of-Defense .git guards, anti-deadlock removal,
// and orphan discovery for reconcile (docs/14-management-ux-roadmap.md §3 M2).
package worktree

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

var (
	ErrInvalidWorktreeParam    = errors.New("invalid-worktree-param")
	ErrWorktreeExists          = errors.New("worktree-already-exists")
	ErrWorktreeNotFound        = errors.New("worktree-not-found")
	ErrSandboxStillRunning     = errors.New("sandbox-still-running")
	ErrWorktreeDirtyOrUnpushed = errors.New("worktree-dirty-or-unpushed")
	ErrUnsafeSourceRepo        = errors.New("unsafe-source-repo")
)

var (
	safeEnvIDRe      = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$`)
	safeOrphanNameRe = regexp.MustCompile(`^[a-zA-Z0-9._][a-zA-Z0-9_.-]{0,127}$`)
)

// SandboxBridge decouples worktree management from concrete Docker execution for race/TOCTOU testing.
type SandboxBridge interface {
	ValidateWorkspaceRoot(rawRoot, agentStateDir string, protectedHomes ...string) (string, error)
	HasRunningContainerForEnv(ctx context.Context, envID string) (containerID string, running bool, err error)
	ExecInContainer(ctx context.Context, containerID string, env []string, argv ...string) (stdout, stderr string, err error)
	Probe(ctx context.Context) proto.DockerInfo
}

type indexFile struct {
	Version int                             `json:"version"`
	Records map[string]proto.WorktreeRecord `json:"records"`
}

// Manager coordinates daemon-owned managed worktrees and their persistent index in stateRoot/worktrees.json.
type Manager struct {
	stateRoot     string
	worktreesRoot string
	sandbox       SandboxBridge
	mu            sync.Mutex
	inFlight      map[string]struct{}
	stagingDirs   map[string]struct{}
	cacheValid    bool
	cacheModTime  time.Time
	cacheSize     int64
	cachedIdx     indexFile
}

// DefaultWorktreesRoot returns ~/.agent-studio/worktrees for the current daemon user.
func DefaultWorktreesRoot() string {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return filepath.Join(os.TempDir(), ".agent-studio", "worktrees")
	}
	return filepath.Join(home, ".agent-studio", "worktrees")
}

// NewManager creates a managed worktree engine backed by stateRoot/worktrees.json.
func NewManager(stateRoot string, sb SandboxBridge) *Manager {
	return &Manager{
		stateRoot:     filepath.Clean(stateRoot),
		worktreesRoot: DefaultWorktreesRoot(),
		sandbox:       sb,
		inFlight:      make(map[string]struct{}),
		stagingDirs:   make(map[string]struct{}),
	}
}

// WithWorktreesRoot overrides the managed worktrees root directory (primarily for tests or custom installs).
func (m *Manager) WithWorktreesRoot(dir string) *Manager {
	if trimmed := strings.TrimSpace(dir); trimmed != "" {
		m.worktreesRoot = filepath.Clean(trimmed)
	}
	return m
}

// WorktreesRoot returns the configured base directory holding managed worktree copies.
func (m *Manager) WorktreesRoot() string {
	return m.worktreesRoot
}

func (m *Manager) indexPath() string {
	return filepath.Join(m.stateRoot, "worktrees.json")
}

// ManagedPathFor implements sandbox.Manager's WithManagedWorktreeLookup callback:
// it authorizes ONLY the exact daemon-owned sandbox-clone directory registered for envID.
func (m *Manager) ManagedPathFor(envID string) (string, bool) {
	if !safeEnvIDRe.MatchString(envID) {
		return "", false
	}
	m.mu.Lock()
	idx, err := m.loadIndexLocked()
	m.mu.Unlock()
	if err != nil {
		return "", false
	}
	rec, ok := idx.Records[envID]
	if !ok || rec.Mode != proto.WorktreeModeSandboxClone || rec.Path == "" {
		return "", false
	}
	realRoot, err := filepath.EvalSymlinks(m.worktreesRoot)
	if err != nil {
		return "", false
	}
	if realState, serr := filepath.EvalSymlinks(m.stateRoot); serr == nil && pathOverlaps(realRoot, realState) {
		return "", false
	} else if pathOverlaps(realRoot, m.stateRoot) {
		return "", false
	}
	expected := filepath.Join(realRoot, envID)
	fi, err := os.Lstat(expected)
	if err != nil || fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
		return "", false
	}
	realPath, err := filepath.EvalSymlinks(expected)
	if err != nil || realPath != expected {
		return "", false
	}
	if recReal, err := filepath.EvalSymlinks(rec.Path); err != nil || recReal != expected {
		return "", false
	}
	return expected, true
}

// List returns all tracked worktree records plus any untracked orphan directories under worktreesRoot (F4).
func (m *Manager) List(_ context.Context) (proto.WorktreeListResult, error) {
	m.mu.Lock()
	idx, err := m.loadIndexLocked()
	activeStaging := make(map[string]struct{}, len(m.stagingDirs))
	for k := range m.stagingDirs {
		activeStaging[k] = struct{}{}
	}
	activeInFlight := make(map[string]struct{}, len(m.inFlight))
	for k := range m.inFlight {
		activeInFlight[k] = struct{}{}
	}
	m.mu.Unlock()
	if err != nil {
		return proto.WorktreeListResult{}, err
	}

	records := make([]proto.WorktreeRecord, 0, len(idx.Records))
	for _, rec := range idx.Records {
		records = append(records, rec)
	}
	sort.Slice(records, func(i, j int) bool { return records[i].EnvID < records[j].EnvID })

	orphans := make([]proto.WorktreeOrphan, 0)
	entries, rerr := os.ReadDir(m.worktreesRoot)
	if rerr == nil {
		realRoot, _ := filepath.EvalSymlinks(m.worktreesRoot)
		if realRoot == "" {
			realRoot = m.worktreesRoot
		}
		var candidates []string
		for _, entry := range entries {
			name := entry.Name()
			if _, tracked := idx.Records[name]; tracked {
				continue
			}
			if _, busy := activeInFlight[name]; busy {
				continue
			}
			if _, staging := activeStaging[name]; staging {
				continue
			}
			candidates = append(candidates, name)
		}
		// Re-verify candidates under m.mu AFTER ReadDir so a worktree created concurrently
		// between our initial snapshot and ReadDir is never falsely classified as an orphan (DistSys-P2-2).
		if len(candidates) > 0 {
			m.mu.Lock()
			freshIdx, freshErr := m.loadIndexLocked()
			for _, name := range candidates {
				if freshErr == nil {
					if _, tracked := freshIdx.Records[name]; tracked {
						continue
					}
				}
				if _, busy := m.inFlight[name]; busy {
					continue
				}
				if _, staging := m.stagingDirs[name]; staging {
					continue
				}
				orphans = append(orphans, proto.WorktreeOrphan{
					EnvID: name,
					Path:  filepath.Join(realRoot, name),
				})
			}
			m.mu.Unlock()
		}
		sort.Slice(orphans, func(i, j int) bool { return orphans[i].EnvID < orphans[j].EnvID })
	} else if !errors.Is(rerr, os.ErrNotExist) {
		return proto.WorktreeListResult{}, rerr
	}

	return proto.WorktreeListResult{
		WorktreesRoot: m.worktreesRoot,
		Records:       records,
		Orphans:       orphans,
	}, nil
}

func (m *Manager) ensureWorktreesRoot() (string, error) {
	if err := os.MkdirAll(m.worktreesRoot, 0o700); err != nil {
		return "", fmt.Errorf("create worktrees root: %w", err)
	}
	fi, err := os.Lstat(m.worktreesRoot)
	if err != nil {
		return "", err
	}
	if fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
		return "", fmt.Errorf("%w: worktrees root %s must be a real directory", ErrInvalidWorktreeParam, m.worktreesRoot)
	}
	realRoot, err := filepath.EvalSymlinks(m.worktreesRoot)
	if err != nil {
		return "", err
	}
	realState := m.stateRoot
	if resolved, serr := filepath.EvalSymlinks(m.stateRoot); serr == nil {
		realState = resolved
	}
	if pathOverlaps(realRoot, realState) {
		return "", fmt.Errorf("%w: worktrees root %s cannot overlap daemon state dir %s", ErrInvalidWorktreeParam, realRoot, realState)
	}
	return realRoot, nil
}

func cloneIndex(src indexFile) indexFile {
	recs := make(map[string]proto.WorktreeRecord, len(src.Records))
	for k, v := range src.Records {
		recs[k] = v
	}
	return indexFile{Version: src.Version, Records: recs}
}

func (m *Manager) loadIndexLocked() (indexFile, error) {
	out := indexFile{Version: 1, Records: make(map[string]proto.WorktreeRecord)}
	path := m.indexPath()
	fi, statErr := os.Stat(path)
	if statErr != nil {
		if errors.Is(statErr, os.ErrNotExist) {
			m.cacheValid = false
			return out, nil
		}
		return out, fmt.Errorf("read worktrees index: %w", statErr)
	}
	if m.cacheValid && fi.ModTime().Equal(m.cacheModTime) && fi.Size() == m.cacheSize {
		return cloneIndex(m.cachedIdx), nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			m.cacheValid = false
			return out, nil
		}
		return out, fmt.Errorf("read worktrees index: %w", err)
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		m.cacheValid = false
		return out, nil
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return out, fmt.Errorf("parse worktrees index: %w", err)
	}
	if out.Records == nil {
		out.Records = make(map[string]proto.WorktreeRecord)
	}
	m.cachedIdx = cloneIndex(out)
	m.cacheModTime = fi.ModTime()
	m.cacheSize = fi.Size()
	m.cacheValid = true
	return out, nil
}

func (m *Manager) saveIndexLocked(idx indexFile) error {
	if err := os.MkdirAll(m.stateRoot, 0o700); err != nil {
		return fmt.Errorf("create state dir: %w", err)
	}
	idx.Version = 1
	if idx.Records == nil {
		idx.Records = make(map[string]proto.WorktreeRecord)
	}
	data, err := json.MarshalIndent(idx, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(m.stateRoot, "worktrees.json.tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(append(data, '\n')); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, m.indexPath()); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	m.cacheValid = false
	return nil
}

func (m *Manager) reserveEnv(envID string) (func(), error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, busy := m.inFlight[envID]; busy {
		return nil, fmt.Errorf("%w: operation already in progress for env %s", ErrWorktreeExists, envID)
	}
	m.inFlight[envID] = struct{}{}
	return func() {
		m.mu.Lock()
		delete(m.inFlight, envID)
		m.mu.Unlock()
	}, nil
}

func pathOverlaps(a, b string) bool {
	ca := filepath.Clean(a)
	cb := filepath.Clean(b)
	if ca == cb {
		return true
	}
	return strings.HasPrefix(ca, cb+string(filepath.Separator)) || strings.HasPrefix(cb, ca+string(filepath.Separator))
}
