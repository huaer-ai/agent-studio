package ai.agentstudio.android.util

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

@Serializable
data class PrAutoPolicyDto(
    @SerialName("max_auto_rounds") val maxAutoRounds: Int = 3,
)

@Serializable
data class PrBindingDto(
    @SerialName("binding_id") val bindingId: String = "",
    @SerialName("environment_id") val environmentId: String = "",
    val provider: String = "github",
    val host: String = "github.com",
    val repo: String = "",
    @SerialName("pr_number") val prNumber: Int = 0,
    val branch: String = "",
    val state: String = "watching",
    @SerialName("ci_state") val ciState: String = "unknown",
    @SerialName("review_state") val reviewState: String = "none",
    @SerialName("mergeable_state") val mergeableState: String = "unknown",
    @SerialName("last_head_sha") val lastHeadSha: String? = null,
    @SerialName("auto_rounds_used") val autoRoundsUsed: Int = 0,
    @SerialName("max_auto_rounds") val maxAutoRounds: Int? = null,
    @SerialName("auto_policy") val autoPolicy: PrAutoPolicyDto? = null,
) {
    val effectiveMaxRounds: Int
        get() = autoPolicy?.maxAutoRounds ?: maxAutoRounds ?: 3

    val webUrl: String
        get() = when {
            host.isBlank() || repo.isBlank() || prNumber <= 0 -> ""
            provider == "gitlab" -> "https://$host/$repo/-/merge_requests/$prNumber"
            else -> "https://$host/$repo/pull/$prNumber"
        }
}

@Serializable
data class PrFailedCheckDto(
    @SerialName("source_id") val sourceId: String = "",
    val name: String = "",
    val conclusion: String = "",
    val summary: String = "",
    @SerialName("log_tail") val logTail: String = "",
)

@Serializable
data class PrCiLogsDto(
    @SerialName("binding_id") val bindingId: String = "",
    @SerialName("pr_number") val prNumber: Int = 0,
    @SerialName("head_sha") val headSha: String? = null,
    @SerialName("ci_state") val ciState: String = "unknown",
    @SerialName("review_state") val reviewState: String = "none",
    @SerialName("mergeable_state") val mergeableState: String = "unknown",
    @SerialName("checks_in_progress") val checksInProgress: Boolean = false,
    @SerialName("failed_checks") val failedChecks: List<PrFailedCheckDto> = emptyList(),
)

@Serializable
data class PrThreadCommentDto(
    val id: String = "",
    val author: String = "reviewer",
    val body: String = "",
    @SerialName("created_at") val createdAt: String = "",
    val url: String = "",
)

@Serializable
data class PrReviewThreadDto(
    val id: String = "",
    @SerialName("is_resolved") val isResolved: Boolean = false,
    @SerialName("is_outdated") val isOutdated: Boolean = false,
    val path: String = "",
    val line: Int? = null,
    @SerialName("diff_hunk") val diffHunk: String? = null,
    val comments: List<PrThreadCommentDto> = emptyList(),
)

@Serializable
data class PrThreadsResultDto(
    @SerialName("binding_id") val bindingId: String = "",
    @SerialName("needs_token") val needsToken: Boolean = false,
    val threads: List<PrReviewThreadDto> = emptyList(),
    @SerialName("unresolved_count") val unresolvedCount: Int = 0,
    @SerialName("total_count") val totalCount: Int = 0,
)

@Serializable
data class PrMergeResultDto(
    val merged: Boolean = false,
    @SerialName("rebase_in_progress") val rebaseInProgress: Boolean = false,
    @SerialName("pr_number") val prNumber: Int = 0,
    val method: String = "squash",
    val sha: String = "",
    val message: String = "",
)

@Serializable
data class UsageSummaryDto(
    @SerialName("total_runs") val totalRuns: Int = 0,
    @SerialName("completed_runs") val completedRuns: Int = 0,
    @SerialName("failed_runs") val failedRuns: Int = 0,
    @SerialName("success_rate_pct") val successRatePct: Int = 100,
    @SerialName("total_tokens") val totalTokens: Long = 0L,
    @SerialName("total_cost_usd") val totalCostUsd: Double = 0.0,
    @SerialName("today_cost_usd") val todayCostUsd: Double = 0.0,
    @SerialName("month_cost_usd") val monthCostUsd: Double = 0.0,
    @SerialName("central_and_verifier_month_usd") val centralAndVerifierMonthUsd: Double = 0.0,
)

@Serializable
data class UsageBudgetDto(
    @SerialName("daily_usd") val dailyUsd: Double = 0.0,
    @SerialName("monthly_usd") val monthlyUsd: Double = 0.0,
    @SerialName("hard_daily_usd") val hardDailyUsd: Double = 0.0,
    @SerialName("hard_monthly_usd") val hardMonthlyUsd: Double = 0.0,
    @SerialName("enforce_hard_limit") val enforceHardLimit: Boolean = false,
    @SerialName("daily_pct") val dailyPct: Int = 0,
    @SerialName("monthly_pct") val monthlyPct: Int = 0,
    val status: String = "unset",
    @SerialName("circuit_tripped") val circuitTripped: Boolean = false,
    @SerialName("circuit_period") val circuitPeriod: String? = null,
)

@Serializable
data class UsageDailyPointDto(
    val date: String = "",
    val runs: Int = 0,
    val completed: Int = 0,
    val failed: Int = 0,
    val tokens: Long = 0L,
    @SerialName("cost_usd") val costUsd: Double = 0.0,
)

@Serializable
data class UsageWorkspaceRowDto(
    @SerialName("workspace_id") val workspaceId: String = "",
    val name: String = "",
    val runs: Int = 0,
    val failed: Int = 0,
    val tokens: Long = 0L,
    @SerialName("cost_usd") val costUsd: Double = 0.0,
)

@Serializable
data class UsageModelRowDto(
    val backend: String = "",
    val model: String = "",
    val runs: Int = 0,
    val failed: Int = 0,
    val tokens: Long = 0L,
    @SerialName("cost_usd") val costUsd: Double = 0.0,
    @SerialName("avg_duration_ms") val avgDurationMs: Long = 0L,
)

@Serializable
data class UsageAnalyticsDto(
    val days: Int = 14,
    @SerialName("generated_at") val generatedAt: String = "",
    val summary: UsageSummaryDto = UsageSummaryDto(),
    val budget: UsageBudgetDto = UsageBudgetDto(),
    val daily: List<UsageDailyPointDto> = emptyList(),
    @SerialName("by_workspace") val byWorkspace: List<UsageWorkspaceRowDto> = emptyList(),
    @SerialName("by_model") val byModel: List<UsageModelRowDto> = emptyList(),
)

/**
 * Branch-layer mobile RPC helpers for Wave N:
 * PR/CI command center (pr.list, pr.bind, pr.ci_logs, pr.threads, pr.thread.reply/resolve, pr.merge)
 * and full-stack cost & budget circuit-breaker analytics (usage.analytics, usage.budget.set).
 */
object MobilePrOps {
    suspend fun listPrBindings(rpc: StudioRpcClient, profile: ConsoleProfile, workspaceId: String): List<PrBindingDto> =
        rpc.call(
            profile,
            "pr.list",
            buildJsonObject { put("workspace_id", workspaceId) },
            ListSerializer(PrBindingDto.serializer()),
        )

    suspend fun bindPr(rpc: StudioRpcClient, profile: ConsoleProfile, workspaceId: String, rawInput: String): PrBindingDto {
        val trimmed = rawInput.trim()
        val payload = buildJsonObject {
            put("workspace_id", workspaceId)
            when {
                trimmed.startsWith("http://", ignoreCase = true) || trimmed.startsWith("https://", ignoreCase = true) ->
                    put("pr_url", trimmed)
                trimmed.removePrefix("#").toIntOrNull() != null ->
                    put("pr_number", trimmed.removePrefix("#").toInt())
                trimmed.isNotBlank() ->
                    put("branch", trimmed)
            }
        }
        return rpc.call(profile, "pr.bind", payload, PrBindingDto.serializer())
    }

    suspend fun controlPr(rpc: StudioRpcClient, profile: ConsoleProfile, bindingId: String, method: String) {
        rpc.callRaw(profile, method, buildJsonObject { put("binding_id", bindingId) })
    }

    suspend fun loadCiLogs(rpc: StudioRpcClient, profile: ConsoleProfile, bindingId: String): PrCiLogsDto =
        rpc.call(
            profile,
            "pr.ci_logs",
            buildJsonObject { put("binding_id", bindingId) },
            PrCiLogsDto.serializer(),
        )

    suspend fun loadReviewThreads(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        bindingId: String,
        includeResolved: Boolean = false,
    ): PrThreadsResultDto =
        rpc.call(
            profile,
            "pr.threads",
            buildJsonObject {
                put("binding_id", bindingId)
                put("include_resolved", includeResolved)
            },
            PrThreadsResultDto.serializer(),
        )

    suspend fun replyReviewThread(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        bindingId: String,
        threadId: String,
        body: String,
    ) {
        rpc.callRaw(
            profile,
            "pr.thread.reply",
            buildJsonObject {
                put("binding_id", bindingId)
                put("thread_id", threadId)
                put("body", body.trim())
            },
        )
    }

    suspend fun resolveReviewThread(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        bindingId: String,
        threadId: String,
        resolved: Boolean,
    ) {
        rpc.callRaw(
            profile,
            "pr.thread.resolve",
            buildJsonObject {
                put("binding_id", bindingId)
                put("thread_id", threadId)
                put("resolved", resolved)
            },
        )
    }

    suspend fun mergePr(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        bindingId: String,
        expectedHeadSha: String,
        method: String = "squash",
    ): PrMergeResultDto =
        rpc.call(
            profile,
            "pr.merge",
            buildJsonObject {
                put("binding_id", bindingId)
                put("expected_head_sha", expectedHeadSha)
                put("method", method)
                put("confirm", true)
            },
            PrMergeResultDto.serializer(),
        )

    suspend fun loadUsageAnalytics(rpc: StudioRpcClient, profile: ConsoleProfile, days: Int = 14): UsageAnalyticsDto =
        rpc.call(
            profile,
            "usage.analytics",
            buildJsonObject { put("days", days) },
            UsageAnalyticsDto.serializer(),
        )

    suspend fun saveUsageBudget(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        dailyUsd: Double,
        monthlyUsd: Double,
        hardDailyUsd: Double,
        hardMonthlyUsd: Double,
        enforceHardLimit: Boolean,
    ) {
        rpc.callRaw(
            profile,
            "usage.budget.set",
            buildJsonObject {
                put("daily_usd", dailyUsd)
                put("monthly_usd", monthlyUsd)
                put("hard_daily_usd", hardDailyUsd)
                put("hard_monthly_usd", hardMonthlyUsd)
                put("enforce_hard_limit", enforceHardLimit)
            },
        )
    }
}
