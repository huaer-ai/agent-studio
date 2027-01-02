package ai.agentstudio.android.data

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

@Serializable
data class RpcRequestEnvelope(
    val type: String = "client-request",
    val rpcId: String,
    val method: String,
    val payload: JsonObject,
)

@Serializable
data class RpcErrorBody(
    val code: String? = null,
    val message: String? = null,
)

@Serializable
data class RpcResultEnvelope(
    val ok: Boolean = false,
    val value: JsonElement? = null,
    val error: RpcErrorBody? = null,
)

@Serializable
data class RpcResponseEnvelope(
    val result: RpcResultEnvelope? = null,
)

@Serializable
data class HostDto(
    @SerialName("host_id") val hostId: String = "",
    val name: String = "",
    val state: String = "",
    val transport: String = "",
    @SerialName("daemon_online") val daemonOnline: Boolean = false,
    @SerialName("error_code") val errorCode: String? = null,
)

@Serializable
data class WorkspaceConnectionDto(
    val state: String = "disconnected",
    val code: String? = null,
)

@Serializable
data class WorkspaceDto(
    @SerialName("workspace_id") val workspaceId: String = "",
    @SerialName("dsh_workspace_id") val dshWorkspaceId: String? = null,
    @SerialName("host_id") val hostId: String = "",
    val name: String = "",
    val kind: String = "host",
    val state: String = "",
    @SerialName("remote_root") val remoteRoot: String = "",
    @SerialName("container_id") val containerId: String? = null,
    val connection: WorkspaceConnectionDto? = null,
)

@Serializable
data class PendingApprovalDto(
    @SerialName("approval_id") val approvalId: String? = null,
    val tool: String? = null,
    val summary: String? = null,
    val command: String? = null,
)

@Serializable
data class UsageSummaryDto(
    @SerialName("input_tokens") val inputTokens: Long = 0,
    @SerialName("output_tokens") val outputTokens: Long = 0,
    @SerialName("total_tokens") val totalTokens: Long = 0,
    @SerialName("cost_usd") val costUsd: Double = 0.0,
)

@Serializable
data class AgentRunDto(
    @SerialName("run_id") val runId: String = "",
    @SerialName("environment_id") val environmentId: String = "",
    @SerialName("session_id") val sessionId: String? = null,
    val backend: String = "",
    val model: String = "",
    val state: String = "",
    val label: String? = null,
    @SerialName("pending_approval_id") val pendingApprovalId: String? = null,
    @SerialName("pending_approval") val pendingApproval: PendingApprovalDto? = null,
    @SerialName("started_at") val startedAt: String? = null,
    @SerialName("finished_at") val finishedAt: String? = null,
    @SerialName("error_code") val errorCode: String? = null,
    val error: String? = null,
    @SerialName("usage_summary") val usageSummary: UsageSummaryDto? = null,
)

@Serializable
data class AgentListResponse(
    val runs: List<AgentRunDto> = emptyList(),
)

@Serializable
data class ProjectDto(
    @SerialName("project_id") val projectId: String = "",
    val name: String = "",
    val description: String? = null,
    val state: String = "active",
    @SerialName("workspace_ids") val workspaceIds: List<String> = emptyList(),
)

@Serializable
data class ProjectListResponse(
    val projects: List<ProjectDto> = emptyList(),
)

@Serializable
data class WorkTaskDto(
    @SerialName("task_id") val taskId: String = "",
    val title: String = "",
    val status: String = "todo",
    val priority: String = "normal",
    @SerialName("project_id") val projectId: String? = null,
    @SerialName("environment_id") val environmentId: String? = null,
    @SerialName("workspace_name") val workspaceName: String? = null,
    @SerialName("host_name") val hostName: String? = null,
    @SerialName("session_id") val sessionId: String? = null,
    @SerialName("workflow_run_id") val workflowRunId: String? = null,
    @SerialName("pr_binding_id") val prBindingId: String? = null,
    @SerialName("pr_url") val prUrl: String? = null,
    @SerialName("live_pr_ci") val livePrCi: String? = null,
    @SerialName("live_pr_state") val livePrState: String? = null,
    @SerialName("live_workflow_status") val liveWorkflowStatus: String? = null,
    @SerialName("live_run_state") val liveRunState: String? = null,
    @SerialName("live_pending_approval") val livePendingApproval: Boolean = false,
    val notes: String? = null,
    @SerialName("next_step") val nextStep: String? = null,
    @SerialName("progress_note") val progressNote: String? = null,
    @SerialName("due_at") val dueAt: String? = null,
    @SerialName("due_date") val legacyDueDate: String? = null,
    @SerialName("updated_at") val updatedAt: String? = null,
    @SerialName("assignee_label") val assigneeLabel: String? = null,
    @SerialName("subtask_total") val subtaskTotal: Int = 0,
    @SerialName("subtask_done") val subtaskDone: Int = 0,
    @SerialName("comment_count") val commentCount: Int = 0,
) {
    val dueDate: String? get() = dueAt ?: legacyDueDate
}

@Serializable
data class TaskListResponse(
    val tasks: List<WorkTaskDto> = emptyList(),
)

@Serializable
data class TriageItemDto(
    @SerialName("triage_id") val triageId: String = "",
    val priority: String = "info",
    val state: String = "open",
    @SerialName("source_kind") val sourceKind: String = "",
    @SerialName("source") val rawSource: String = "",
    val title: String = "",
    val summary: String = "",
    @SerialName("suggested_action") val suggestedAction: String? = null,
    @SerialName("created_at") val createdAt: String? = null,
) {
    val source: String get() = sourceKind.ifBlank { rawSource }
}

@Serializable
data class TriageListResponse(
    val items: List<TriageItemDto> = emptyList(),
)

@Serializable
data class CheckpointDto(
    @SerialName("checkpoint_id") val checkpointId: String = "",
    val title: String = "",
    val summary: String? = null,
    val state: String = "",
    @SerialName("environment_id") val environmentId: String? = null,
    @SerialName("expected_head_sha") val expectedHeadSha: String? = null,
    @SerialName("created_at") val createdAt: String? = null,
)

@Serializable
data class CheckpointListResponse(
    val checkpoints: List<CheckpointDto> = emptyList(),
)

@Serializable
data class MemoryItemDto(
    @SerialName("memory_id") val memoryId: String = "",
    val scope: String = "global",
    val category: String = "fact",
    val key: String = "",
    val value: String = "",
    val confirmed: Boolean = false,
    @SerialName("updated_at") val updatedAt: String? = null,
)

@Serializable
data class MemoryListResponse(
    val items: List<MemoryItemDto> = emptyList(),
    val memories: List<MemoryItemDto> = emptyList(),
) {
    val allItems: List<MemoryItemDto> get() = if (items.isNotEmpty()) items else memories
}

@Serializable
data class AssistantScheduleDto(
    val id: String = "",
    val title: String = "",
    val prompt: String = "",
    val enabled: Boolean = true,
    @SerialName("schedule_label") val scheduleLabel: String? = null,
    @SerialName("next_run_at") val nextRunAt: String? = null,
)

@Serializable
data class AssistantScheduleListResponse(
    val schedules: List<AssistantScheduleDto> = emptyList(),
)

@Serializable
data class AssistantHomeResponse(
    @SerialName("session_id") val sessionId: String? = null,
    @SerialName("dsh_workspace_id") val dshWorkspaceId: String? = null,
)

@Serializable
data class PatrolStatusDto(
    val enabled: Boolean = false,
    @SerialName("interval_minutes") val intervalMinutes: Int = 15,
    @SerialName("last_run_at") val lastRunAt: String? = null,
    @SerialName("updated_at") val updatedAt: String? = null,
    @SerialName("next_run_at") val nextRunAt: String? = null,
)

@Serializable
data class PatrolStatusResponse(
    val patrol: PatrolStatusDto? = null,
)

@Serializable
data class SessionSummaryDto(
    @SerialName("session_id") val sessionId: String = "",
    val title: String = "",
    @SerialName("workspace_id") val workspaceId: String? = null,
    @SerialName("workspace_name") val workspaceName: String? = null,
    @SerialName("project_id") val projectId: String? = null,
    @SerialName("project_name") val projectName: String? = null,
    @SerialName("is_super_agent") val isSuperAgent: Boolean = false,
    @SerialName("run_state") val runState: String? = null,
    @SerialName("pending_approval") val pendingApproval: Boolean = false,
)

@Serializable
data class SessionSearchResponse(
    val sessions: List<SessionSummaryDto> = emptyList(),
)

@Serializable
data class ChatImageMetaDto(
    val index: Int = -1,
    val name: String = "image",
    @SerialName("media_type") val mediaType: String = "image/png",
    @SerialName("attachment_id") val attachmentId: String? = null,
)

@Serializable
data class ChatMessageDto(
    val seq: Int = 0,
    val role: String = "assistant",
    val text: String = "",
    val reasoning: String = "",
    val images: List<ChatImageMetaDto> = emptyList(),
    @SerialName("tool_calls") val toolCalls: List<String> = emptyList(),
    @SerialName("tool_name") val toolName: String? = null,
    @SerialName("tool_is_error") val toolIsError: Boolean = false,
    val interrupted: Boolean = false,
    @SerialName("timestamp_ms") val timestampMs: Long = 0,
)

@Serializable
data class ChatHistoryResponse(
    @SerialName("session_id") val sessionId: String = "",
    val title: String = "",
    val running: Boolean = false,
    val cursor: Int = 0,
    @SerialName("has_more") val hasMore: Boolean = false,
    @SerialName("next_before_seq") val nextBeforeSeq: Int? = null,
    val messages: List<ChatMessageDto> = emptyList(),
)

@Serializable
data class WorkflowRunDto(
    @SerialName("workflow_run_id") val workflowRunId: String = "",
    @SerialName("playbook_id") val playbookId: String = "",
    val status: String = "",
    val goal: String = "",
    @SerialName("environment_id") val environmentId: String = "",
    @SerialName("current_stage_id") val currentStageId: String? = null,
    @SerialName("current_stage") val legacyCurrentStage: String? = null,
    @SerialName("updated_at") val updatedAt: String? = null,
) {
    val currentStage: String? get() = currentStageId ?: legacyCurrentStage
}

@Serializable
data class WorkflowListResponse(
    val workflows: List<WorkflowRunDto> = emptyList(),
)

@Serializable
data class GitStatusFileDto(
    val path: String = "",
    val status: String = "",
    val staged: Boolean = false,
    val untracked: Boolean = false,
)

@Serializable
data class GitStatusResponse(
    val branch: String = "",
    val files: List<GitStatusFileDto> = emptyList(),
    val entries: List<GitStatusFileDto> = emptyList(),
) {
    val allFiles: List<GitStatusFileDto> get() = if (files.isNotEmpty()) files else entries
}

@Serializable
data class GitDiffResponse(
    val path: String = "",
    val diff: String = "",
    val patch: String = "",
) {
    val unifiedDiff: String get() = diff.ifEmpty { patch }
}

@Serializable
data class TerminalSessionDto(
    @SerialName("term_id") val termId: String = "",
    @SerialName("workspace_id") val workspaceId: String = "",
    val name: String = "",
    @SerialName("title") val rawTitle: String = "",
    val state: String = "running",
    @SerialName("detected_port") val detectedPort: Int? = null,
) {
    val title: String get() = name.ifBlank { rawTitle }
}

@Serializable
data class TerminalListResponse(
    val terminals: List<TerminalSessionDto> = emptyList(),
)

@Serializable
data class TerminalReadResponse(
    @SerialName("term_id") val termId: String = "",
    val output: String = "",
    val text: String = "",
    val seq: Int = 0,
    val closed: Boolean = false,
    val reset: Boolean = false,
) {
    val content: String get() = output.ifEmpty { text }
}

data class TriagePromoteResult(
    val promoted: Boolean = false,
    val mode: String = "assistant",
    val sessionId: String? = null,
    val workflowRunId: String? = null,
    val needsAssistantSession: Boolean = false,
    val message: String = "",
)

data class RunReplayEntry(
    val seq: Int = 0,
    val kind: String = "",
    val text: String = "",
)

@Serializable
data class PreviewSessionDto(
    @SerialName("preview_id") val previewId: String = "",
    @SerialName("workspace_id") val workspaceId: String = "",
    @SerialName("target_port") val targetPort: Int = 0,
    val url: String = "",
    @SerialName("expires_at") val expiresAt: String? = null,
)

@Serializable
data class PreviewListResponse(
    val previews: List<PreviewSessionDto> = emptyList(),
)

@Serializable
data class ChatImageUpload(
    @SerialName("media_type") val mediaType: String,
    @SerialName("data_base64") val dataBase64: String,
    val name: String,
)
