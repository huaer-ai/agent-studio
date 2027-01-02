package ai.agentstudio.android.util

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.SessionSearchResponse
import ai.agentstudio.android.data.SessionSummaryDto
import ai.agentstudio.android.data.StudioRpcClient
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

@Serializable
data class GitCommitSummaryDto(
    val hash: String = "",
    @SerialName("short_hash") val shortHash: String = "",
    val author: String = "",
    @SerialName("relative_time") val relativeTime: String = "",
    val subject: String = "",
    val refs: List<String> = emptyList(),
    @SerialName("files_changed") val filesChanged: Int = 0,
    val insertions: Int = 0,
    val deletions: Int = 0,
)

@Serializable
data class GitCommitsResponseDto(
    val commits: List<GitCommitSummaryDto> = emptyList(),
)

@Serializable
data class GitCommitFileDto(
    val path: String = "",
    val additions: Int = 0,
    val deletions: Int = 0,
    val binary: Boolean = false,
)

@Serializable
data class GitCommitDetailDto(
    val hash: String = "",
    @SerialName("short_hash") val shortHash: String = "",
    val author: String = "",
    val date: String = "",
    val subject: String = "",
    val body: String = "",
    val files: List<GitCommitFileDto> = emptyList(),
    val diff: String = "",
    val truncated: Boolean = false,
)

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
    val created: Boolean = true,
    val needsToken: Boolean = false,
    val compareUrl: String = "",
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
        val num = el["pr_number"]?.jsonPrimitive?.intOrNull ?: 0
        val needsToken = el["needs_token"]?.jsonPrimitive?.booleanOrNull ?: false
        val created = el["created"]?.jsonPrimitive?.booleanOrNull ?: (!needsToken && num > 0)
        return CreatedPrInfo(
            number = num,
            url = el["url"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            branch = el["branch"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            base = el["base"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            created = created,
            needsToken = needsToken,
            compareUrl = el["compare_url"]?.jsonPrimitive?.contentOrNull.orEmpty(),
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

    suspend fun applyHunk(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
        path: String,
        hunkIndex: Int,
        action: String,
        confirm: Boolean = false,
        expectedDiffHash: String? = null,
    ) {
        rpc.callRaw(
            profile,
            "git.hunk.apply",
            buildJsonObject {
                put("workspace_id", workspaceId)
                put("path", path)
                put("hunk_index", hunkIndex)
                put("action", action)
                if (confirm) put("confirm", true)
                if (!expectedDiffHash.isNullOrBlank()) put("expected_diff_hash", expectedDiffHash)
            },
        )
    }

    suspend fun listCommits(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
        limit: Int = 25,
    ): List<GitCommitSummaryDto> =
        rpc.call(
            profile,
            "git.commits",
            buildJsonObject {
                put("workspace_id", workspaceId)
                put("limit", limit)
            },
            GitCommitsResponseDto.serializer(),
        ).commits

    suspend fun showCommit(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
        hash: String,
        path: String = "",
    ): GitCommitDetailDto =
        rpc.call(
            profile,
            "git.commit.show",
            buildJsonObject {
                put("workspace_id", workspaceId)
                put("hash", hash)
                if (path.isNotBlank()) put("path", path)
            },
            GitCommitDetailDto.serializer(),
        )

    suspend fun listWorkspaceSessions(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
    ): List<SessionSummaryDto> =
        rpc.call(
            profile,
            "session.search",
            buildJsonObject {
                put("workspace_id", workspaceId)
                put("limit", 12)
            },
            SessionSearchResponse.serializer(),
        ).sessions
}
