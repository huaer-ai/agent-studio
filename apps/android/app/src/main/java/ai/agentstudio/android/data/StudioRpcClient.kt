package ai.agentstudio.android.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import okhttp3.sse.EventSources
import java.io.IOException
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

class StudioRpcException(
    val code: String,
    override val message: String,
    val httpStatus: Int = 0,
) : IOException(message)

/**
 * Origin-scoped in-memory CookieJar so auth cookies obtained via `GET /?token=...`
 * never leak across different consoles or third-party hosts.
 */
class ScopedCookieJar : CookieJar {
    private val byOrigin = ConcurrentHashMap<String, MutableMap<String, Cookie>>()

    private fun originKey(url: HttpUrl): String =
        "${url.scheme.lowercase()}://${url.host.lowercase()}:${url.port}"

    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
        if (cookies.isEmpty()) return
        val bucket = byOrigin.computeIfAbsent(originKey(url)) { ConcurrentHashMap() }
        val now = System.currentTimeMillis()
        for (c in cookies) {
            if (c.expiresAt < now) bucket.remove(c.name) else bucket[c.name] = c
        }
    }

    override fun loadForRequest(url: HttpUrl): List<Cookie> {
        val bucket = byOrigin[originKey(url)] ?: return emptyList()
        val now = System.currentTimeMillis()
        return bucket.values.filter { it.expiresAt >= now && it.matches(url) }
    }

    fun hasCookiesFor(origin: String): Boolean {
        val url = origin.toHttpUrlOrNull() ?: return false
        return loadForRequest(url).isNotEmpty()
    }

    fun cookiesForOrigin(origin: String): List<Cookie> {
        val url = origin.toHttpUrlOrNull() ?: return emptyList()
        return loadForRequest(url)
    }

    fun clearHost(origin: String) {
        val url = origin.toHttpUrlOrNull() ?: return
        byOrigin.remove(originKey(url))
    }
}

/**
 * Authenticated HTTP RPC + SSE thin client talking directly to Agent Studio control_plane (Q22).
 * Uses `GET /?token=...` to establish the official DSH session cookie, then invokes
 * `POST /agent-studio-rpc/<method>` and `GET /agent-studio-events`.
 */
class StudioRpcClient {
    val json: Json = Json {
        ignoreUnknownKeys = true
        coerceInputValues = true
        encodeDefaults = true
    }

    val cookieJar: ScopedCookieJar = ScopedCookieJar()

    private val httpClient: OkHttpClient = OkHttpClient.Builder()
        .cookieJar(cookieJar)
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(25, TimeUnit.SECONDS)
        .writeTimeout(25, TimeUnit.SECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    private val sseClient: OkHttpClient = httpClient.newBuilder()
        .readTimeout(0, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    private val authLocks = ConcurrentHashMap<String, Mutex>()
    private val authEpochs = ConcurrentHashMap<String, AtomicLong>()

    private fun originLockKey(origin: String): String {
        val url = origin.toHttpUrlOrNull()
        return if (url != null) {
            "${url.scheme.lowercase()}://${url.host.lowercase()}:${url.port}"
        } else {
            origin.trimEnd('/').lowercase()
        }
    }

    private fun authMutexFor(origin: String): Mutex =
        authLocks.computeIfAbsent(originLockKey(origin)) { Mutex() }

    private fun authEpochFor(origin: String): AtomicLong =
        authEpochs.computeIfAbsent(originLockKey(origin)) { AtomicLong(0L) }

    suspend fun authenticate(profile: ConsoleProfile): Unit =
        authMutexFor(profile.origin).withLock {
            authenticateLocked(profile)
        }

    private suspend fun authenticateLocked(profile: ConsoleProfile): Unit = withContext(Dispatchers.IO) {
        val encodedToken = URLEncoder.encode(profile.token, StandardCharsets.UTF_8.name())
        val req = Request.Builder()
            .url("${profile.origin}/?token=$encodedToken")
            .get()
            .build()
        httpClient.newCall(req).execute().use { resp ->
            if (resp.code == 401 || resp.code == 403) {
                throw StudioRpcException("unauthorized", "令牌无效或已过期 (HTTP ${resp.code})", resp.code)
            }
            val redirectedWithSession = resp.code in 301..308 && cookieJar.hasCookiesFor(profile.origin)
            if (!resp.isSuccessful && !redirectedWithSession) {
                throw StudioRpcException("http-${resp.code}", "控制台握手失败 (HTTP ${resp.code})", resp.code)
            }
            authEpochFor(profile.origin).incrementAndGet()
        }
    }

    private suspend fun ensureAuthenticated(profile: ConsoleProfile) {
        if (cookieJar.hasCookiesFor(profile.origin)) return
        authMutexFor(profile.origin).withLock {
            if (!cookieJar.hasCookiesFor(profile.origin)) {
                authenticateLocked(profile)
            }
        }
    }

    private suspend fun reauthenticateIfStale(profile: ConsoleProfile, failedEpoch: Long) {
        authMutexFor(profile.origin).withLock {
            val epoch = authEpochFor(profile.origin)
            if (epoch.get() == failedEpoch || !cookieJar.hasCookiesFor(profile.origin)) {
                cookieJar.clearHost(profile.origin)
                authenticateLocked(profile)
            }
        }
    }

    suspend fun <T> call(
        profile: ConsoleProfile,
        method: String,
        payload: JsonObject = JsonObject(emptyMap()),
        deserializer: DeserializationStrategy<T>,
    ): T {
        val element = callRaw(profile, method, payload)
        return json.decodeFromJsonElement(deserializer, element)
    }

    suspend fun callRaw(
        profile: ConsoleProfile,
        method: String,
        payload: JsonObject = JsonObject(emptyMap()),
    ): JsonElement = withContext(Dispatchers.IO) {
        ensureAuthenticated(profile)
        val epochBefore = authEpochFor(profile.origin).get()
        try {
            executeRpcOnce(profile, method, payload)
        } catch (err: StudioRpcException) {
            if (err.httpStatus == 401 || err.httpStatus == 403) {
                reauthenticateIfStale(profile, epochBefore)
                executeRpcOnce(profile, method, payload)
            } else {
                throw err
            }
        }
    }

    fun openEventStream(profile: ConsoleProfile, listener: EventSourceListener): EventSource {
        val req = Request.Builder()
            .url("${profile.origin}/agent-studio-events")
            .header("Accept", "text/event-stream")
            .get()
            .build()
        return EventSources.createFactory(sseClient).newEventSource(req, listener)
    }

    private fun executeRpcOnce(profile: ConsoleProfile, method: String, payload: JsonObject): JsonElement {
        val rpcId = UUID.randomUUID().toString().replace("-", "")
        val envelope = RpcRequestEnvelope(rpcId = rpcId, method = method, payload = payload)
        val body = json.encodeToString(envelope).toRequestBody(JSON_MEDIA_TYPE)
        val req = Request.Builder()
            .url("${profile.origin}/agent-studio-rpc/$method")
            .post(body)
            .build()
        httpClient.newCall(req).execute().use { resp ->
            return parseRpcResponse(resp)
        }
    }

    private fun parseRpcResponse(resp: Response): JsonElement {
        val status = resp.code
        val raw = resp.body?.string().orEmpty()
        if (status == 401 || status == 403) {
            throw StudioRpcException("unauthorized", "登录会话已过期 (HTTP $status)", status)
        }
        if (!resp.isSuccessful && raw.isBlank()) {
            throw StudioRpcException("http-$status", "RPC 请求失败 (HTTP $status)", status)
        }
        val parsed = runCatching { json.decodeFromString<RpcResponseEnvelope>(raw) }.getOrNull()
        val result = parsed?.result
        if (result == null) {
            throw StudioRpcException("invalid-response", "控制台返回了无法解析的响应 (HTTP $status)", status)
        }
        if (!result.ok) {
            val rawCode = result.error?.code.orEmpty().removePrefix("agent-studio/").ifEmpty { "rpc-error" }
            val msg = result.error?.message?.takeIf { it.isNotBlank() } ?: "请求失败 ($rawCode)"
            throw StudioRpcException(rawCode, msg, status)
        }
        return result.value ?: JsonObject(emptyMap())
    }

    companion object {
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
    }
}
