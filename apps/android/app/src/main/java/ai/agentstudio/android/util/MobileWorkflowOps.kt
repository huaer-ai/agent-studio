package ai.agentstudio.android.util

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.data.StudioRpcException
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put
import java.util.UUID

@Serializable
data class PlaybookRoleDto(
    val backend: String = "",
    val model: String? = null,
    @SerialName("read_only") val readOnly: Boolean = false,
)

@Serializable
data class PlaybookParallelTaskDto(
    val id: String = "",
    val role: String = "",
)

@Serializable
data class PlaybookStageDto(
    val id: String = "",
    val name: String = "",
    val kind: String = "",
    val role: String? = null,
    @SerialName("on_failure") val onFailure: String? = null,
    @SerialName("max_retries") val maxRetries: Int = 0,
    @SerialName("timeout_sec") val timeoutSec: Int = 0,
    @SerialName("depends_on") val dependsOn: List<String> = emptyList(),
    val tasks: List<PlaybookParallelTaskDto> = emptyList(),
)

@Serializable
data class PlaybookConstraintsDto(
    @SerialName("max_budget_usd") val maxBudgetUsd: Double = 0.0,
    @SerialName("allowed_backends") val allowedBackends: List<String> = emptyList(),
    @SerialName("require_ro_verifier") val requireRoVerifier: Boolean = false,
    @SerialName("allow_auto_push") val allowAutoPush: Boolean = false,
)

@Serializable
data class PlaybookDto(
    @SerialName("playbook_id") val playbookId: String = "",
    val name: String = "",
    val description: String = "",
    val builtin: Boolean = false,
    val roles: Map<String, PlaybookRoleDto> = emptyMap(),
    val stages: List<PlaybookStageDto> = emptyList(),
    val constraints: PlaybookConstraintsDto = PlaybookConstraintsDto(),
)

@Serializable
data class PlaybookListResponse(
    val playbooks: List<PlaybookDto> = emptyList(),
)

@Serializable
data class WorkflowPolicyDto(
    @SerialName("effective_max_budget_usd") val effectiveMaxBudgetUsd: Double = 0.0,
    @SerialName("allowed_backends") val allowedBackends: List<String> = emptyList(),
    @SerialName("require_ro_verifier") val requireRoVerifier: Boolean = false,
    @SerialName("allow_auto_push") val allowAutoPush: Boolean = false,
)

@Serializable
data class WorkflowStageDto(
    @SerialName("stage_exec_id") val stageExecId: String = "",
    @SerialName("workflow_run_id") val workflowRunId: String = "",
    @SerialName("stage_id") val stageId: String = "",
    @SerialName("stage_index") val stageIndex: Int = 0,
    val kind: String = "",
    val status: String = "",
    val attempt: Int = 0,
    @SerialName("remote_run_id") val remoteRunId: String? = null,
    val tasks: JsonObject? = null,
    @SerialName("output_summary") val outputSummary: String = "",
    val verdict: String? = null,
    @SerialName("error_message") val errorMessage: String? = null,
    @SerialName("started_at") val startedAt: String? = null,
    @SerialName("finished_at") val finishedAt: String? = null,
)

@Serializable
data class WorkflowDetailDto(
    @SerialName("workflow_run_id") val workflowRunId: String = "",
    @SerialName("op_id") val opId: String = "",
    @SerialName("project_id") val projectId: String? = null,
    @SerialName("environment_id") val environmentId: String? = null,
    @SerialName("playbook_id") val playbookId: String = "",
    val goal: String = "",
    val status: String = "",
    @SerialName("current_stage_id") val currentStageId: String? = null,
    @SerialName("checkpoint_id") val checkpointId: String? = null,
    @SerialName("error_code") val errorCode: String? = null,
    @SerialName("error_message") val errorMessage: String? = null,
    val artifacts: JsonObject = JsonObject(emptyMap()),
    val policy: WorkflowPolicyDto = WorkflowPolicyDto(),
    val stages: List<WorkflowStageDto> = emptyList(),
    @SerialName("started_at") val startedAt: String? = null,
    @SerialName("finished_at") val finishedAt: String? = null,
    @SerialName("updated_at") val updatedAt: String? = null,
) {
    val spentUsd: Double
        get() = (artifacts["_spent_usd"] as? JsonPrimitive)?.doubleOrNull ?: 0.0

    val isActive: Boolean
        get() = status == "running" || status == "queued"

    val isSleepingHuman: Boolean
        get() = status == "sleeping_awaiting_human"

    val isTerminal: Boolean
        get() = status == "completed" || status == "failed" || status == "cancelled"

    val visibleArtifacts: List<Pair<String, String>>
        get() = artifacts.entries
            .filter { !it.key.startsWith("_") }
            .map { (k, v) -> k to MobileWireOps.redactMultilineSecrets(stringifyArtifactValue(v), 1200) }
}

@Serializable
data class WorkflowListDetailResponse(
    val workflows: List<WorkflowDetailDto> = emptyList(),
)

@Serializable
data class WorkflowStartResponse(
    val workflow: WorkflowDetailDto,
    @SerialName("idempotent_replay") val idempotentReplay: Boolean = false,
)

@Serializable
data class WorkflowSingleResponse(
    val workflow: WorkflowDetailDto,
)

private fun stringifyArtifactValue(el: JsonElement): String = when (el) {
    is JsonPrimitive -> el.contentOrNull ?: el.toString()
    else -> el.toString()
}

/**
 * Layer 2 declarative Playbook & detached Workflow Engine RPC helpers (Q15 / Q17 / I23 / I24).
 */
object MobileWorkflowOps {
    private val HEAD_DRIFT_CODES = setOf(
        "checkpoint-head-drift",
        "checkpoint-head-unverified",
        "checkpoint-branch-drift",
    )

    fun isHeadDriftError(code: String?): Boolean = code?.trim()?.lowercase() in HEAD_DRIFT_CODES

    fun isHeadDriftError(err: Throwable?): Boolean = isHeadDriftError((err as? StudioRpcException)?.code)

    fun formatStatusLabel(status: String): String = when (status) {
        "queued" -> "排队中"
        "running" -> "运行中"
        "sleeping_awaiting_human" -> "待人工确认"
        "completed" -> "已完成"
        "failed" -> "失败"
        "cancelled" -> "已取消"
        "pending" -> "等待中"
        "skipped" -> "已跳过"
        else -> status.ifBlank { "未知" }
    }

    fun formatStageKindLabel(kind: String): String = when (kind) {
        "agent" -> "Agent"
        "verify_ro" -> ":ro 校验"
        "human_gate" -> "人工门禁"
        "parallel" -> "并行分片"
        else -> kind.ifBlank { "阶段" }
    }

    suspend fun listPlaybooks(rpc: StudioRpcClient, profile: ConsoleProfile): List<PlaybookDto> =
        rpc.call(
            profile = profile,
            method = "playbook.list",
            payload = buildJsonObject {},
            deserializer = PlaybookListResponse.serializer(),
        ).playbooks

    suspend fun listWorkflows(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        status: String? = null,
        limit: Int = 40,
    ): List<WorkflowDetailDto> = rpc.call(
        profile = profile,
        method = "workflow.list",
        payload = buildJsonObject {
            if (!status.isNullOrBlank() && status != "all") put("status", status)
            put("limit", limit.coerceIn(1, 100))
        },
        deserializer = WorkflowListDetailResponse.serializer(),
    ).workflows

    suspend fun getWorkflow(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workflowRunId: String,
    ): WorkflowDetailDto = rpc.call(
        profile = profile,
        method = "workflow.get",
        payload = buildJsonObject { put("workflow_run_id", workflowRunId.trim()) },
        deserializer = WorkflowSingleResponse.serializer(),
    ).workflow

    suspend fun startWorkflow(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        playbookId: String,
        goal: String,
        environmentId: String? = null,
        projectId: String? = null,
        taskId: String? = null,
        opId: String? = null,
    ): WorkflowStartResponse {
        val cleanGoal = goal.trim()
        require(cleanGoal.isNotEmpty()) { "请输入编排目标描述" }
        val effectiveOpId = opId?.trim()?.takeIf { it.isNotEmpty() } ?: "android:wfr:${UUID.randomUUID()}"
        return rpc.call(
            profile = profile,
            method = "workflow.start",
            payload = buildJsonObject {
                put("op_id", effectiveOpId)
                put("playbook_id", playbookId.trim().ifBlank { "default-general" })
                put("goal", cleanGoal.take(4000))
                if (!environmentId.isNullOrBlank()) put("environment_id", environmentId.trim())
                if (!projectId.isNullOrBlank()) put("project_id", projectId.trim())
                if (!taskId.isNullOrBlank()) put("task_id", taskId.trim())
            },
            deserializer = WorkflowStartResponse.serializer(),
        )
    }

    suspend fun resumeWorkflow(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workflowRunId: String,
        allowHeadDrift: Boolean = false,
    ): WorkflowDetailDto = rpc.call(
        profile = profile,
        method = "workflow.resume",
        payload = buildJsonObject {
            put("workflow_run_id", workflowRunId.trim())
            if (allowHeadDrift) put("allow_head_drift", true)
        },
        deserializer = WorkflowSingleResponse.serializer(),
    ).workflow

    suspend fun cancelWorkflow(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workflowRunId: String,
    ): WorkflowDetailDto = rpc.call(
        profile = profile,
        method = "workflow.cancel",
        payload = buildJsonObject { put("workflow_run_id", workflowRunId.trim()) },
        deserializer = WorkflowSingleResponse.serializer(),
    ).workflow
}
