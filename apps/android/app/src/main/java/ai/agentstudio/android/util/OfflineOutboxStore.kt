package ai.agentstudio.android.util

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.util.UUID

@Serializable
data class OutboxItem(
    val id: String = "ob-${UUID.randomUUID()}",
    val consoleId: String,
    val kind: String, // "chat_send" | "task_create" | "task_update" | "task_comment"
    val targetId: String = "", // sessionId or taskId
    val title: String = "",
    val body: String = "",
    val mode: String = "queue",
    val status: String? = null,
    val priority: String? = null,
    val projectId: String? = null,
    val createdAtMs: Long = System.currentTimeMillis(),
    val attempts: Int = 0,
    val lastError: String? = null,
)

@Serializable
private data class OutboxEnvelope(
    val items: List<OutboxItem> = emptyList(),
)

/**
 * Hardware-Keystore-encrypted persistent offline outbox (Wave AA2-B / I23).
 * Queues chat prompts (with idempotent `request_id = id`), task creations, task status moves,
 * and task comments while offline or on flaky cellular networks; flushed automatically by
 * `OutboxFlushWorker` upon reconnect. Never stores image binaries or secret tokens.
 */
class OfflineOutboxStore(context: Context) {
    private val lock = Any()
    private val appContext = context.applicationContext
    private val encryptedPrefs: SharedPreferences? = createEncryptedPrefs(appContext)
    private val _items = MutableStateFlow(loadPersisted())
    val items: StateFlow<List<OutboxItem>> = _items.asStateFlow()

    fun itemsFor(consoleId: String): List<OutboxItem> =
        _items.value.filter { it.consoleId == consoleId }

    fun countFor(consoleId: String): Int =
        _items.value.count { it.consoleId == consoleId }

    fun enqueue(item: OutboxItem): OutboxItem {
        synchronized(lock) {
            val next = enqueueInto(_items.value, item)
            persistLocked(next)
            _items.value = next
            return item
        }
    }

    fun remove(id: String) {
        synchronized(lock) {
            val next = removeFrom(_items.value, id)
            persistLocked(next)
            _items.value = next
        }
    }

    fun markAttempt(id: String, error: String?) {
        synchronized(lock) {
            val next = markAttemptIn(_items.value, id, error)
            persistLocked(next)
            _items.value = next
        }
    }

    fun clearConsole(consoleId: String) {
        synchronized(lock) {
            val next = _items.value.filterNot { it.consoleId == consoleId }
            persistLocked(next)
            _items.value = next
        }
    }

    private fun loadPersisted(): List<OutboxItem> {
        val raw = encryptedPrefs?.getString(KEY_ITEMS, null) ?: return emptyList()
        return decodeList(raw)
    }

    private fun persistLocked(list: List<OutboxItem>) {
        val encoded = encodeList(list)
        encryptedPrefs?.edit()?.putString(KEY_ITEMS, encoded)?.apply()
    }

    companion object {
        private const val PREFS_NAME = "studio_offline_outbox_enc_v1"
        private const val KEY_ITEMS = "outbox_items_json"
        const val MAX_ITEMS = 60

        const val KIND_CHAT_SEND = "chat_send"
        const val KIND_TASK_CREATE = "task_create"
        const val KIND_TASK_UPDATE = "task_update"
        const val KIND_TASK_COMMENT = "task_comment"

        private val json = Json {
            ignoreUnknownKeys = true
            encodeDefaults = true
            isLenient = true
        }

        fun encodeList(items: List<OutboxItem>): String =
            json.encodeToString(OutboxEnvelope.serializer(), OutboxEnvelope(items))

        fun decodeList(raw: String): List<OutboxItem> =
            runCatching { json.decodeFromString(OutboxEnvelope.serializer(), raw).items }
                .getOrDefault(emptyList())

        fun enqueueInto(current: List<OutboxItem>, rawItem: OutboxItem): List<OutboxItem> {
            val safeItem = rawItem.copy(
                title = rawItem.title.take(240),
                body = rawItem.body.take(4000),
                lastError = rawItem.lastError?.let { MobileWireOps.redactSecrets(it, 180) },
            )
            val deduped = current.filterNot { it.id == safeItem.id } + safeItem
            return if (deduped.size > MAX_ITEMS) deduped.takeLast(MAX_ITEMS) else deduped
        }

        fun removeFrom(current: List<OutboxItem>, id: String): List<OutboxItem> =
            current.filterNot { it.id == id }

        fun markAttemptIn(current: List<OutboxItem>, id: String, error: String?): List<OutboxItem> {
            val safeErr = error?.let { MobileWireOps.redactSecrets(it, 180) }
            return current.map { item ->
                if (item.id == id) item.copy(attempts = item.attempts + 1, lastError = safeErr)
                else item
            }
        }

        /** True when a failure is a transient connectivity/5xx issue that should be queued offline. */
        fun isQueueableOfflineError(err: Throwable?): Boolean {
            if (err == null) return false
            // Check StudioRpcException FIRST because it subclasses IOException.
            val rpcErr = err as? ai.agentstudio.android.data.StudioRpcException
            if (rpcErr != null) {
                val status = rpcErr.httpStatus
                return status == 0 || status >= 500 || status == 408
            }
            if (err is java.io.IOException) return true
            val msg = err.message.orEmpty().lowercase()
            return msg.contains("timeout") || msg.contains("connect") || msg.contains("network") ||
                msg.contains("unable to resolve host") || msg.contains("socket")
        }

        private fun createEncryptedPrefs(context: Context): SharedPreferences? = runCatching {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            EncryptedSharedPreferences.create(
                context,
                PREFS_NAME,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
            )
        }.getOrNull()
    }
}
