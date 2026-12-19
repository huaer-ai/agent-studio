package proto

const (
	WorktreeModeSandboxClone = "sandbox-clone"
	WorktreeModeHostWorktree = "host-worktree"
)

// WorktreeCreateParams is the request payload for worktree.create (M2).
type WorktreeCreateParams struct {
	EnvID               string   `json:"env_id"`
	RepoRoot            string   `json:"repo_root"`
	Branch              string   `json:"branch"`
	BaseRef             string   `json:"base_ref,omitempty"`
	Mode                string   `json:"mode"` // sandbox-clone | host-worktree
	AllowedGitHosts     []string `json:"allowed_git_hosts,omitempty"`
	EnforceAllowedHosts bool     `json:"enforce_allowed_hosts,omitempty"`
	GuardDshHome        string   `json:"protected_dsh_home,omitempty"`
	ProtectedRoots      []string `json:"protected_roots,omitempty"`
}

// WorktreeCreateResult is the response of worktree.create.
type WorktreeCreateResult struct {
	EnvID          string `json:"env_id"`
	Path           string `json:"path"`
	Mode           string `json:"mode"`
	ParentRepoRoot string `json:"parent_repo_root"`
	BaseRef        string `json:"base_ref"`
	BaseCommit     string `json:"base_commit,omitempty"`
	Branch         string `json:"branch"`
	Head           string `json:"head"`
	HasUpstream    bool   `json:"has_upstream"`
	UpstreamURL    string `json:"upstream_url,omitempty"`
}

// WorktreeStatusParams is the request payload for worktree.status.
type WorktreeStatusParams struct {
	EnvID string `json:"env_id"`
}

// WorktreeCommitSummary describes one commit ahead of base_ref.
type WorktreeCommitSummary struct {
	Hash    string `json:"hash"`
	Short   string `json:"short"`
	Subject string `json:"subject"`
	Date    string `json:"date,omitempty"`
}

// WorktreeStatusResult is the response of worktree.status (M2).
type WorktreeStatusResult struct {
	EnvID             string                  `json:"env_id"`
	Path              string                  `json:"path"`
	Mode              string                  `json:"mode"`
	ParentRepoRoot    string                  `json:"parent_repo_root"`
	BaseRef           string                  `json:"base_ref"`
	BaseCommit        string                  `json:"base_commit,omitempty"`
	Branch            string                  `json:"branch"`
	Head              string                  `json:"head,omitempty"`
	HasUpstream       bool                    `json:"has_upstream"`
	UpstreamURL       string                  `json:"upstream_url,omitempty"`
	Dirty             bool                    `json:"dirty"`
	Staged            int                     `json:"staged"`
	Unstaged          int                     `json:"unstaged"`
	Untracked         int                     `json:"untracked"`
	Ahead             int                     `json:"ahead"`
	Behind            int                     `json:"behind"`
	Commits           []WorktreeCommitSummary `json:"commits"`
	Tampered          bool                    `json:"tampered,omitempty"`
	TamperReason      string                  `json:"tamper_reason,omitempty"`
	ExecutionLocation string                  `json:"execution_location"` // container | host-stopped | host
}

// WorktreeRemoveParams is the request payload for worktree.remove.
type WorktreeRemoveParams struct {
	EnvID string `json:"env_id"`
	Force bool   `json:"force,omitempty"`
}

// WorktreeRemoveResult is the response of worktree.remove.
type WorktreeRemoveResult struct {
	EnvID      string `json:"env_id"`
	Path       string `json:"path,omitempty"`
	Removed    bool   `json:"removed"`
	WasOrphan  bool   `json:"was_orphan,omitempty"`
	GitInvoked bool   `json:"git_invoked"`
}

// WorktreeRecord is one daemon-owned managed worktree index entry stored in stateRoot/worktrees.json.
type WorktreeRecord struct {
	EnvID          string `json:"env_id"`
	Path           string `json:"path"`
	Mode           string `json:"mode"`
	ParentRepoRoot string `json:"parent_repo_root"`
	BaseRef        string `json:"base_ref"`
	BaseCommit     string `json:"base_commit,omitempty"`
	Branch         string `json:"branch"`
	HasUpstream    bool   `json:"has_upstream"`
	UpstreamURL    string `json:"upstream_url,omitempty"`
	CreatedAt      string `json:"created_at"`
}

// WorktreeOrphan represents an untracked directory found under worktrees_root during reconcile (F4).
type WorktreeOrphan struct {
	EnvID string `json:"env_id"`
	Path  string `json:"path"`
}

// WorktreeListResult is the response of worktree.list.
type WorktreeListResult struct {
	WorktreesRoot string           `json:"worktrees_root"`
	Records       []WorktreeRecord `json:"records"`
	Orphans       []WorktreeOrphan `json:"orphans"`
}
