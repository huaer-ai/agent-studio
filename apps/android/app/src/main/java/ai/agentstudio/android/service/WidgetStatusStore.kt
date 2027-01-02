package ai.agentstudio.android.service

import ai.agentstudio.android.util.MobileWireOps
import android.content.Context

/**
 * Non-secret aggregate status snapshot persisted exclusively for the Android Home Screen Widget (I23).
 * Never stores console URLs, origins, bearer tokens, session cookies, or raw approval commands.
 */
data class WidgetStatusSnapshot(
    val consoleName: String = "",
    val sseState: String = "IDLE",
    val pendingApprovals: Int = 0,
    val activeRuns: Int = 0,
    val sleepingCheckpoints: Int = 0,
    val urgentTriage: Int = 0,
    val headline: String = "",
    val updatedAtMs: Long = 0L,
)

object WidgetStatusStore {
    private val storeLock = Any()
    private const val PREFS_NAME = "studio_widget_status_v1"
    private const val KEY_CONSOLE_NAME = "console_name"
    private const val KEY_SSE_STATE = "sse_state"
    private const val KEY_PENDING_APPROVALS = "pending_approvals"
    private const val KEY_ACTIVE_RUNS = "active_runs"
    private const val KEY_SLEEPING_CHECKPOINTS = "sleeping_checkpoints"
    private const val KEY_URGENT_TRIAGE = "urgent_triage"
    private const val KEY_HEADLINE = "headline"
    private const val KEY_UPDATED_AT = "updated_at_ms"

    private val URL_RE = Regex("(?i)\\b(?:https?|wss?|agentstudio|ssh)://\\S+")
    private val VALID_SSE_STATES = setOf("IDLE", "CONNECTING", "LIVE", "RECONNECTING", "UNAUTHORIZED")

    /**
     * Pure sanitizer guaranteeing zero URLs, tokens, private keys, or negative counters
     * ever enter Home Screen Widget storage or launcher RemoteViews (I23).
     */
    fun sanitizeWidgetSnapshot(raw: WidgetStatusSnapshot): WidgetStatusSnapshot {
        val safeName = stripUrlsAndSecrets(raw.consoleName, 32)
        val safeHeadline = stripUrlsAndSecrets(raw.headline, 80)
        val safeState = raw.sseState.trim().uppercase().takeIf { it in VALID_SSE_STATES } ?: "IDLE"
        return WidgetStatusSnapshot(
            consoleName = safeName,
            sseState = safeState,
            pendingApprovals = raw.pendingApprovals.coerceAtLeast(0),
            activeRuns = raw.activeRuns.coerceAtLeast(0),
            sleepingCheckpoints = raw.sleepingCheckpoints.coerceAtLeast(0),
            urgentTriage = raw.urgentTriage.coerceAtLeast(0),
            headline = safeHeadline,
            updatedAtMs = raw.updatedAtMs.coerceAtLeast(0L),
        )
    }

    private fun stripUrlsAndSecrets(input: String, maxChars: Int): String {
        val noUrls = URL_RE.replace(input, "[url]")
        return MobileWireOps.redactSecrets(noUrls, maxChars)
    }

    fun formatSseBadge(sseState: String): String = when (sseState.trim().uppercase()) {
        "LIVE" -> "在线"
        "CONNECTING" -> "连接中"
        "RECONNECTING" -> "重连中"
        "UNAUTHORIZED" -> "需重新配对"
        else -> "按需刷新"
    }

    fun formatRelativeTime(updatedAtMs: Long, nowMs: Long = System.currentTimeMillis()): String {
        if (updatedAtMs <= 0L) return "未同步"
        val deltaSec = ((nowMs - updatedAtMs) / 1000L).coerceAtLeast(0L)
        return when {
            deltaSec < 45 -> "刚刚"
            deltaSec < 3600 -> "${deltaSec / 60} 分钟前"
            deltaSec < 86400 -> "${deltaSec / 3600} 小时前"
            else -> "${deltaSec / 86400} 天前"
        }
    }

    fun load(context: Context): WidgetStatusSnapshot = synchronized(storeLock) {
        val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        sanitizeWidgetSnapshot(
            WidgetStatusSnapshot(
                consoleName = prefs.getString(KEY_CONSOLE_NAME, "").orEmpty(),
                sseState = prefs.getString(KEY_SSE_STATE, "IDLE").orEmpty(),
                pendingApprovals = prefs.getInt(KEY_PENDING_APPROVALS, 0),
                activeRuns = prefs.getInt(KEY_ACTIVE_RUNS, 0),
                sleepingCheckpoints = prefs.getInt(KEY_SLEEPING_CHECKPOINTS, 0),
                urgentTriage = prefs.getInt(KEY_URGENT_TRIAGE, 0),
                headline = prefs.getString(KEY_HEADLINE, "").orEmpty(),
                updatedAtMs = prefs.getLong(KEY_UPDATED_AT, 0L),
            ),
        )
    }

    fun save(context: Context, snapshot: WidgetStatusSnapshot) = synchronized(storeLock) {
        val safe = sanitizeWidgetSnapshot(snapshot)
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
            .putString(KEY_CONSOLE_NAME, safe.consoleName)
            .putString(KEY_SSE_STATE, safe.sseState)
            .putInt(KEY_PENDING_APPROVALS, safe.pendingApprovals)
            .putInt(KEY_ACTIVE_RUNS, safe.activeRuns)
            .putInt(KEY_SLEEPING_CHECKPOINTS, safe.sleepingCheckpoints)
            .putInt(KEY_URGENT_TRIAGE, safe.urgentTriage)
            .putString(KEY_HEADLINE, safe.headline)
            .putLong(KEY_UPDATED_AT, safe.updatedAtMs)
            .apply()
    }

    fun update(context: Context, transform: (WidgetStatusSnapshot) -> WidgetStatusSnapshot) = synchronized(storeLock) {
        val cur = load(context)
        save(context, transform(cur))
    }

    fun clear(context: Context) = synchronized(storeLock) {
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit().clear().apply()
    }
}
