package ai.agentstudio.android.util

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.data.WorkTaskDto
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

@Serializable
data class TaskAssigneeDto(
    @SerialName("workspace_id") val workspaceId: String = "",
    @SerialName("workspace_name") val workspaceName: String = "",
    val backend: String = "",
    val model: String = "",
    val label: String = "",
)

@Serializable
data class TaskSubtaskDto(
    val id: String = "",
    val title: String = "",
    val done: Boolean = false,
    @SerialName("created_at") val createdAt: String? = null,
)

@Serializable
data class TaskCommentDto(
    val id: String = "",
    @SerialName("author_kind") val authorKind: String = "owner",
    @SerialName("author_label") val authorLabel: String = "我",
    val body: String = "",
    @SerialName("run_id") val runId: String? = null,
    @SerialName("created_at") val createdAt: String? = null,
)

@Serializable
data class TaskRunSummaryDto(
    @SerialName("run_id") val runId: String = "",
    @SerialName("session_id") val sessionId: String? = null,
    @SerialName("environment_id") val environmentId: String? = null,
    val backend: String = "",
    val model: String = "",
    val state: String = "",
    val label: String? = null,
    @SerialName("started_at") val startedAt: String? = null,
    @SerialName("finished_at") val finishedAt: String? = null,
    @SerialName("cost_usd") val costUsd: Double = 0.0,
    val error: String? = null,
    @SerialName("last_text") val lastText: String? = null,
)

@Serializable
data class TaskArtifactDto(
    val id: String = "",
    val label: String = "",
    val text: String = "",
)

@Serializable
data class TaskDetailBundleDto(
    val task: WorkTaskDto = WorkTaskDto(),
    val assignee: TaskAssigneeDto? = null,
    @SerialName("auto_review_gate") val autoReviewGate: Boolean = true,
    val subtasks: List<TaskSubtaskDto> = emptyList(),
    val comments: List<TaskCommentDto> = emptyList(),
    val runs: List<TaskRunSummaryDto> = emptyList(),
    val artifacts: List<TaskArtifactDto> = emptyList(),
    @SerialName("total_cost_usd") val totalCostUsd: Double = 0.0,
)

@Serializable
data class TaskSubtaskMutateResponse(
    @SerialName("task_id") val taskId: String = "",
    val subtasks: List<TaskSubtaskDto> = emptyList(),
)

@Serializable
data class TaskCommentAddResponse(
    @SerialName("task_id") val taskId: String = "",
    val comment: TaskCommentDto? = null,
    val comments: List<TaskCommentDto> = emptyList(),
)

@Serializable
data class TaskDispatchResponse(
    val task: WorkTaskDto = WorkTaskDto(),
    @SerialName("run_id") val runId: String = "",
    @SerialName("session_id") val sessionId: String? = null,
    val assignee: TaskAssigneeDto? = null,
    val comment: TaskCommentDto? = null,
    val comments: List<TaskCommentDto> = emptyList(),
    val subtasks: List<TaskSubtaskDto> = emptyList(),
)

@Serializable
data class ApprovalAuditEventDto(
    @SerialName("event_id") val eventId: String = "",
    val action: String = "",
    @SerialName("resource_id") val resourceId: String? = null,
    val outcome: String = "",
    val details: JsonObject = JsonObject(emptyMap()),
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class ApprovalHistoryPageDto(
    val events: List<ApprovalAuditEventDto> = emptyList(),
    @SerialName("has_more") val hasMore: Boolean = false,
    @SerialName("next_before_created_at") val nextBeforeCreatedAt: String? = null,
    @SerialName("total_count") val totalCount: Int = 0,
)

/**
 * Wave X2 mobile RPC bridge for Multica-grade Task Autonomy (subtasks, comments, agent dispatch,
 * run history & cost/artifacts) and Muse.ai-grade Approval History (`audit.list` category=approvals).
 */
object MobileTaskAutonomyOps {
    suspend fun loadTaskDetail(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        taskId: String,
    ): TaskDetailBundleDto = rpc.call(
        profile,
        "task.detail.get",
        buildJsonObject { put("task_id", taskId) },
        TaskDetailBundleDto.serializer(),
    )

    suspend fun mutateSubtask(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        taskId: String,
        action: String,
        title: String? = null,
        subtaskId: String? = null,
        done: Boolean? = null,
    ): List<TaskSubtaskDto> = rpc.call(
        profile,
        "task.subtask.mutate",
        buildJsonObject {
            put("task_id", taskId)
            put("action", action)
            if (!title.isNullOrBlank()) put("title", title.trim())
            if (!subtaskId.isNullOrBlank()) put("subtask_id", subtaskId)
            if (done != null) put("done", done)
        },
        TaskSubtaskMutateResponse.serializer(),
    ).subtasks

    suspend fun addTaskComment(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        taskId: String,
        body: String,
        authorLabel: String? = null,
    ): List<TaskCommentDto> = rpc.call(
        profile,
        "task.comment.add",
        buildJsonObject {
            put("task_id", taskId)
            put("body", body.trim())
            if (!authorLabel.isNullOrBlank()) put("author_label", authorLabel.trim())
        },
        TaskCommentAddResponse.serializer(),
    ).comments

    suspend fun dispatchTaskAgent(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        taskId: String,
        workspaceId: String,
        backend: String,
        model: String? = null,
        extraPrompt: String? = null,
        autoReviewGate: Boolean = true,
    ): TaskDispatchResponse = rpc.call(
        profile,
        "task.dispatch",
        buildJsonObject {
            put("task_id", taskId)
            put("workspace_id", workspaceId)
            put("backend", backend)
            if (!model.isNullOrBlank()) put("model", model.trim())
            if (!extraPrompt.isNullOrBlank()) put("extra_prompt", extraPrompt.trim())
            put("auto_review_gate", autoReviewGate)
        },
        TaskDispatchResponse.serializer(),
    )

    suspend fun createTaskReturningId(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        title: String,
        status: String = "todo",
        priority: String = "normal",
        projectId: String? = null,
        notes: String? = null,
    ): String? {
        val el = rpc.callRaw(
            profile,
            "task.create",
            buildJsonObject {
                put("title", title.trim())
                put("status", status)
                put("priority", priority)
                if (!projectId.isNullOrBlank()) put("project_id", projectId)
                if (!notes.isNullOrBlank()) put("notes", notes.trim())
            },
        )
        val obj = el as? JsonObject ?: return null
        val nested = obj["task"] as? JsonObject
        return nested?.get("task_id")?.jsonPrimitive?.contentOrNull?.ifBlank { null }
            ?: obj["task_id"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
    }

    suspend fun triggerPrFix(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        bindingId: String,
    ) {
        rpc.callRaw(
            profile,
            "pr.trigger_fix",
            buildJsonObject { put("binding_id", bindingId) },
        )
    }

    suspend fun loadApprovalHistory(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        limit: Int = 40,
        beforeCreatedAt: String? = null,
    ): ApprovalHistoryPageDto = rpc.call(
        profile,
        "audit.list",
        buildJsonObject {
            put("category", "approvals")
            put("limit", limit.coerceIn(1, 100))
            if (!beforeCreatedAt.isNullOrBlank()) put("before_created_at", beforeCreatedAt)
        },
        ApprovalHistoryPageDto.serializer(),
    )

    private val LOCAL_FMT = DateTimeFormatter.ofPattern("MM-dd HH:mm")

    fun formatLocalTimestamp(iso: String?): String {
        if (iso.isNullOrBlank()) return ""
        return runCatching {
            Instant.parse(iso.trim()).atZone(ZoneId.systemDefault()).format(LOCAL_FMT)
        }.getOrElse { iso.take(16).replace('T', ' ') }
    }

    fun formatAuditBadge(ev: ApprovalAuditEventDto): Pair<String, String> {
        val action = ev.action.lowercase()
        val outcome = ev.outcome.lowercase()
        val decision = ev.details["decision"]?.jsonPrimitive?.contentOrNull?.lowercase().orEmpty()
        return when {
            action == "im.callback.denied" || outcome == "denied" || decision == "deny" -> "已拒绝" to "denied"
            action == "im.callback.approved" || outcome == "approved" || decision == "allow" || (outcome == "approve" && decision != "deny") -> "已批准" to "ok"
            action == "im.callback.failed" || outcome == "error" || outcome == "failed" -> "执行失败" to "failed"
            action == "checkpoint.resume" || action == "workflow.resume" -> "检查点已恢复" to "accent"
            action == "checkpoint.cancel" -> "检查点已取消" to "warn"
            action == "checkpoint.park" -> "已挂起待复核" to "warn"
            action == "triage.promote" -> "分诊已转交" to "accent"
            action == "autopilot.release" -> "Autopilot 放行" to "ok"
            else -> "${ev.action} · ${ev.outcome}" to "muted"
        }
    }

    fun formatAuditSummary(ev: ApprovalAuditEventDto): String {
        val d = ev.details
        val raw = d["summary"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
            ?: d["command"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
            ?: d["tool_name"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
            ?: d["tool"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
            ?: d["title"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
            ?: d["reason"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
            ?: d["channel"]?.jsonPrimitive?.contentOrNull?.let { "渠道：$it" }
            ?: ev.resourceId?.takeIf { it.isNotBlank() }?.let { "对象：$it" }
            ?: ev.action
        return MobileWireOps.redactSecrets(raw, 220)
    }
}
