package worktree

import (
	"context"
	"fmt"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/gitguard"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

var containerGitEnv = []string{
	"GIT_TERMINAL_PROMPT=0",
	"GIT_CONFIG_NOSYSTEM=1",
	"GIT_CONFIG_GLOBAL=/dev/null",
	"GIT_OPTIONAL_LOCKS=0",
	"LC_ALL=C",
}

// Status reports dirty/ahead/behind/commits for a managed worktree while enforcing M2 §3.3
// Execution-Location Separation: running sandbox clones are inspected ONLY via docker exec inside
// the container; host inspection runs ONLY for stopped sandboxes (with Second Line of Defense) or host-worktree.
func (m *Manager) Status(ctx context.Context, p proto.WorktreeStatusParams) (proto.WorktreeStatusResult, error) {
	if !safeEnvIDRe.MatchString(p.EnvID) {
		return proto.WorktreeStatusResult{}, fmt.Errorf("%w: invalid env_id %q", ErrInvalidWorktreeParam, p.EnvID)
	}
	m.mu.Lock()
	idx, err := m.loadIndexLocked()
	m.mu.Unlock()
	if err != nil {
		return proto.WorktreeStatusResult{}, err
	}
	rec, ok := idx.Records[p.EnvID]
	if !ok {
		return proto.WorktreeStatusResult{}, fmt.Errorf("%w: no managed worktree for env %s", ErrWorktreeNotFound, p.EnvID)
	}
	if rec.Mode == proto.WorktreeModeSandboxClone {
		if m.sandbox != nil {
			cid, running, rerr := m.sandbox.HasRunningContainerForEnv(ctx, rec.EnvID)
			if rerr != nil {
				// Fail closed: never touch host .git when container running state cannot be determined.
				return proto.WorktreeStatusResult{}, fmt.Errorf("check running container for %s: %w", rec.EnvID, rerr)
			}
			if running {
				return m.statusSandboxInContainer(ctx, rec, cid)
			}
		}
		return m.statusSandboxStopped(ctx, rec)
	}
	return m.statusHostWorktree(ctx, rec)
}

func baseStatusResult(rec proto.WorktreeRecord, location string) proto.WorktreeStatusResult {
	return proto.WorktreeStatusResult{
		EnvID:             rec.EnvID,
		Path:              rec.Path,
		Mode:              rec.Mode,
		ParentRepoRoot:    rec.ParentRepoRoot,
		BaseRef:           rec.BaseRef,
		BaseCommit:        rec.BaseCommit,
		Branch:            rec.Branch,
		HasUpstream:       rec.HasUpstream,
		UpstreamURL:       rec.UpstreamURL,
		Commits:           make([]proto.WorktreeCommitSummary, 0),
		ExecutionLocation: location,
	}
}

func (m *Manager) statusSandboxInContainer(ctx context.Context, rec proto.WorktreeRecord, containerID string) (proto.WorktreeStatusResult, error) {
	res := baseStatusResult(rec, "container")
	runInBox := func(subArgs ...string) (string, string, error) {
		args := append(gitguard.HardenedBaseArgs(), subArgs...)
		return m.sandbox.ExecInContainer(ctx, containerID, containerGitEnv, append([]string{"git"}, args...)...)
	}
	return m.collectGitStatus(ctx, res, rec, runInBox, true)
}

func (m *Manager) statusSandboxStopped(ctx context.Context, rec proto.WorktreeRecord) (proto.WorktreeStatusResult, error) {
	res := baseStatusResult(rec, "host-stopped")
	lockedEnv, err := gitguard.VerifyCopyGitDir(m.worktreesRoot, rec.Path)
	if err != nil {
		res.Dirty = true
		res.Tampered = true
		res.TamperReason = err.Error()
		return res, nil
	}
	gitDir := filepath.Join(rec.Path, ".git")
	if err := gitguard.CheckUnsafeRepoConfig(ctx, gitDir, true); err != nil {
		res.Dirty = true
		res.Tampered = true
		res.TamperReason = err.Error()
		return res, nil
	}
	runLocked := func(subArgs ...string) (string, string, error) {
		return gitguard.RunGit(ctx, "", false, lockedEnv, subArgs...)
	}
	return m.collectGitStatus(ctx, res, rec, runLocked, false)
}

func (m *Manager) statusHostWorktree(ctx context.Context, rec proto.WorktreeRecord) (proto.WorktreeStatusResult, error) {
	res := baseStatusResult(rec, "host")
	gitDir, lockedEnv, err := gitguard.VerifyHostWorktreeGitFile(m.worktreesRoot, rec.Path, rec.ParentRepoRoot)
	if err != nil {
		res.Dirty = true
		res.Tampered = true
		res.TamperReason = err.Error()
		return res, nil
	}
	if err := gitguard.CheckUnsafeRepoConfig(ctx, gitDir, false); err != nil {
		res.Dirty = true
		res.Tampered = true
		res.TamperReason = err.Error()
		return res, nil
	}
	if err := gitguard.CheckUnsafeRepoConfig(ctx, filepath.Join(rec.ParentRepoRoot, ".git"), false); err != nil {
		res.Dirty = true
		res.Tampered = true
		res.TamperReason = err.Error()
		return res, nil
	}
	runLocked := func(subArgs ...string) (string, string, error) {
		return gitguard.RunGit(ctx, "", false, lockedEnv, subArgs...)
	}
	return m.collectGitStatus(ctx, res, rec, runLocked, false)
}

type gitExecFn func(subArgs ...string) (stdout, stderr string, err error)

func isDockerExecTransportError(ctx context.Context, stderr string) bool {
	if ctx.Err() != nil {
		return true
	}
	lower := strings.ToLower(stderr)
	return strings.Contains(lower, "cannot connect to the docker daemon") ||
		strings.Contains(lower, "no such container") ||
		strings.Contains(lower, "is not running") ||
		strings.Contains(lower, "permission denied while trying to connect")
}

func (m *Manager) collectGitStatus(ctx context.Context, res proto.WorktreeStatusResult, rec proto.WorktreeRecord, run gitExecFn, inContainer bool) (proto.WorktreeStatusResult, error) {
	stOut, stErr, err := run("status", "--porcelain=v2", "--branch", "-z")
	if err != nil {
		if inContainer && isDockerExecTransportError(ctx, stErr) {
			return proto.WorktreeStatusResult{}, fmt.Errorf("container git status transport error: %s (%w)", strings.TrimSpace(stErr), err)
		}
		res.Dirty = true
		res.Tampered = true
		msg := strings.TrimSpace(stErr)
		if msg == "" {
			msg = err.Error()
		}
		res.TamperReason = "git status failed: " + msg
		return res, nil
	}
	parsePorcelainV2Z(stOut, &res)

	baseSpec := strings.TrimSpace(rec.BaseCommit)
	if baseSpec == "" {
		baseSpec = strings.TrimSpace(rec.BaseRef)
	}
	if baseSpec != "" {
		abOut, _, abErr := run("rev-list", "--left-right", "--count", baseSpec+"...HEAD")
		if abErr == nil {
			res.Behind, res.Ahead = parseAheadBehind(abOut)
		}
		logOut, _, logErr := run("log", "--format=%H%x1f%h%x1f%aI%x1f%s", "-n", "50", baseSpec+"..HEAD")
		if logErr == nil {
			res.Commits = parseCommitLog(logOut)
		}
	}
	return res, nil
}

func parsePorcelainV2Z(raw string, res *proto.WorktreeStatusResult) {
	parts := strings.Split(raw, "\x00")
	for i := 0; i < len(parts); i++ {
		entry := parts[i]
		if entry == "" {
			continue
		}
		switch {
		case strings.HasPrefix(entry, "# branch.oid "):
			oid := strings.TrimSpace(strings.TrimPrefix(entry, "# branch.oid "))
			if oid != "" && oid != "(initial)" {
				res.Head = oid
			}
		case strings.HasPrefix(entry, "# branch.head "):
			head := strings.TrimSpace(strings.TrimPrefix(entry, "# branch.head "))
			if head != "" && head != "(detached)" {
				res.Branch = head
			}
		case strings.HasPrefix(entry, "1 ") && len(entry) >= 4:
			if entry[2] != '.' {
				res.Staged++
			}
			if entry[3] != '.' {
				res.Unstaged++
			}
		case strings.HasPrefix(entry, "2 ") && len(entry) >= 4:
			if entry[2] != '.' {
				res.Staged++
			}
			if entry[3] != '.' {
				res.Unstaged++
			}
			// Rename/copy records carry a second NUL-terminated field (origPath).
			i++
		case strings.HasPrefix(entry, "u "):
			res.Unstaged++
		case strings.HasPrefix(entry, "? "):
			res.Untracked++
		}
	}
	res.Dirty = res.Staged > 0 || res.Unstaged > 0 || res.Untracked > 0
}

func parseAheadBehind(raw string) (behind, ahead int) {
	fields := strings.Fields(strings.TrimSpace(raw))
	if len(fields) < 2 {
		return 0, 0
	}
	b, _ := strconv.Atoi(fields[0])
	a, _ := strconv.Atoi(fields[1])
	return b, a
}

func parseCommitLog(raw string) []proto.WorktreeCommitSummary {
	out := make([]proto.WorktreeCommitSummary, 0)
	for _, line := range strings.Split(strings.TrimSpace(raw), "\n") {
		if line == "" {
			continue
		}
		cols := strings.SplitN(line, "\x1f", 4)
		if len(cols) < 4 {
			continue
		}
		out = append(out, proto.WorktreeCommitSummary{
			Hash:    cols[0],
			Short:   cols[1],
			Date:    cols[2],
			Subject: cols[3],
		})
	}
	return out
}
