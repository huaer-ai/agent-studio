package ai.agentstudio.android.util

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

data class SuggestedCommit(
    val message: String,
    val summary: String = "",
)

data class PrDraftInfo(
    val title: String,
    val body: String,
    val branch: String,
    val base: String,
    val repo: String = "",
)

data class CreatedPrInfo(
    val number: Int,
    val url: String,
    val branch: String,
    val base: String,
)

data class CreatedSessionInfo(
    val sessionId: String,
    val title: String,
)

/**
 * Branch-layer mobile RPC helpers for full Git Commit/Push/PR delivery and quick managed session creation.
 */
object MobileGitOps {
    suspend fun stagePaths(rpc: StudioRpcClient, profile: ConsoleProfile, workspaceId: String, paths: List<String>) {
        rpc.callRaw(
            profile,
            "git.stage",
            buildJsonObject {
                put("workspace_id", workspaceId)
                put("paths", JsonArray(paths.map { JsonPrimitive(it) }))
            },
        )
    }

    suspend fun unstagePaths(rpc: StudioRpcClient, profile: ConsoleProfile, workspaceId: String, paths: List<String>) {
        rpc.callRaw(
            profile,
            "git.unstage",
            buildJsonObject {
                put("workspace_id", workspaceId)
                put("paths", JsonArray(paths.map { JsonPrimitive(it) }))
            },
        )
    }

    suspend fun discardPaths(rpc: StudioRpcClient, profile: ConsoleProfile, workspaceId: String, paths: List<String>) {
        rpc.callRaw(
            profile,
            "git.discard",
            buildJsonObject {
                put("workspace_id", workspaceId)
                put("paths", JsonArray(paths.map { JsonPrimitive(it) }))
                put("confirm", true)
            },
        )
    }

    suspend fun suggestCommit(rpc: StudioRpcClient, profile: ConsoleProfile, workspaceId: String): SuggestedCommit {
        val el = rpc.callRaw(profile, "git.suggest_commit", buildJsonObject { put("workspace_id", workspaceId) }).jsonObject
        val msg = el["message"]?.jsonPrimitive?.contentOrNull
            ?: el["subject"]?.jsonPrimitive?.contentOrNull
            ?: ""
        val summary = el["summary"]?.jsonPrimitive?.contentOrNull.orEmpty()
        return SuggestedCommit(message = msg, summary = summary)
    }

    suspend fun commit(rpc: StudioRpcClient, profile: ConsoleProfile, workspaceId: String, message: String) {
        rpc.callRaw(
            profile,
            "git.commit",
            buildJsonObject {
                put("workspace_id", workspaceId)
                put("message", message)
            },
        )
    }

    suspend fun push(rpc: StudioRpcClient, profile: ConsoleProfile, workspaceId: String, setUpstream: Boolean = true) {
        rpc.callRaw(
            profile,
            "git.push",
            buildJsonObject {
                put("workspace_id", workspaceId)
                put("set_upstream", setUpstream)
            },
        )
    }

    suspend fun pull(rpc: StudioRpcClient, profile: ConsoleProfile, workspaceId: String) {
        rpc.callRaw(profile, "git.pull", buildJsonObject { put("workspace_id", workspaceId) })
    }

    suspend fun draftPr(rpc: StudioRpcClient, profile: ConsoleProfile, workspaceId: String): PrDraftInfo {
        val el = rpc.callRaw(profile, "pr.draft", buildJsonObject { put("workspace_id", workspaceId) }).jsonObject
        return PrDraftInfo(
            title = el["title"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            body = el["body"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            branch = el["branch"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            base = el["base"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            repo = el["repo"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        )
    }

    suspend fun createPr(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
        title: String,
        body: String,
        draft: Boolean = false,
    ): CreatedPrInfo {
        val el = rpc.callRaw(
            profile,
            "pr.create",
            buildJsonObject {
                put("workspace_id", workspaceId)
                put("title", title)
                put("body", body)
                put("draft", draft)
                put("push", true)
            },
        ).jsonObject
        return CreatedPrInfo(
            number = el["pr_number"]?.jsonPrimitive?.intOrNull ?: 0,
            url = el["url"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            branch = el["branch"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            base = el["base"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        )
    }

    suspend fun createManagedSession(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
        title: String = "",
    ): CreatedSessionInfo {
        val el = rpc.callRaw(
            profile,
            "session.create_managed",
            buildJsonObject {
                put("environment_id", workspaceId)
                if (title.isNotBlank()) put("title", title.trim())
            },
        ).jsonObject
        val sid = el["session_id"]?.jsonPrimitive?.contentOrNull.orEmpty()
        val resolvedTitle = el["title"]?.jsonPrimitive?.contentOrNull?.ifBlank { title } ?: title
        return CreatedSessionInfo(sessionId = sid, title = resolvedTitle)
    }
}
