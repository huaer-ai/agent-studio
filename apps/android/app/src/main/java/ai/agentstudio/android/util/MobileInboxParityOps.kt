package ai.agentstudio.android.util

import android.content.Context
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

@Serializable
data class InboxPrAttentionDto(
    @SerialName("binding_id") val bindingId: String = "",
    @SerialName("workspace_id") val workspaceId: String? = null,
    @SerialName("workspace_name") val workspaceName: String = "",
    @SerialName("pr_number") val prNumber: Int = 0,
    val repo: String = "",
    val branch: String = "",
    val url: String = "",
    val state: String = "open",
    @SerialName("ci_state") val ciState: String = "unknown",
)

@Serializable
data class InboxWaitingTaskDto(
    @SerialName("task_id") val taskId: String = "",
    @SerialName("workspace_id") val workspaceId: String? = null,
    @SerialName("workspace_name") val workspaceName: String = "",
    @SerialName("session_id") val sessionId: String? = null,
    val status: String = "waiting_human",
    val priority: String = "normal",
    val title: String = "",
    @SerialName("next_step") val nextStep: String = "",
)

@Serializable
data class InboxUnreadRunDto(
    @SerialName("run_id") val runId: String = "",
    @SerialName("session_id") val sessionId: String? = null,
    @SerialName("workspace_id") val workspaceId: String? = null,
    @SerialName("workspace_name") val workspaceName: String = "",
    val backend: String = "",
    val state: String = "",
    val label: String = "",
    val reason: String = "",
    val error: String? = null,
)

@Serializable
data class InboxAutopilotDto(
    @SerialName("ap_run_id") val apRunId: String = "",
    @SerialName("workspace_id") val workspaceId: String? = null,
    @SerialName("workspace_name") val workspaceName: String = "",
    val state: String = "awaiting_human",
    val verdict: String? = null,
    val summary: String = "",
)

@Serializable
data class InboxParitySummaryDto(
    val prs: List<InboxPrAttentionDto> = emptyList(),
    val tasks: List<InboxWaitingTaskDto> = emptyList(),
    val unread: List<InboxUnreadRunDto> = emptyList(),
    val autopilot: List<InboxAutopilotDto> = emptyList(),
    @SerialName("unread_total") val unreadTotal: Int = 0,
) {
    val extraCount: Int get() = prs.size + tasks.size + unread.size + autopilot.size
}

@Serializable
data class GitBranchItemDto(
    val name: String = "",
    val ref: String = "",
    val remote: Boolean = false,
    val current: Boolean = false,
    val upstream: String? = null,
    val commit: String = "",
    val subject: String = "",
)

@Serializable
data class GitBranchesResponseDto(
    val branches: List<GitBranchItemDto> = emptyList(),
)

data class QuietHoursConfig(
    val enabled: Boolean = false,
    val startHour: Int = 23,
    val endHour: Int = 7,
    val notifyRunComplete: Boolean = true,
    val notifyUrgentTriage: Boolean = true,
) {
    /** True when the given 0..23 hour falls inside configured quiet hours (supports midnight wrap). */
    fun isQuietAtHour(hourOfDay: Int): Boolean {
        if (!enabled) return false
        val h = hourOfDay.coerceIn(0, 23)
        val start = startHour.coerceIn(0, 23)
        val end = endHour.coerceIn(0, 23)
        return when {
            start == end -> true
            start < end -> h in start until end
            else -> h >= start || h < end
        }
    }
}

/**
 * Non-secret notification preferences (quiet hours + non-approval alert channels).
 * High-priority approvals are NEVER silenced by quiet hours unless user explicitly disables monitor.
 */
object NotificationPrefsStore {
    private const val PREFS = "studio_notif_prefs_v1"
    private const val KEY_QUIET_ENABLED = "quiet_enabled"
    private const val KEY_QUIET_START = "quiet_start_hour"
    private const val KEY_QUIET_END = "quiet_end_hour"
    private const val KEY_NOTIFY_RUN = "notify_run_complete"
    private const val KEY_NOTIFY_TRIAGE = "notify_urgent_triage"

    fun load(context: Context): QuietHoursConfig {
        val p = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        return QuietHoursConfig(
            enabled = p.getBoolean(KEY_QUIET_ENABLED, false),
            startHour = p.getInt(KEY_QUIET_START, 23).coerceIn(0, 23),
            endHour = p.getInt(KEY_QUIET_END, 7).coerceIn(0, 23),
            notifyRunComplete = p.getBoolean(KEY_NOTIFY_RUN, true),
            notifyUrgentTriage = p.getBoolean(KEY_NOTIFY_TRIAGE, true),
        )
    }

    fun save(context: Context, cfg: QuietHoursConfig) {
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putBoolean(KEY_QUIET_ENABLED, cfg.enabled)
            .putInt(KEY_QUIET_START, cfg.startHour.coerceIn(0, 23))
            .putInt(KEY_QUIET_END, cfg.endHour.coerceIn(0, 23))
            .putBoolean(KEY_NOTIFY_RUN, cfg.notifyRunComplete)
            .putBoolean(KEY_NOTIFY_TRIAGE, cfg.notifyUrgentTriage)
            .apply()
    }

    fun isQuietNow(context: Context): Boolean {
        val cfg = load(context)
        val hour = java.util.Calendar.getInstance().get(java.util.Calendar.HOUR_OF_DAY)
        return cfg.isQuietAtHour(hour)
    }
}

/**
 * Wave AA2-C RPC helpers for 7-bucket mobile inbox parity (`inbox.summary`, `agent.mark_read`)
 * and mobile Git branch switcher (`git.branches`, `git.switch`).
 */
object MobileInboxParityOps {
    suspend fun loadParitySummary(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
    ): InboxParitySummaryDto = runCatching {
        rpc.call(
            profile = profile,
            method = "inbox.summary",
            payload = buildJsonObject {},
            deserializer = InboxParitySummaryDto.serializer(),
        )
    }.onFailure { err ->
        if (err is kotlinx.coroutines.CancellationException) throw err
    }.getOrDefault(InboxParitySummaryDto())

    suspend fun markRunRead(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        runId: String,
    ) {
        rpc.callRaw(
            profile = profile,
            method = "agent.mark_read",
            payload = buildJsonObject {
                put("run_id", runId.trim())
                put("read", true)
            },
        )
    }

    suspend fun listBranches(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
    ): List<GitBranchItemDto> = rpc.call(
        profile = profile,
        method = "git.branches",
        payload = buildJsonObject { put("workspace_id", workspaceId) },
        deserializer = GitBranchesResponseDto.serializer(),
    ).branches

    suspend fun switchBranch(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
        branch: String,
        create: Boolean = false,
        track: Boolean = false,
    ) {
        val clean = branch.trim()
        require(clean.isNotEmpty()) { "请输入有效的分支名" }
        rpc.callRaw(
            profile = profile,
            method = "git.switch",
            payload = buildJsonObject {
                put("workspace_id", workspaceId)
                put("branch", clean)
                if (create) put("create", true)
                if (track) put("track", true)
            },
        )
    }
}
