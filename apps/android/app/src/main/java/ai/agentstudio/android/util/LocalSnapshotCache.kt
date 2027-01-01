package ai.agentstudio.android.util

import android.content.Context
import android.content.SharedPreferences
import ai.agentstudio.android.data.AgentRunDto
import ai.agentstudio.android.data.AssistantScheduleDto
import ai.agentstudio.android.data.AssistantSnapshot
import ai.agentstudio.android.data.CheckpointDto
import ai.agentstudio.android.data.HostDto
import ai.agentstudio.android.data.InboxSnapshot
import ai.agentstudio.android.data.MemoryItemDto
import ai.agentstudio.android.data.PatrolStatusDto
import ai.agentstudio.android.data.ProjectDto
import ai.agentstudio.android.data.SessionSummaryDto
import ai.agentstudio.android.data.TriageItemDto
import ai.agentstudio.android.data.WorkTaskDto
import ai.agentstudio.android.data.WorkflowRunDto
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.data.WorkspacesSnapshot
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

@Serializable
data class CachedInboxPayload(
    val pendingApprovalRuns: List<AgentRunDto> = emptyList(),
    val checkpoints: List<CheckpointDto> = emptyList(),
    val triageItems: List<TriageItemDto> = emptyList(),
    val savedAtMs: Long = 0L,
)

@Serializable
data class CachedTasksPayload(
    val tasks: List<WorkTaskDto> = emptyList(),
    val projects: List<ProjectDto> = emptyList(),
    val savedAtMs: Long = 0L,
)

@Serializable
data class CachedAssistantPayload(
    val homeSessionId: String? = null,
    val memories: List<MemoryItemDto> = emptyList(),
    val schedules: List<AssistantScheduleDto> = emptyList(),
    val patrol: PatrolStatusDto? = null,
    val recentSessions: List<SessionSummaryDto> = emptyList(),
    val savedAtMs: Long = 0L,
)

@Serializable
data class CachedWorkspacesPayload(
    val hosts: List<HostDto> = emptyList(),
    val workspaces: List<WorkspaceDto> = emptyList(),
    val runs: List<AgentRunDto> = emptyList(),
    val workflows: List<WorkflowRunDto> = emptyList(),
    val savedAtMs: Long = 0L,
)

/**
 * Lightweight non-secret UI snapshot cache keyed by consoleId.
 * Eliminates cold-start and tab-switch blank frames while live RPCs refresh in the background.
 * Stores zero tokens, cookies, or upstream credentials (preserves I22/I23).
 */
class LocalSnapshotCache(context: Context) {
    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        isLenient = true
    }

    fun loadInbox(consoleId: String): Pair<InboxSnapshot, Long>? {
        val raw = prefs.getString(key(consoleId, "inbox"), null) ?: return null
        val cached = runCatching { json.decodeFromString(CachedInboxPayload.serializer(), raw) }.getOrNull() ?: return null
        return InboxSnapshot(
            pendingApprovalRuns = cached.pendingApprovalRuns,
            checkpoints = cached.checkpoints,
            triageItems = cached.triageItems,
        ) to cached.savedAtMs
    }

    fun saveInbox(consoleId: String, snapshot: InboxSnapshot) {
        val payload = CachedInboxPayload(
            pendingApprovalRuns = snapshot.pendingApprovalRuns.take(40),
            checkpoints = snapshot.checkpoints.take(30),
            triageItems = snapshot.triageItems.take(40),
            savedAtMs = System.currentTimeMillis(),
        )
        writeQuietly(key(consoleId, "inbox")) { json.encodeToString(CachedInboxPayload.serializer(), payload) }
    }

    fun loadTasks(consoleId: String): CachedTasksPayload? {
        val raw = prefs.getString(key(consoleId, "tasks"), null) ?: return null
        return runCatching { json.decodeFromString(CachedTasksPayload.serializer(), raw) }.getOrNull()
    }

    fun saveTasks(consoleId: String, tasks: List<WorkTaskDto>, projects: List<ProjectDto>) {
        val payload = CachedTasksPayload(
            tasks = tasks.take(120),
            projects = projects.take(60),
            savedAtMs = System.currentTimeMillis(),
        )
        writeQuietly(key(consoleId, "tasks")) { json.encodeToString(CachedTasksPayload.serializer(), payload) }
    }

    fun loadAssistant(consoleId: String): Pair<AssistantSnapshot, Long>? {
        val raw = prefs.getString(key(consoleId, "assistant"), null) ?: return null
        val cached = runCatching { json.decodeFromString(CachedAssistantPayload.serializer(), raw) }.getOrNull() ?: return null
        return AssistantSnapshot(
            homeSessionId = cached.homeSessionId,
            memories = cached.memories,
            schedules = cached.schedules,
            patrol = cached.patrol,
            recentSessions = cached.recentSessions,
        ) to cached.savedAtMs
    }

    fun saveAssistant(consoleId: String, snapshot: AssistantSnapshot) {
        val payload = CachedAssistantPayload(
            homeSessionId = snapshot.homeSessionId,
            memories = snapshot.memories.take(60),
            schedules = snapshot.schedules.take(40),
            patrol = snapshot.patrol,
            recentSessions = snapshot.recentSessions.take(40),
            savedAtMs = System.currentTimeMillis(),
        )
        writeQuietly(key(consoleId, "assistant")) { json.encodeToString(CachedAssistantPayload.serializer(), payload) }
    }

    fun loadWorkspaces(consoleId: String): Pair<WorkspacesSnapshot, Long>? {
        val raw = prefs.getString(key(consoleId, "workspaces"), null) ?: return null
        val cached = runCatching { json.decodeFromString(CachedWorkspacesPayload.serializer(), raw) }.getOrNull() ?: return null
        return WorkspacesSnapshot(
            hosts = cached.hosts,
            workspaces = cached.workspaces,
            runs = cached.runs,
            workflows = cached.workflows,
        ) to cached.savedAtMs
    }

    fun saveWorkspaces(consoleId: String, snapshot: WorkspacesSnapshot) {
        val payload = CachedWorkspacesPayload(
            hosts = snapshot.hosts.take(40),
            workspaces = snapshot.workspaces.take(60),
            runs = snapshot.runs.take(30),
            workflows = snapshot.workflows.take(20),
            savedAtMs = System.currentTimeMillis(),
        )
        writeQuietly(key(consoleId, "workspaces")) { json.encodeToString(CachedWorkspacesPayload.serializer(), payload) }
    }

    fun clearConsole(consoleId: String) {
        prefs.edit()
            .remove(key(consoleId, "inbox"))
            .remove(key(consoleId, "tasks"))
            .remove(key(consoleId, "assistant"))
            .remove(key(consoleId, "workspaces"))
            .apply()
    }

    private fun key(consoleId: String, kind: String): String = "snap_${consoleId}_$kind"

    private fun writeQuietly(prefKey: String, encode: () -> String) {
        val text = runCatching(encode).getOrNull() ?: return
        if (text.length <= MAX_ENTRY_CHARS) {
            prefs.edit().putString(prefKey, text).apply()
        }
    }

    companion object {
        private const val PREFS_NAME = "agent_studio_ui_cache_v1"
        private const val MAX_ENTRY_CHARS = 256_000

        fun formatFreshness(savedAtMs: Long, nowMs: Long = System.currentTimeMillis()): String {
            if (savedAtMs <= 0L) return ""
            val diffSec = ((nowMs - savedAtMs).coerceAtLeast(0L)) / 1000L
            return when {
                diffSec < 30L -> "刚刚同步"
                diffSec < 3600L -> "${diffSec / 60L} 分钟前同步"
                diffSec < 86400L -> "${diffSec / 3600L} 小时前同步"
                else -> "${diffSec / 86400L} 天前缓存"
            }
        }
    }
}
