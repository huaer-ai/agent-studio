package ai.agentstudio.android.util

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.concurrent.TimeUnit

enum class TerminalTransportMode {
    CONNECTING,
    WEBSOCKET,
    POLLING,
    EXITED,
}

sealed class TerminalWsEvent {
    data object Connected : TerminalWsEvent()
    data class Init(
        val content: String,
        val lastSeq: Int,
        val running: Boolean,
        val detectedPort: Int?,
    ) : TerminalWsEvent()

    data class Chunk(
        val seq: Int,
        val data: String,
        val detectedPort: Int?,
    ) : TerminalWsEvent()

    data class Exited(
        val exitCode: Int?,
        val signal: String?,
    ) : TerminalWsEvent()

    data class Error(
        val code: String,
        val message: String,
    ) : TerminalWsEvent()

    data class Disconnected(
        val httpCode: Int = 0,
        val reason: String = "",
    ) : TerminalWsEvent()
}

class TerminalWsHandle(private val ws: WebSocket) {
    fun sendInput(data: String): Boolean {
        if (data.isEmpty()) return true
        val payload = buildJsonObject {
            put("type", "input")
            put("data", data)
        }.toString()
        return ws.send(payload)
    }

    fun sendSignal(signal: String = "SIGINT"): Boolean {
        val payload = buildJsonObject {
            put("type", "signal")
            put("signal", signal)
        }.toString()
        return ws.send(payload)
    }

    fun sendResize(cols: Int, rows: Int): Boolean {
        val payload = buildJsonObject {
            put("type", "resize")
            put("cols", cols.coerceIn(20, 300))
            put("rows", rows.coerceIn(6, 120))
        }.toString()
        return ws.send(payload)
    }

    fun close() {
        runCatching { ws.close(1000, "client closed") }
    }
}

/**
 * Full-duplex RFC 6455 WebSocket PTY client for `/agent-studio-terminal/ws` (Wave T).
 * - Reuses shared OkHttp base pool + origin-scoped CookieJar (I22/I23).
 * - Sends explicit `Origin` header matching console origin to satisfy server `isTrustedOrigin`.
 * - Emits structured events so TerminalScreen falls back seamlessly to HTTP polling if WS upgrade fails.
 */
object TerminalWsClient {
    private val parserJson = Json { ignoreUnknownKeys = true }

    fun buildWsUrl(origin: String, termId: String, afterSeq: Int = 0): String {
        val trimmed = origin.trim().trimEnd('/')
        val wsOrigin = when {
            trimmed.startsWith("https://", ignoreCase = true) -> "wss://${trimmed.substring(8)}"
            trimmed.startsWith("http://", ignoreCase = true) -> "ws://${trimmed.substring(7)}"
            else -> trimmed
        }
        val encodedId = URLEncoder.encode(termId, StandardCharsets.UTF_8.name()).replace("+", "%20")
        val seq = afterSeq.coerceAtLeast(0)
        return "$wsOrigin/agent-studio-terminal/ws?term_id=$encodedId&after_seq=$seq"
    }

    fun parseFrame(rawText: String): TerminalWsEvent? {
        val obj = runCatching { parserJson.decodeFromString(JsonObject.serializer(), rawText) }.getOrNull() ?: return null
        val type = obj["type"]?.jsonPrimitive?.contentOrNull.orEmpty()
        return when (type) {
            "init" -> {
                val termObj = obj["terminal"] as? JsonObject
                val state = termObj?.get("state")?.jsonPrimitive?.contentOrNull ?: "running"
                val detectedPort = termObj?.get("detected_port")?.jsonPrimitive?.intOrNull
                val chunks = obj["chunks"] as? JsonArray ?: JsonArray(emptyList())
                val sb = StringBuilder()
                var maxSeq = termObj?.get("last_seq")?.jsonPrimitive?.intOrNull ?: 0
                for (item in chunks) {
                    val c = item as? JsonObject ?: continue
                    val d = c["data"]?.jsonPrimitive?.contentOrNull.orEmpty()
                    if (d.isNotEmpty()) sb.append(d)
                    val s = c["seq"]?.jsonPrimitive?.intOrNull ?: 0
                    if (s > maxSeq) maxSeq = s
                }
                TerminalWsEvent.Init(
                    content = sb.toString(),
                    lastSeq = maxSeq,
                    running = state == "running",
                    detectedPort = detectedPort,
                )
            }
            "chunk" -> {
                val seq = obj["seq"]?.jsonPrimitive?.intOrNull ?: 0
                val data = obj["data"]?.jsonPrimitive?.contentOrNull.orEmpty()
                val detectedPort = obj["detected_port"]?.jsonPrimitive?.intOrNull
                TerminalWsEvent.Chunk(seq = seq, data = data, detectedPort = detectedPort)
            }
            "exit" -> {
                val termObj = obj["terminal"] as? JsonObject
                TerminalWsEvent.Exited(
                    exitCode = termObj?.get("exit_code")?.jsonPrimitive?.intOrNull,
                    signal = termObj?.get("signal")?.jsonPrimitive?.contentOrNull,
                )
            }
            "closed" -> TerminalWsEvent.Exited(
                exitCode = null,
                signal = obj["reason"]?.jsonPrimitive?.contentOrNull ?: "closed",
            )
            "error" -> TerminalWsEvent.Error(
                code = obj["code"]?.jsonPrimitive?.contentOrNull ?: "terminal-error",
                message = obj["message"]?.jsonPrimitive?.contentOrNull ?: "终端错误",
            )
            "pong" -> null
            else -> null
        }
    }

    fun connect(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        termId: String,
        afterSeq: Int = 0,
        onHandle: (TerminalWsHandle?) -> Unit,
    ): Flow<TerminalWsEvent> = callbackFlow {
        val authErr = runCatching {
            if (!rpc.cookieJar.hasCookiesFor(profile.origin)) {
                withContext(Dispatchers.IO) { rpc.authenticate(profile) }
            }
        }.exceptionOrNull()
        if (authErr != null) {
            trySend(TerminalWsEvent.Disconnected(401, authErr.message ?: "认证失败"))
            close()
            return@callbackFlow
        }

        val wsClient = MobileWireOps.sharedHttpBase.newBuilder()
            .cookieJar(rpc.cookieJar)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .pingInterval(20, TimeUnit.SECONDS)
            .build()

        val req = Request.Builder()
            .url(buildWsUrl(profile.origin, termId, afterSeq))
            .header("Origin", profile.origin)
            .build()

        val socket = wsClient.newWebSocket(
            req,
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    onHandle(TerminalWsHandle(webSocket))
                    trySend(TerminalWsEvent.Connected)
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    parseFrame(text)?.let { trySend(it) }
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    onHandle(null)
                    webSocket.close(1000, null)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    onHandle(null)
                    trySend(TerminalWsEvent.Disconnected(code, reason))
                    close()
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    onHandle(null)
                    val httpCode = response?.code ?: 0
                    if (httpCode == 401 || httpCode == 403) {
                        rpc.cookieJar.clearHost(profile.origin)
                    }
                    trySend(TerminalWsEvent.Disconnected(httpCode, t.message ?: "WebSocket 连接中断"))
                    close()
                }
            },
        )

        awaitClose {
            onHandle(null)
            runCatching { socket.close(1000, "screen closed") }
            runCatching { socket.cancel() }
        }
    }
}
