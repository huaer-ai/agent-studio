// Package proto defines the JSON-RPC 2.0 + event stream wire DTOs backed by embedded daemon/proto/daemon-rpc.v1.json.
package proto

import (
	"encoding/json"
	"slices"

	contract "github.com/deepseek-ai/agent-studio-daemon/proto"
)

var DaemonVersion = "0.5.0"

// ProtocolVersion comes directly from the embedded daemon/proto/daemon-rpc.v1.json contract.
var ProtocolVersion = contract.Loaded.ProtocolVersion

// WireRunStatus is a wire status string whose values come from contract.Loaded.Enums.RunState.
type WireRunStatus string

// RunStatusAt resolves the canonical wire status by contract index (0=initial, 1=normal end, 2=interrupted, 3=failed).
func RunStatusAt(idx int) WireRunStatus {
	return WireRunStatus(contract.Loaded.Enums.RunState[idx])
}

// IsTerminal reports whether s is a non-initial (terminal) wire status per contract.Loaded.Enums.RunState.
func (s WireRunStatus) IsTerminal() bool {
	return string(s) != contract.Loaded.Enums.RunState[0]
}

// BackendName enumerates supported backend names validated against contract.Loaded.Enums.AgentBackend.
type BackendName string
const (
	BackendDsh BackendName = "dsh"; BackendClaudeCode BackendName = "claude-code"
	BackendCodex BackendName = "codex"; BackendAgy BackendName = "agy"; BackendOpencode BackendName = "opencode"
)

// ValidBackend reports whether b is listed in daemon-rpc.v1.json AgentBackend (or legacy alias "claude").
func ValidBackend(b BackendName) bool {
	if b == "claude" || IsHarnessBackend(b) {
		return true
	}
	return slices.Contains(contract.Loaded.Enums.AgentBackend, string(b))
}

// NormalizeBackend canonicalizes "claude" to "claude-code".
func NormalizeBackend(b BackendName) BackendName {
	if b == "claude" {
		return BackendClaudeCode
	}
	return b
}

// Request is a JSON-RPC 2.0 request frame.
type Request struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

// Response is a JSON-RPC 2.0 response frame.
type Response struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *RPCError       `json:"error,omitempty"`
}

// Notification is a server-to-client JSON-RPC 2.0 notification frame (no id).
type Notification struct {
	JSONRPC string `json:"jsonrpc"`
	Method  string `json:"method"`
	Params  any    `json:"params"`
}

// RPCError carries structured domain error codes across daemon_rpc.
type RPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

// DockerInfo reports Docker availability and Rootless status.
type DockerInfo struct {
	Available     bool   `json:"available"`
	Rootless      bool   `json:"rootless"`
	ServerVersion string `json:"server_version,omitempty"`
}

// DaemonInfoResult is the response of daemon.info.
type DaemonInfoResult struct {
	Version          string            `json:"version"`
	ProtocolVersion  string            `json:"protocol_version"`
	SHA256           string            `json:"sha256,omitempty"`
	OS               string            `json:"os"`
	Arch             string            `json:"arch"`
	PID              int               `json:"pid"`
	Identity         string            `json:"identity,omitempty"`
	Hostname         string            `json:"hostname,omitempty"`
	Tools            map[string]string `json:"tools,omitempty"`
	Docker           DockerInfo        `json:"docker"`
	DockerReady      bool              `json:"docker_ready,omitempty"`
	DockerRootless   bool              `json:"docker_rootless,omitempty"`
	ManagedConfigDir       string            `json:"managed_config_dir"`
	SandboxRootGuard       bool              `json:"sandbox_root_guard,omitempty"`
	SandboxReadOnlySupport bool              `json:"sandbox_read_only_support,omitempty"`
	HarnessSupport           bool              `json:"harness_support,omitempty"`
	SubscriptionProxySupport bool              `json:"subscription_proxy_support,omitempty"`
	AgySandboxTokenSupport   bool              `json:"agy_sandbox_token_support,omitempty"`
	PermissionModeSupport    bool              `json:"permission_mode_support,omitempty"`
	EgressSocket           string            `json:"egress_socket"`
}

// EgressRule defines one container-external egress routing rule.
type EgressRule struct {
	Match         string `json:"match"`
	Action        string `json:"action"` // upstream_proxy | direct | llm_gateway | deny
	Upstream      string `json:"upstream,omitempty"`
	CredentialRef string `json:"credential_ref,omitempty"`
}

// ModelProviderSpec mirrors dsh-llm-pi-ai configurable provider schema.
type ModelProviderSpec struct {
	API        string            `json:"api"`
	BaseURL    string            `json:"baseURL"`
	APIKeyRef  string            `json:"apiKeyRef,omitempty"`
	Headers    map[string]string `json:"headers,omitempty"`
	Models     []any             `json:"models,omitempty"`
}

// ModelConfig holds provider routes and backend bindings.
type ModelConfig struct {
	Providers       map[string]ModelProviderSpec `json:"providers,omitempty"`
	BackendBindings map[string]json.RawMessage   `json:"backend_bindings,omitempty"`
}

// GitConfig holds allowed Git hosts and credential reference.
type GitConfig struct {
	Hosts       []string          `json:"hosts"`
	Username    string            `json:"username,omitempty"`
	Credentials map[string]string `json:"credentials"`
}

// PluginSpec describes one execution-side agent plugin (GitHub, GitLab/self-hosted, git, npm, marketplace).
type PluginSpec struct {
	Name          string         `json:"name"`
	Backend       string         `json:"backend,omitempty"`
	SourceKind    string         `json:"source_kind,omitempty"`
	Source        string         `json:"source,omitempty"`
	Host          string         `json:"host,omitempty"`
	Repo          string         `json:"repo,omitempty"`
	Ref           string         `json:"ref,omitempty"`
	Marketplace   string         `json:"marketplace,omitempty"`
	Enabled       *bool          `json:"enabled,omitempty"`
	CredentialRef string         `json:"credential_ref,omitempty"`
	Config        map[string]any `json:"config,omitempty"`
}

// MCPServerSpec describes one MCP server configured in a Profile.
type MCPServerSpec struct {
	Transport   string            `json:"transport"`
	URL         string            `json:"url,omitempty"`
	Command     string            `json:"command,omitempty"`
	Args        []string          `json:"args,omitempty"`
	Env         map[string]string `json:"env,omitempty"`
	Credentials map[string]string `json:"credentials,omitempty"`
	Headers     map[string]string `json:"headers,omitempty"`
	Backends    []string          `json:"backends,omitempty"`
}

// ProfileSandboxSpec carries the subset of Profile.sandbox_spec relevant to profile.sync (e.g. credential ref exclusion).
type ProfileSandboxSpec struct {
	RegistryCredentialRef string `json:"registry_credential_ref,omitempty"`
}

// ProfileContent is the declarative Profile payload pushed by profile.sync.
type ProfileContent struct {
	Backends    map[string]json.RawMessage `json:"backends,omitempty"`
	Env         map[string]string          `json:"env,omitempty"`
	Secrets     []string                   `json:"secrets,omitempty"`
	EgressRules []EgressRule               `json:"egress_rules,omitempty"`
	ModelConfig *ModelConfig               `json:"model_config,omitempty"`
	Git         *GitConfig                 `json:"git,omitempty"`
	Forge       *ForgeConfig               `json:"forge,omitempty"`
	Skills      []string                   `json:"skills,omitempty"`
	MCPServers  map[string]MCPServerSpec   `json:"mcp_servers,omitempty"`
	Plugins     []PluginSpec               `json:"plugins,omitempty"`
	SandboxSpec *ProfileSandboxSpec        `json:"sandbox_spec,omitempty"`
}

// ProfileSyncParams is the request of profile.sync.
type ProfileSyncParams struct {
	ProfileID          string                                 `json:"profile_id"`
	Digest             string                                 `json:"digest"`
	Content            ProfileContent                         `json:"content"`
	ResolvedSecrets    map[string]string                      `json:"resolved_secrets,omitempty"`
	SubscriptionTokens map[string]SubscriptionTokenProjection `json:"subscription_tokens,omitempty"`
}

// PluginSyncFailure reports a per-plugin fetch failure or degraded cache reuse during profile.sync (#48).
type PluginSyncFailure struct {
	Name        string `json:"name"`
	Reason      string `json:"reason"`
	ReusedCache bool   `json:"reused_cache"`
	Error       string `json:"error"`
}

// ProfileSyncResult is the response of profile.sync.
type ProfileSyncResult struct {
	Digest           string              `json:"digest"`
	ManagedDir       string              `json:"managed_dir"`
	EgressRulesCount int                 `json:"egress_rules_count"`
	PluginsSynced    int                 `json:"plugins_synced"`
	PluginsProjected int                 `json:"plugins_projected,omitempty"`
	Warnings         []string            `json:"warnings,omitempty"`
	PluginFailures   []PluginSyncFailure `json:"plugin_failures,omitempty"`
}

// EgressDeniedEntry records one recently denied egress target in a bounded ring buffer (host/reason only, never paths or secrets).
type EgressDeniedEntry struct {
	Host      string `json:"host"`
	Reason    string `json:"reason"`
	Timestamp string `json:"timestamp"`
	Count     int64  `json:"count,omitempty"`
}

// EgressStatusResult is the response of egress.status.
type EgressStatusResult struct {
	SocketPath   string              `json:"socket_path"`
	Listening    bool                `json:"listening"`
	RulesCount   int                 `json:"rules_count"`
	DeniedCount  int64               `json:"denied_count"`
	ProxiedCount int64               `json:"proxied_count"`
	RecentDenied []EgressDeniedEntry `json:"recent_denied,omitempty"`
}

// RegistryAuth carries transient host-side Docker registry login credentials (never passed to container).
type RegistryAuth struct {
	Server   string `json:"server"`
	Username string `json:"username"`
	Password string `json:"password"`
}
// SandboxCreateParams is the request of sandbox.create.
type SandboxCreateParams struct {
	EnvID           string        `json:"env_id"`
	Owner           string        `json:"owner,omitempty"`
	Generation      int           `json:"generation,omitempty"`
	Name            string        `json:"name,omitempty"`
	WorkspaceRoot     string        `json:"workspace_root"`
	WorkspaceReadOnly bool          `json:"workspace_read_only,omitempty"`
	VerifySourceEnvID string        `json:"verify_source_env_id,omitempty"`
	GuardDshHome      string        `json:"protected_dsh_home,omitempty"`
	ProtectedRoots    []string      `json:"protected_roots,omitempty"`
	WorkspaceVolume   string        `json:"workspace_volume,omitempty"`
	Image             string        `json:"image"`
	CPUs              float64       `json:"cpus,omitempty"`
	MemoryMB          int           `json:"memory_mb,omitempty"`
	PIDsLimit         int           `json:"pids_limit,omitempty"`
	RegistryAuth      *RegistryAuth `json:"registry_auth,omitempty"`
}

// SandboxCreateResult is the response of sandbox.create.
type SandboxCreateResult struct {
	EnvID             string `json:"env_id"`
	ContainerID       string `json:"container_id"`
	NetworkMode       string `json:"network_mode"`
	Rootless          bool   `json:"rootless"`
	WorkspaceReadOnly bool   `json:"workspace_read_only,omitempty"`
	EgressSocketMount string `json:"egress_socket_mount"`
	AgentStateDir     string `json:"agent_state_dir"`
}

// SandboxInspectParams / SandboxInspectResult inspect container state.
type SandboxInspectParams struct {
	ContainerID       string   `json:"container_id"`
	WorkspaceRoot     string   `json:"workspace_root,omitempty"`
	WorkspaceReadOnly bool     `json:"workspace_read_only,omitempty"`
	VerifySourceEnvID string   `json:"verify_source_env_id,omitempty"`
	ProtectedRoots    []string `json:"protected_roots,omitempty"`
}
type SandboxInspectResult struct {
	Exists            bool   `json:"exists"`
	Running           bool   `json:"running"`
	Status            string `json:"status"`
	ContainerID       string `json:"container_id"`
	Image             string `json:"image,omitempty"`
	WorkspaceReadOnly bool   `json:"workspace_read_only,omitempty"`
}

// SandboxListEntry / SandboxListResult enumerate managed containers by label (Q3=B, E12).
type SandboxListEntry struct {
	EnvID       string `json:"env_id"`
	Owner       string `json:"owner,omitempty"`
	Generation  int    `json:"generation,omitempty"`
	ContainerID string `json:"container_id"`
	Running     bool   `json:"running"`
	Status      string `json:"status"`
}
type SandboxListResult struct {
	Containers []SandboxListEntry `json:"containers"`
}

// SandboxRemoveParams / SandboxRemoveResult remove a sandbox container.
type SandboxRemoveParams struct {
	ContainerID string `json:"container_id"`
	EnvID       string `json:"env_id,omitempty"`
	Force       bool   `json:"force,omitempty"`
}
type SandboxRemoveResult struct {
	ContainerID string `json:"container_id"`
	Removed     bool   `json:"removed"`
}

// AgentEvent is one monotonic seq-numbered event frame stored in RingBuffer (I11).
type AgentEvent struct {
	RunID     string         `json:"run_id"`
	Seq       uint64         `json:"seq"`
	Timestamp string         `json:"timestamp"`
	Kind      string         `json:"kind"`
	Data      map[string]any `json:"data,omitempty"`
}

// AgentStartParams starts a managed process run.
type AgentStartParams struct {
	RunID           string            `json:"run_id"`
	EnvID           string            `json:"env_id"`
	Backend         BackendName       `json:"backend"`
	Workdir         string            `json:"workdir"`
	ContainerID     string            `json:"container_id,omitempty"`
	Argv            []string          `json:"argv,omitempty"`
	Prompt          string            `json:"prompt,omitempty"`
	Model           string            `json:"model,omitempty"`
	ReasoningEffort string            `json:"reasoning_effort,omitempty"`
	PermissionMode  string            `json:"permission_mode,omitempty"`
	NativeSessionID string            `json:"native_session_id,omitempty"`
	ParentSessionID string            `json:"parent_session_id,omitempty"`
	ParentRunID     string            `json:"parent_run_id,omitempty"`
	Label           string            `json:"label,omitempty"`
	Env             map[string]string `json:"env,omitempty"`
	Harness         *HarnessSpec      `json:"harness,omitempty"`
}

// AgentRunSummary summarizes a managed process's live state on the wire.
type AgentRunSummary struct {
	RunID                    string        `json:"run_id"`
	EnvID                    string        `json:"env_id"`
	Backend                  BackendName   `json:"backend"`
	State                    WireRunStatus `json:"state"`
	Model                    string        `json:"model,omitempty"`
	ReasoningEffort          string        `json:"reasoning_effort,omitempty"`
	UnappliedReasoningEffort string        `json:"unapplied_reasoning_effort,omitempty"`
	NativeSessionID          string        `json:"native_session_id,omitempty"`
	ParentSessionID          string        `json:"parent_session_id,omitempty"`
	ParentRunID              string        `json:"parent_run_id,omitempty"`
	Label                    string        `json:"label,omitempty"`
	PendingApprovalID        string        `json:"pending_approval_id,omitempty"`
	ApprovalSeq              uint64        `json:"approval_seq,omitempty"`
	ExitSeq                  uint64        `json:"exit_seq,omitempty"`
	PID                      int           `json:"pid,omitempty"`
	ExitCode                 *int          `json:"exit_code,omitempty"`
	LastSeq                  uint64        `json:"last_seq"`
	Error                    string        `json:"error,omitempty"`
}

// AgentAttachParams / AgentAttachResult replay events after last_seq (I11).
type AgentAttachParams struct {
	RunID    string `json:"run_id"`
	LastSeq  uint64 `json:"last_seq"`
	MaxBytes int    `json:"max_bytes,omitempty"`
}
type AgentAttachResult struct {
	RunID                    string        `json:"run_id"`
	State                    WireRunStatus `json:"state"`
	Model                    string        `json:"model,omitempty"`
	ReasoningEffort          string        `json:"reasoning_effort,omitempty"`
	UnappliedReasoningEffort string        `json:"unapplied_reasoning_effort,omitempty"`
	NativeSessionID          string        `json:"native_session_id,omitempty"`
	ParentSessionID          string        `json:"parent_session_id,omitempty"`
	ParentRunID              string        `json:"parent_run_id,omitempty"`
	Label                    string        `json:"label,omitempty"`
	PendingApprovalID        string        `json:"pending_approval_id,omitempty"`
	ApprovalSeq              uint64        `json:"approval_seq,omitempty"`
	ExitSeq                  uint64        `json:"exit_seq,omitempty"`
	ExitCode                 *int          `json:"exit_code,omitempty"`
	Error                    string        `json:"error,omitempty"`
	LastSeq                  uint64        `json:"last_seq"`
	Truncated                bool          `json:"truncated"`
	HasMore                  bool          `json:"has_more,omitempty"`
	NextSeq                  uint64        `json:"next_seq,omitempty"`
	Events                   []AgentEvent  `json:"events"`
}

// AgentInputParams delivers stdin input to a live managed run.
type AgentInputParams struct {
	RunID string `json:"run_id"`
	Text  string `json:"text"`
	EOF   bool   `json:"eof,omitempty"`
}
type AgentInputResult struct {
	RunID    string `json:"run_id"`
	Accepted bool   `json:"accepted"`
}

// AgentApproveParams resolves a pending approval card.
type AgentApproveParams struct {
	RunID      string `json:"run_id"`
	ApprovalID string `json:"approval_id"`
	Decision   string `json:"decision"` // allow | deny
	Reason     string `json:"reason,omitempty"`
}
type AgentApproveResult struct {
	RunID      string `json:"run_id"`
	ApprovalID string `json:"approval_id"`
	Decision   string `json:"decision"`
	Applied    bool   `json:"applied"`
}

// AgentSwitchModelParams switches model within the same backend (T3 Code style).
type AgentSwitchModelParams struct {
	RunID           string `json:"run_id"`
	Model           string `json:"model"`
	ReasoningEffort string `json:"reasoning_effort,omitempty"`
}
type AgentSwitchModelResult struct {
	RunID                    string      `json:"run_id"`
	Backend                  BackendName `json:"backend"`
	Model                    string      `json:"model"`
	ReasoningEffort          string      `json:"reasoning_effort,omitempty"`
	UnappliedReasoningEffort string      `json:"unapplied_reasoning_effort,omitempty"`
	Seq                      uint64      `json:"seq"`
}

// AgentCancelParams cancels a managed run.
type AgentCancelParams struct {
	RunID string `json:"run_id"`
	Force bool   `json:"force,omitempty"`
}
type AgentCancelResult struct {
	RunID string        `json:"run_id"`
	State WireRunStatus `json:"state"`
}

// AgentListParams / AgentListResult list managed runs.
type AgentListParams struct {
	EnvID string `json:"env_id,omitempty"`
}
type AgentListResult struct {
	Runs []AgentRunSummary `json:"runs"`
}
