package ai.agentstudio.android.util

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

@Serializable
data class BackendModelsDto(
    val id: String = "",
    val label: String = "",
    @SerialName("default_model") val defaultModel: String = "",
    val models: List<String> = emptyList(),
)

@Serializable
data class CurrentModelDto(
    val backend: String = "",
    val model: String = "",
    @SerialName("reasoning_effort") val reasoningEffort: String = "",
)

@Serializable
data class AvailableModelsDto(
    @SerialName("session_id") val sessionId: String = "",
    val current: CurrentModelDto = CurrentModelDto(),
    @SerialName("reasoning_efforts") val reasoningEfforts: List<String> = listOf("low", "medium", "high"),
    val backends: List<BackendModelsDto> = emptyList(),
)

@Serializable
data class QueuedPromptDto(
    val id: String = "",
    val text: String = "",
    val mode: String = "queue",
    @SerialName("created_at") val createdAt: String? = null,
)

@Serializable
data class PromptQueueListDto(
    val items: List<QueuedPromptDto> = emptyList(),
)

@Serializable
data class ReviewGuideFileDto(
    val path: String = "",
    val insertions: Int = 0,
    val deletions: Int = 0,
    val status: String = "M",
    val hint: String = "",
)

@Serializable
data class ReviewGuideChapterDto(
    val id: String = "",
    val order: Int = 0,
    val title: String = "",
    val risk: String = "low",
    val summary: String = "",
    val insertions: Int = 0,
    val deletions: Int = 0,
    @SerialName("file_count") val fileCount: Int = 0,
    val files: List<ReviewGuideFileDto> = emptyList(),
)

@Serializable
data class ReviewGuideDto(
    val branch: String = "",
    val base: String = "",
    @SerialName("risk_level") val riskLevel: String = "low",
    @SerialName("estimated_minutes") val estimatedMinutes: Int = 1,
    @SerialName("total_files") val totalFiles: Int = 0,
    @SerialName("total_insertions") val totalInsertions: Int = 0,
    @SerialName("total_deletions") val totalDeletions: Int = 0,
    val checklist: List<String> = emptyList(),
    val chapters: List<ReviewGuideChapterDto> = emptyList(),
)

data class ForkedSessionResult(
    val sessionId: String,
    val title: String,
    val carriedMessages: Int,
)

data class ModelSwitchResult(
    val mode: String,
    val reason: String = "",
    val backend: String = "",
    val model: String = "",
    val previousBackend: String = "",
)

/**
 * Branch-layer mobile RPC helpers for Wave M:
 * mid-session model switching, session forking, live prompt queue management, and guided PR review tours.
 */
object MobileSessionOps {
    suspend fun loadAvailableModels(rpc: StudioRpcClient, profile: ConsoleProfile, sessionId: String): AvailableModelsDto =
        rpc.call(
            profile,
            "session.models.available",
            buildJsonObject { put("session_id", sessionId) },
            AvailableModelsDto.serializer(),
        )

    suspend fun switchModel(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        sessionId: String,
        backend: String,
        model: String,
        reasoningEffort: String? = null,
    ): ModelSwitchResult {
        val el = rpc.callRaw(
            profile,
            "session.switch_model",
            buildJsonObject {
                put("session_id", sessionId)
                put("backend", backend)
                put("model", model)
                if (!reasoningEffort.isNullOrBlank()) put("reasoning_effort", reasoningEffort)
            },
        ).jsonObject
        return ModelSwitchResult(
            mode = el["mode"]?.jsonPrimitive?.contentOrNull ?: "configured",
            reason = el["reason"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            backend = el["backend"]?.jsonPrimitive?.contentOrNull ?: backend,
            model = el["model"]?.jsonPrimitive?.contentOrNull ?: model,
            previousBackend = el["previous_backend"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        )
    }

    suspend fun forkSession(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        sessionId: String,
        title: String = "",
        note: String = "",
        backend: String? = null,
        model: String? = null,
        reasoningEffort: String? = null,
    ): ForkedSessionResult {
        val el = rpc.callRaw(
            profile,
            "session.fork",
            buildJsonObject {
                put("session_id", sessionId)
                if (title.isNotBlank()) put("title", title.trim())
                if (note.isNotBlank()) put("note", note.trim())
                if (!backend.isNullOrBlank()) put("backend", backend)
                if (!model.isNullOrBlank()) put("model", model)
                if (!reasoningEffort.isNullOrBlank()) put("reasoning_effort", reasoningEffort)
            },
        ).jsonObject
        return ForkedSessionResult(
            sessionId = el["session_id"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            title = el["title"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            carriedMessages = el["carried_messages"]?.jsonPrimitive?.intOrNull ?: 0,
        )
    }

    suspend fun loadPromptQueue(rpc: StudioRpcClient, profile: ConsoleProfile, sessionId: String): List<QueuedPromptDto> =
        rpc.call(
            profile,
            "queue.list",
            buildJsonObject { put("session_id", sessionId) },
            PromptQueueListDto.serializer(),
        ).items

    suspend fun mutatePromptQueue(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        sessionId: String,
        action: String,
        itemId: String? = null,
        text: String? = null,
        mode: String? = null,
        direction: String? = null,
    ): List<QueuedPromptDto> =
        rpc.call(
            profile,
            "queue.mutate",
            buildJsonObject {
                put("session_id", sessionId)
                put("action", action)
                if (!itemId.isNullOrBlank()) put("item_id", itemId)
                if (text != null) put("text", text)
                if (!mode.isNullOrBlank()) put("mode", mode)
                if (!direction.isNullOrBlank()) put("direction", direction)
            },
            PromptQueueListDto.serializer(),
        ).items

    suspend fun loadReviewGuide(rpc: StudioRpcClient, profile: ConsoleProfile, workspaceId: String): ReviewGuideDto =
        rpc.call(
            profile,
            "pr.review_guide",
            buildJsonObject { put("workspace_id", workspaceId) },
            ReviewGuideDto.serializer(),
        )
}
