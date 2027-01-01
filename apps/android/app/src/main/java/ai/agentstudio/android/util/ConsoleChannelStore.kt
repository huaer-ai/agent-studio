package ai.agentstudio.android.util

import android.content.Context
import android.content.SharedPreferences
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.RpcRequestEnvelope
import ai.agentstudio.android.data.RpcResponseEnvelope
import ai.agentstudio.android.data.StudioRpcClient
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.UUID
import java.util.concurrent.TimeUnit

@Serializable
data class ConsoleChannel(
    val origin: String,
    val label: String,
    val lastLatencyMs: Long? = null,
)

@Serializable
data class ServerChannelConfig(
    val consoleId: String,
    val channels: List<ConsoleChannel> = emptyList(),
    val autoFailover: Boolean = true,
)

@Serializable
private data class ChannelStoreSnapshot(
    val byConsole: Map<String, ServerChannelConfig> = emptyMap(),
)

@Serializable
private data class RemoteAccessChannelDto(
    val origin: String = "",
    val label: String = "",
    val source: String = "",
    @SerialName("is_https") val isHttps: Boolean = false,
)

@Serializable
private data class RemoteChannelsResponseDto(
    val channels: List<RemoteAccessChannelDto> = emptyList(),
)

data class ChannelProbeResult(
    val origin: String,
    val label: String,
    val reachable: Boolean,
    val latencyMs: Long?,
    val error: String? = null,
)

/**
 * Branch-layer multi-channel endpoint store & parallel latency prober (Wave P + Wave S hardened).
 * - Persists ONLY non-secret origin URLs & labels (tokens stay exclusively inside Keystore ConsoleStore).
 * - Reuses shared OkHttp pool, disables redirects, verifies real Agent Studio RPC envelope,
 *   synchronizes concurrent latency updates, and NEVER silently downgrades HTTPS consoles to cleartext HTTP on background failover.
 */
class ConsoleChannelStore(context: Context) {
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    private val stateLock = Any()
    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences(PREF_FILE, Context.MODE_PRIVATE)
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    private val _configs = MutableStateFlow(loadSnapshot().byConsole)
    val configs: StateFlow<Map<String, ServerChannelConfig>> = _configs.asStateFlow()

    fun channelsFor(profile: ConsoleProfile): List<ConsoleChannel> {
        val cfg = _configs.value[profile.id]
        val existing = cfg?.channels.orEmpty()
        val hasActive = existing.any { it.origin.equals(profile.origin, ignoreCase = true) }
        return if (hasActive) {
            existing
        } else {
            listOf(ConsoleChannel(origin = profile.origin, label = defaultLabelFor(profile.origin))) + existing
        }
    }

    fun labelForActiveOrigin(profile: ConsoleProfile): String {
        val matched = channelsFor(profile).firstOrNull { it.origin.equals(profile.origin, ignoreCase = true) }
        return matched?.label?.ifBlank { defaultLabelFor(profile.origin) } ?: defaultLabelFor(profile.origin)
    }

    fun isAutoFailoverEnabled(consoleId: String): Boolean =
        _configs.value[consoleId]?.autoFailover ?: true

    fun setAutoFailover(consoleId: String, enabled: Boolean) {
        updateConfig(consoleId) { cur -> cur.copy(autoFailover = enabled) }
    }

    fun addChannel(consoleId: String, rawLabel: String, rawOrigin: String): Result<ConsoleChannel> {
        val normalized = normalizeOrigin(rawOrigin).getOrElse { return Result.failure(it) }
        val label = rawLabel.trim().take(40).ifEmpty { defaultLabelFor(normalized) }
        val entry = ConsoleChannel(origin = normalized, label = label)
        updateConfig(consoleId) { cur ->
            val filtered = cur.channels.filterNot { it.origin.equals(normalized, ignoreCase = true) }
            cur.copy(channels = (filtered + entry).take(MAX_CHANNELS_PER_SERVER))
        }
        return Result.success(entry)
    }

    fun removeChannel(consoleId: String, origin: String) {
        updateConfig(consoleId) { cur ->
            cur.copy(channels = cur.channels.filterNot { it.origin.equals(origin, ignoreCase = true) })
        }
    }

    fun removeConsole(consoleId: String) {
        synchronized(stateLock) {
            val next = _configs.value.toMutableMap()
            if (next.remove(consoleId) != null) persistLocked(next)
        }
    }

    fun mergeChannels(consoleId: String, primaryOrigin: String, incoming: List<ConsoleChannel>) {
        if (incoming.isEmpty() && _configs.value[consoleId] != null) return
        updateConfig(consoleId) { cur ->
            val seen = LinkedHashMap<String, ConsoleChannel>()
            fun put(ch: ConsoleChannel) {
                val key = ch.origin.lowercase()
                val prev = seen[key]
                seen[key] = if (prev != null) {
                    prev.copy(
                        label = prev.label.ifBlank { ch.label },
                        lastLatencyMs = prev.lastLatencyMs ?: ch.lastLatencyMs,
                    )
                } else {
                    ch
                }
            }
            for (c in cur.channels) put(c)
            normalizeOrigin(primaryOrigin).onSuccess { o ->
                put(ConsoleChannel(origin = o, label = defaultLabelFor(o)))
            }
            for (c in incoming) {
                normalizeOrigin(c.origin).onSuccess { o ->
                    put(ConsoleChannel(origin = o, label = c.label.ifBlank { defaultLabelFor(o) }, lastLatencyMs = c.lastLatencyMs))
                }
            }
            cur.copy(channels = seen.values.take(MAX_CHANNELS_PER_SERVER))
        }
    }

    suspend fun syncFromServer(rpc: StudioRpcClient, profile: ConsoleProfile): List<ConsoleChannel> {
        val res = rpc.call(
            profile,
            "mobile.channels.list",
            buildJsonObject { put("current_origin", profile.origin) },
            RemoteChannelsResponseDto.serializer(),
        )
        val mapped = res.channels.mapNotNull { dto ->
            normalizeOrigin(dto.origin).getOrNull()?.let { origin ->
                ConsoleChannel(origin = origin, label = dto.label.ifBlank { defaultLabelFor(origin) })
            }
        }
        mergeChannels(profile.id, profile.origin, mapped)
        return channelsFor(profile)
    }

    suspend fun probeChannel(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        channel: ConsoleChannel,
        allowCleartextDowngrade: Boolean = true,
    ): ChannelProbeResult = withContext(Dispatchers.IO) {
        if (!allowCleartextDowngrade && !isSafeFailoverTarget(profile.origin, channel.origin)) {
            return@withContext ChannelProbeResult(
                origin = channel.origin,
                label = channel.label,
                reachable = false,
                latencyMs = null,
                error = "拒绝从 HTTPS 自动降级至明文 HTTP",
            )
        }
        val startNs = System.nanoTime()
        val probeClient = MobileWireOps.sharedHttpBase.newBuilder()
            .cookieJar(rpc.cookieJar)
            .connectTimeout(4, TimeUnit.SECONDS)
            .readTimeout(4, TimeUnit.SECONDS)
            .writeTimeout(4, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .build()
        val encodedToken = URLEncoder.encode(profile.token, StandardCharsets.UTF_8.name())
        val authReq = Request.Builder()
            .url("${channel.origin}/?token=$encodedToken")
            .get()
            .build()
        val result = runCatching {
            probeClient.newCall(authReq).execute().use { authResp ->
                if (authResp.code !in 200..399) {
                    return@use ChannelProbeResult(channel.origin, channel.label, false, null, "HTTP ${authResp.code}")
                }
                // Verify authentic Agent Studio RPC envelope so captive portals / rogue LAN HTTP 200 never spoof a channel.
                val rpcEnv = RpcRequestEnvelope(
                    rpcId = "probe-${UUID.randomUUID()}",
                    method = "host.list",
                    payload = buildJsonObject {},
                )
                val rpcBody = rpc.json.encodeToString(RpcRequestEnvelope.serializer(), rpcEnv)
                val verifyReq = Request.Builder()
                    .url("${channel.origin}/agent-studio-rpc/host.list")
                    .post(rpcBody.toRequestBody(jsonMediaType))
                    .build()
                probeClient.newCall(verifyReq).execute().use { rpcResp ->
                    val rttMs = ((System.nanoTime() - startNs) / 1_000_000L).coerceAtLeast(1L)
                    if (!rpcResp.isSuccessful) {
                        ChannelProbeResult(channel.origin, channel.label, false, null, "校验失败 HTTP ${rpcResp.code}")
                    } else {
                        val raw = rpcResp.body?.string().orEmpty()
                        val parsed = runCatching { rpc.json.decodeFromString(RpcResponseEnvelope.serializer(), raw) }.getOrNull()
                        if (parsed?.result?.ok == true) {
                            ChannelProbeResult(channel.origin, channel.label, reachable = true, latencyMs = rttMs)
                        } else {
                            ChannelProbeResult(channel.origin, channel.label, false, null, parsed?.result?.error?.code ?: "非目标控制台")
                        }
                    }
                }
            }
        }.getOrElse { err ->
            ChannelProbeResult(channel.origin, channel.label, reachable = false, latencyMs = null, error = err.message ?: "不可达")
        }
        updateLatency(profile.id, channel.origin, result.latencyMs)
        result
    }

    suspend fun probeAllChannels(rpc: StudioRpcClient, profile: ConsoleProfile): List<ChannelProbeResult> =
        coroutineScope {
            channelsFor(profile).map { ch ->
                async { probeChannel(rpc, profile, ch, allowCleartextDowngrade = true) }
            }.awaitAll()
        }

    /**
     * Background automatic failover: strictly refuses silent HTTPS -> cleartext HTTP downgrade (I22/I23).
     */
    suspend fun findFastestReachableChannel(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        excludeOrigin: String? = null,
    ): ChannelProbeResult? {
        val candidates = filterAutoFailoverCandidates(profile.origin, channelsFor(profile), excludeOrigin)
        if (candidates.isEmpty()) return null
        val results = coroutineScope {
            candidates.map { ch ->
                async { probeChannel(rpc, profile, ch, allowCleartextDowngrade = false) }
            }.awaitAll()
        }
        return results.filter { it.reachable }.minByOrNull { it.latencyMs ?: Long.MAX_VALUE }
    }

    private fun updateLatency(consoleId: String, origin: String, latencyMs: Long?) {
        synchronized(stateLock) {
            val existing = _configs.value[consoleId] ?: return
            val updated = existing.channels.map { ch ->
                if (ch.origin.equals(origin, ignoreCase = true)) ch.copy(lastLatencyMs = latencyMs) else ch
            }
            val nextMap = _configs.value.toMutableMap()
            nextMap[consoleId] = existing.copy(channels = updated)
            persistLocked(nextMap)
        }
    }

    private fun updateConfig(consoleId: String, transform: (ServerChannelConfig) -> ServerChannelConfig) {
        synchronized(stateLock) {
            val nextMap = _configs.value.toMutableMap()
            val current = nextMap[consoleId] ?: ServerChannelConfig(consoleId = consoleId)
            nextMap[consoleId] = transform(current)
            persistLocked(nextMap)
        }
    }

    private fun loadSnapshot(): ChannelStoreSnapshot {
        val raw = prefs.getString(KEY_SNAPSHOT, null) ?: return ChannelStoreSnapshot()
        return runCatching { json.decodeFromString(ChannelStoreSnapshot.serializer(), raw) }.getOrDefault(ChannelStoreSnapshot())
    }

    private fun persistLocked(nextMap: Map<String, ServerChannelConfig>) {
        prefs.edit().putString(KEY_SNAPSHOT, json.encodeToString(ChannelStoreSnapshot.serializer(), ChannelStoreSnapshot(nextMap))).apply()
        _configs.value = nextMap
    }

    companion object {
        private const val PREF_FILE = "agent_studio_channels_v1"
        private const val KEY_SNAPSHOT = "channels_v1"
        private const val MAX_CHANNELS_PER_SERVER = 8

        /** Prevents background auto-failover from sending an HTTPS console's owner token over cleartext HTTP. */
        fun isSafeFailoverTarget(activeOrigin: String, candidateOrigin: String): Boolean {
            val activeHttps = activeOrigin.trim().startsWith("https://", ignoreCase = true)
            val candHttps = candidateOrigin.trim().startsWith("https://", ignoreCase = true)
            return !activeHttps || candHttps
        }

        fun filterAutoFailoverCandidates(
            activeOrigin: String,
            channels: List<ConsoleChannel>,
            excludeOrigin: String? = null,
        ): List<ConsoleChannel> = channels.filter { ch ->
            (excludeOrigin == null || !ch.origin.equals(excludeOrigin, ignoreCase = true)) &&
                isSafeFailoverTarget(activeOrigin, ch.origin)
        }

        fun normalizeOrigin(rawInput: String): Result<String> {
            val trimmed = rawInput.trim()
            if (trimmed.isEmpty()) return Result.failure(IllegalArgumentException("请输入通道地址"))
            val withScheme = if (trimmed.contains("://")) trimmed else "https://$trimmed"
            val uri = runCatching { URI(withScheme) }.getOrElse {
                return Result.failure(IllegalArgumentException("通道地址格式无效"))
            }
            val scheme = uri.scheme?.lowercase().orEmpty()
            if (scheme != "http" && scheme != "https") {
                return Result.failure(IllegalArgumentException("仅支持 http:// 或 https:// 通道"))
            }
            if (!uri.userInfo.isNullOrEmpty()) {
                return Result.failure(IllegalArgumentException("通道地址禁止内嵌账密"))
            }
            val host = uri.host?.trim().orEmpty()
            if (host.isEmpty()) return Result.failure(IllegalArgumentException("通道地址缺少主机名或 IP"))
            val portPart = if (uri.port != -1) ":${uri.port}" else ""
            return Result.success("$scheme://$host$portPart")
        }

        fun defaultLabelFor(origin: String): String {
            val uri = runCatching { URI(origin) }.getOrNull()
            val scheme = uri?.scheme?.lowercase().orEmpty()
            val host = uri?.host.orEmpty()
            return if (scheme == "https") "HTTPS · $host" else "直连 · $host"
        }

        fun parseAltChannelsFromPairingInput(rawInput: String): List<ConsoleChannel> {
            val trimmed = rawInput.trim()
            if (!trimmed.startsWith("agentstudio://", ignoreCase = true)) return emptyList()
            val rawQuery = runCatching { URI(trimmed).rawQuery }.getOrNull() ?: return emptyList()
            val altRaw = rawQuery.split('&')
                .mapNotNull { pair ->
                    val idx = pair.indexOf('=')
                    if (idx <= 0) null
                    else {
                        val k = runCatching { URLDecoder.decode(pair.substring(0, idx), StandardCharsets.UTF_8.name()) }.getOrDefault("")
                        val v = runCatching { URLDecoder.decode(pair.substring(idx + 1), StandardCharsets.UTF_8.name()) }.getOrDefault("")
                        if (k == "alt") v else null
                    }
                }
                .firstOrNull()
                .orEmpty()
            if (altRaw.isBlank()) return emptyList()
            return altRaw.split('|', ',')
                .mapNotNull { token ->
                    normalizeOrigin(token).getOrNull()?.let { origin ->
                        ConsoleChannel(origin = origin, label = defaultLabelFor(origin))
                    }
                }
                .distinctBy { it.origin.lowercase() }
        }
    }
}
