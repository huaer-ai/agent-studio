package ai.agentstudio.android.data

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.security.KeyStore
import java.util.UUID

@Serializable
data class ConsoleProfile(
    val id: String = UUID.randomUUID().toString(),
    val name: String,
    val origin: String,
    val token: String,
    val isCleartext: Boolean = origin.startsWith("http://"),
    val requireBiometricForApprovals: Boolean = true,
    val createdAtMs: Long = System.currentTimeMillis(),
)

@Serializable
data class ConsoleStoreState(
    val profiles: List<ConsoleProfile> = emptyList(),
    val activeId: String? = null,
    val backgroundMonitorEnabled: Boolean = true,
) {
    val activeProfile: ConsoleProfile?
        get() = profiles.firstOrNull { it.id == activeId } ?: profiles.firstOrNull()
}

/**
 * Hardware-backed encrypted credential store (Android Keystore AES256-GCM; I23).
 * Stores only Agent Studio console login tokens — zero upstream provider/Git/MCP secrets ever reach Android (I22).
 */
class ConsoleStore internal constructor(
    private val prefs: SharedPreferences,
) {
    constructor(context: Context) : this(createEncryptedPrefs(context.applicationContext))

    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    private val stateLock = Any()

    private val _state = MutableStateFlow(loadState())
    val state: StateFlow<ConsoleStoreState> = _state.asStateFlow()

    fun upsertConsole(
        name: String,
        origin: String,
        token: String,
        requireBiometric: Boolean = true,
        existingId: String? = null,
    ): ConsoleProfile = synchronized(stateLock) {
        val current = _state.value
        val matched = existingId?.let { id -> current.profiles.firstOrNull { it.id == id } }
            ?: current.profiles.firstOrNull { it.origin.equals(origin, ignoreCase = true) }
        val profile = ConsoleProfile(
            id = matched?.id ?: UUID.randomUUID().toString(),
            name = name.trim().ifEmpty { origin },
            origin = origin.trimEnd('/'),
            token = token.trim(),
            isCleartext = origin.startsWith("http://", ignoreCase = true),
            requireBiometricForApprovals = requireBiometric,
            createdAtMs = matched?.createdAtMs ?: System.currentTimeMillis(),
        )
        val updatedList = current.profiles.filterNot { it.id == profile.id } + profile
        saveStateLocked(current.copy(profiles = updatedList, activeId = profile.id))
        profile
    }

    fun selectConsole(id: String) = synchronized(stateLock) {
        val current = _state.value
        if (current.profiles.any { it.id == id }) {
            saveStateLocked(current.copy(activeId = id))
        }
    }

    fun removeConsole(id: String) = synchronized(stateLock) {
        val current = _state.value
        val next = current.profiles.filterNot { it.id == id }
        val nextActive = if (current.activeId == id) next.firstOrNull()?.id else current.activeId
        saveStateLocked(current.copy(profiles = next, activeId = nextActive))
    }

    fun setBiometricRequired(consoleId: String, required: Boolean) = synchronized(stateLock) {
        val current = _state.value
        val updated = current.profiles.map {
            if (it.id == consoleId) it.copy(requireBiometricForApprovals = required) else it
        }
        saveStateLocked(current.copy(profiles = updated))
    }

    fun setBackgroundMonitorEnabled(enabled: Boolean) = synchronized(stateLock) {
        saveStateLocked(_state.value.copy(backgroundMonitorEnabled = enabled))
    }

    private fun loadState(): ConsoleStoreState {
        val raw = prefs.getString(KEY_STATE, null) ?: return ConsoleStoreState()
        return runCatching { json.decodeFromString<ConsoleStoreState>(raw) }.getOrDefault(ConsoleStoreState())
    }

    private fun saveStateLocked(next: ConsoleStoreState) {
        prefs.edit().putString(KEY_STATE, json.encodeToString(next)).apply()
        _state.value = next
    }

    companion object {
        private const val PREF_FILE = "agent_studio_console_vault"
        private const val KEY_STATE = "vault_v1"
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"

        private fun buildEncryptedPrefsOnce(context: Context): SharedPreferences {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            return EncryptedSharedPreferences.create(
                context,
                PREF_FILE,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
            )
        }

        internal fun deleteMasterKeyEntry(
            keyAlias: String = MasterKey.DEFAULT_MASTER_KEY_ALIAS,
            provider: String = ANDROID_KEYSTORE,
        ): Boolean = runCatching {
            val ks = KeyStore.getInstance(provider)
            ks.load(null)
            if (ks.containsAlias(keyAlias)) {
                ks.deleteEntry(keyAlias)
                true
            } else {
                false
            }
        }.getOrElse { err ->
            runCatching {
                android.util.Log.w("ConsoleStore", "Failed to clear Keystore alias: ${err.javaClass.simpleName}")
            }
            false
        }

        internal fun recoverEncryptedPrefs(
            createOnce: () -> SharedPreferences,
            deletePrefs: () -> Unit,
            deleteMasterKey: () -> Unit,
            onRecover: (Exception) -> Unit = {},
        ): SharedPreferences {
            return try {
                createOnce()
            } catch (err: Exception) {
                // Q23/Q24/I23: Self-heal corrupted Keystore master key + EncryptedSharedPreferences after backup restore.
                onRecover(err)
                runCatching { deletePrefs() }
                runCatching { deleteMasterKey() }
                createOnce()
            }
        }

        private fun createEncryptedPrefs(context: Context): SharedPreferences =
            recoverEncryptedPrefs(
                createOnce = { buildEncryptedPrefsOnce(context) },
                deletePrefs = { context.deleteSharedPreferences(PREF_FILE) },
                deleteMasterKey = { deleteMasterKeyEntry() },
                onRecover = { err ->
                    android.util.Log.w("ConsoleStore", "Resetting corrupted encrypted console vault: ${err.javaClass.simpleName}")
                },
            )
    }
}
