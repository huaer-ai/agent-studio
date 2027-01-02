package ai.agentstudio.android.util

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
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
import java.util.concurrent.ConcurrentHashMap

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
 * Hardware-Keystore-encrypted UI snapshot & chat draft cache keyed by consoleId (I22/I23).
 * Scrubs sensitive tokens/commands before persisting AND fails closed to in-memory-only if Keystore is unavailable.
 */
class LocalSnapshotCache(context: Context) {
    private val appContext = context.applicationContext
    private val memoryFallback = ConcurrentHashMap<String, String>()
    private val encryptedPrefs: SharedPreferences? = createEncryptedPrefs(appContext)
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        isLenient = true
    }

    init {
        // Purge any legacy plaintext cache file left by earlier versions (I23 hygiene).
        runCatching {
            appContext.getSharedPreferences(LEGACY_PLAIN_PREFS, Context.MODE_PRIVATE).edit().clear().apply()
        }
    }

    fun loadInbox(consoleId: String): Pair<InboxSnapshot, Long>? {
        val raw = readEntry(key(consoleId, "inbox")) ?: return null
        val cached = runCatching { json.decodeFromString(CachedInboxPayload.serializer(), raw) }.getOrNull() ?: return null
        return InboxSnapshot(
            pendingApprovalRuns = cached.pendingApprovalRuns,
            checkpoints = cached.checkpoints,
            triageItems = cached.triageItems,
        ) to cached.savedAtMs
    }

    fun saveInbox(consoleId: String, snapshot: InboxSnapshot) {
        val payload = sanitizeInboxForCache(snapshot)
        writeQuietly(key(consoleId, "inbox")) { json.encodeToString(CachedInboxPayload.serializer(), payload) }
    }

    fun loadTasks(consoleId: String): CachedTasksPayload? {
        val raw = readEntry(key(consoleId, "tasks")) ?: return null
        return runCatching { json.decodeFromString(CachedTasksPayload.serializer(), raw) }.getOrNull()
    }

    fun saveTasks(consoleId: String, tasks: List<WorkTaskDto>, projects: List<ProjectDto>) {
        val payload = CachedTasksPayload(
            tasks = tasks.take(120).map { t ->
                t.copy(
                    title = MobileWireOps.redactSecrets(t.title, 200),
                    progressNote = t.progressNote?.let { MobileWireOps.redactSecrets(it, 600) },
                    nextStep = t.nextStep?.let { MobileWireOps.redactSecrets(it, 300) },
                )
            },
            projects = projects.take(60).map { p ->
                p.copy(description = p.description?.let { MobileWireOps.redactSecrets(it, 240) })
            },
            savedAtMs = System.currentTimeMillis(),
        )
        writeQuietly(key(consoleId, "tasks")) { json.encodeToString(CachedTasksPayload.serializer(), payload) }
    }

    fun loadAssistant(consoleId: String): Pair<AssistantSnapshot, Long>? {
        val raw = readEntry(key(consoleId, "assistant")) ?: return null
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
            memories = snapshot.memories.take(60).map { m ->
                m.copy(value = MobileWireOps.redactSecrets(m.value, 600))
            },
            schedules = snapshot.schedules.take(40).map { sc ->
                sc.copy(prompt = MobileWireOps.redactSecrets(sc.prompt, 400))
            },
            patrol = snapshot.patrol,
            recentSessions = snapshot.recentSessions.take(40).map { s ->
                s.copy(title = MobileWireOps.redactSecrets(s.title, 160))
            },
            savedAtMs = System.currentTimeMillis(),
        )
        writeQuietly(key(consoleId, "assistant")) { json.encodeToString(CachedAssistantPayload.serializer(), payload) }
    }

    fun loadWorkspaces(consoleId: String): Pair<WorkspacesSnapshot, Long>? {
        val raw = readEntry(key(consoleId, "workspaces")) ?: return null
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
            runs = snapshot.runs.take(30).map { sanitizeRun(it) },
            workflows = snapshot.workflows.take(20),
            savedAtMs = System.currentTimeMillis(),
        )
        writeQuietly(key(consoleId, "workspaces")) { json.encodeToString(CachedWorkspacesPayload.serializer(), payload) }
    }

    fun loadDraft(consoleId: String, sessionId: String): String =
        readEntry(draftKey(consoleId, sessionId)).orEmpty()

    fun saveDraft(consoleId: String, sessionId: String, draft: String) {
        val k = draftKey(consoleId, sessionId)
        val trimmed = MobileWireOps.redactSecrets(draft, 4000)
        if (trimmed.isBlank()) {
            removeEntry(k)
        } else {
            writeQuietly(k) { trimmed }
        }
    }

    fun clearConsole(consoleId: String) {
        val prefix = "snap_${consoleId}_"
        val draftPrefix = "draft_${consoleId}_"
        memoryFallback.keys.removeIf { it.startsWith(prefix) || it.startsWith(draftPrefix) }
        encryptedPrefs?.let { prefs ->
            val ed = prefs.edit()
            for (k in prefs.all.keys) {
                if (k.startsWith(prefix) || k.startsWith(draftPrefix)) ed.remove(k)
            }
            ed.apply()
        }
    }

    private fun key(consoleId: String, kind: String): String = "snap_${consoleId}_$kind"
    private fun draftKey(consoleId: String, sessionId: String): String = "draft_${consoleId}_$sessionId"

    private fun readEntry(prefKey: String): String? =
        encryptedPrefs?.getString(prefKey, null) ?: memoryFallback[prefKey]

    private fun removeEntry(prefKey: String) {
        memoryFallback.remove(prefKey)
        encryptedPrefs?.edit()?.remove(prefKey)?.apply()
    }

    private fun writeQuietly(prefKey: String, encode: () -> String) {
        val text = runCatching(encode).getOrNull() ?: return
        if (text.length > MAX_ENTRY_CHARS) return
        val prefs = encryptedPrefs
        if (prefs != null) {
            runCatching { prefs.edit().putString(prefKey, text).apply() }
                .onFailure { memoryFallback[prefKey] = text }
        } else {
            memoryFallback[prefKey] = text
        }
    }

    companion object {
        private const val LEGACY_PLAIN_PREFS = "agent_studio_ui_cache_v1"
        private const val ENCRYPTED_PREFS_NAME = "agent_studio_ui_cache_enc_v2"
        private const val MAX_ENTRY_CHARS = 256_000

        internal fun sanitizeRun(run: AgentRunDto): AgentRunDto = run.copy(
            label = run.label?.let { MobileWireOps.redactSecrets(it, 160) },
            error = run.error?.let { MobileWireOps.redactSecrets(it, 240) },
            pendingApproval = run.pendingApproval?.copy(
                tool = run.pendingApproval.tool?.let { MobileWireOps.redactSecrets(it, 80) },
                summary = run.pendingApproval.summary?.let { MobileWireOps.redactSecrets(it, 220) },
                command = run.pendingApproval.command?.let { MobileWireOps.redactSecrets(it, 360) },
            ),
        )

        internal fun sanitizeInboxForCache(snapshot: InboxSnapshot, nowMs: Long = System.currentTimeMillis()): CachedInboxPayload =
            CachedInboxPayload(
                pendingApprovalRuns = snapshot.pendingApprovalRuns.take(40).map { sanitizeRun(it) },
                checkpoints = snapshot.checkpoints.take(30).map { cp ->
                    cp.copy(summary = cp.summary?.let { MobileWireOps.redactSecrets(it, 240) })
                },
                triageItems = snapshot.triageItems.take(40).map { t ->
                    t.copy(
                        title = MobileWireOps.redactSecrets(t.title, 160),
                        summary = MobileWireOps.redactSecrets(t.summary, 320),
                    )
                },
                savedAtMs = nowMs,
            )

        private fun createEncryptedPrefs(context: Context): SharedPreferences? = runCatching {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            EncryptedSharedPreferences.create(
                context,
                ENCRYPTED_PREFS_NAME,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
            )
        }.getOrNull()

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
