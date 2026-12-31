package ai.agentstudio.android.util

import ai.agentstudio.android.data.ChatImageMetaDto
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import okhttp3.sse.EventSources
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.concurrent.TimeUnit

@Serializable
data class StreamChatMessage(
    val seq: Int = 0,
    val role: String = "assistant",
    val text: String = "",
    val reasoning: String = "",
    val images: List<ChatImageMetaDto> = emptyList(),
    @SerialName("tool_calls") val toolCalls: List<String> = emptyList(),
    @SerialName("tool_name") val toolName: String? = null,
    @SerialName("tool_is_error") val toolIsError: Boolean = false,
    val interrupted: Boolean = false,
    @SerialName("timestamp_ms") val timestampMs: Long = 0,
)

@Serializable
data class ActiveStreamDraftDto(
    @SerialName("attempt_id") val attemptId: String = "",
    val text: String = "",
    val reasoning: String = "",
    @SerialName("tool_calls") val toolCalls: List<String> = emptyList(),
)

@Serializable
data class ChatStreamSnapshotDto(
    @SerialName("session_id") val sessionId: String = "",
    val cursor: Int = 0,
    @SerialName("has_more") val hasMore: Boolean = false,
    val running: Boolean = false,
    val messages: List<StreamChatMessage> = emptyList(),
    @SerialName("active_stream") val activeStream: ActiveStreamDraftDto? = null,
)

@Serializable
data class ChatStreamDeltaDto(
    val kind: String = "",
    val text: String = "",
    @SerialName("tool_name") val toolName: String = "",
    val outcome: String = "",
    val running: Boolean = false,
)

sealed class ChatStreamEvent {
    data class Snapshot(val data: ChatStreamSnapshotDto) : ChatStreamEvent()
    data class Delta(val data: ChatStreamDeltaDto) : ChatStreamEvent()
    data class Message(val data: StreamChatMessage) : ChatStreamEvent()
    data class Disconnected(val reason: String, val httpCode: Int = 0) : ChatStreamEvent()
}

/**
 * Real-time SSE client for `/agent-studio-chat-stream?session_id=<id>`.
 * Reuses the origin-scoped CookieJar on StudioRpcClient so zero extra credentials leak.
 */
object ChatStreamClient {
    fun streamSession(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        sessionId: String,
    ): Flow<ChatStreamEvent> = callbackFlow {
        val authErr = runCatching {
            if (!rpc.cookieJar.hasCookiesFor(profile.origin)) {
                withContext(Dispatchers.IO) { rpc.authenticate(profile) }
            }
        }.exceptionOrNull()
        if (authErr != null) {
            trySend(ChatStreamEvent.Disconnected(authErr.message ?: "认证失败"))
            close()
            return@callbackFlow
        }

        val sseHttp = OkHttpClient.Builder()
            .cookieJar(rpc.cookieJar)
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .build()

        val encodedSid = URLEncoder.encode(sessionId, StandardCharsets.UTF_8.name())
        val req = Request.Builder()
            .url("${profile.origin}/agent-studio-chat-stream?session_id=$encodedSid")
            .header("Accept", "text/event-stream")
            .get()
            .build()

        val source: EventSource = EventSources.createFactory(sseHttp).newEventSource(
            req,
            object : EventSourceListener() {
                override fun onEvent(eventSource: EventSource, id: String?, type: String?, data: String) {
                    when (type) {
                        "snapshot" -> {
                            runCatching { rpc.json.decodeFromString<ChatStreamSnapshotDto>(data) }
                                .onSuccess { trySend(ChatStreamEvent.Snapshot(it)) }
                        }
                        "delta" -> {
                            runCatching { rpc.json.decodeFromString<ChatStreamDeltaDto>(data) }
                                .onSuccess { trySend(ChatStreamEvent.Delta(it)) }
                        }
                        "message" -> {
                            runCatching { rpc.json.decodeFromString<StreamChatMessage>(data) }
                                .onSuccess { trySend(ChatStreamEvent.Message(it)) }
                        }
                    }
                }

                override fun onClosed(eventSource: EventSource) {
                    trySend(ChatStreamEvent.Disconnected("流已关闭"))
                    close()
                }

                override fun onFailure(eventSource: EventSource, t: Throwable?, response: Response?) {
                    val code = response?.code ?: 0
                    trySend(ChatStreamEvent.Disconnected(t?.message ?: "HTTP $code", code))
                    close()
                }
            },
        )

        awaitClose {
            source.cancel()
        }
    }
}
