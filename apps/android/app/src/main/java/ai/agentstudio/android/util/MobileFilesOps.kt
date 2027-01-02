package ai.agentstudio.android.util

import ai.agentstudio.android.data.AssistantHomeResponse
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.SessionSearchResponse
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.data.WorkspaceDto
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.util.Base64
import java.util.Locale
import java.util.TimeZone
import java.util.UUID

@Serializable
data class WorkspaceFileEntryDto(
    val name: String = "",
    val type: String = "file",
    val size: Long = 0L,
) {
    val isDir: Boolean get() = type == "directory"
}

@Serializable
data class FileListResponseDto(
    val path: String = "",
    val entries: List<WorkspaceFileEntryDto> = emptyList(),
    val truncated: Boolean = false,
)

data class FileChunkDto(
    val text: String = "",
    val isBinary: Boolean = false,
    val offset: Long = 0L,
    val length: Int = 0,
    val size: Long = 0L,
    val eof: Boolean = true,
)

/**
 * Wave Z2-A: Remote workspace file explorer & chunked code reader built directly on existing
 * `file.list` and `file.download` owner RPCs (Go Host Daemon + SSH fallback, symlink-confined).
 */
object MobileFilesOps {
    const val DEFAULT_CHUNK_BYTES = 131_072 // 128 KiB

    suspend fun listFiles(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
        path: String = "",
    ): FileListResponseDto = rpc.call(
        profile,
        "file.list",
        buildJsonObject {
            put("workspace_id", workspaceId)
            if (path.isNotBlank()) put("path", path.trim('/'))
        },
        FileListResponseDto.serializer(),
    )

    suspend fun downloadTextChunk(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
        path: String,
        offset: Long = 0L,
        length: Int = DEFAULT_CHUNK_BYTES,
    ): FileChunkDto {
        val el = rpc.callRaw(
            profile,
            "file.download",
            buildJsonObject {
                put("workspace_id", workspaceId)
                put("path", path.trim('/'))
                put("offset", offset.coerceAtLeast(0L))
                put("length", length.coerceIn(1024, 524_288))
            },
        )
        val obj = el as? JsonObject ?: error("文件内容响应格式无效")
        val b64 = obj["data"]?.jsonPrimitive?.contentOrNull.orEmpty()
        val respOffset = obj["offset"]?.jsonPrimitive?.longOrNull ?: offset
        val respLen = obj["length"]?.jsonPrimitive?.intOrNull ?: 0
        val totalSize = obj["size"]?.jsonPrimitive?.longOrNull ?: (respOffset + respLen)
        val eof = obj["eof"]?.jsonPrimitive?.booleanOrNull ?: true
        val bytes = withContext(Dispatchers.Default) {
            if (b64.isEmpty()) ByteArray(0) else Base64.getDecoder().decode(b64)
        }
        val binary = isLikelyBinary(bytes)
        val decodedText = if (binary) "" else String(bytes, Charsets.UTF_8)
        return FileChunkDto(
            text = decodedText,
            isBinary = binary,
            offset = respOffset,
            length = bytes.size,
            size = totalSize,
            eof = eof,
        )
    }

    fun isLikelyBinary(bytes: ByteArray): Boolean {
        if (bytes.isEmpty()) return false
        val sample = bytes.size.coerceAtMost(4096)
        var nonPrintable = 0
        for (i in 0 until sample) {
            val b = bytes[i].toInt() and 0xFF
            if (b == 0) return true
            if (b < 0x09 || (b in 0x0E..0x1F) || b == 0x7F) nonPrintable += 1
        }
        return nonPrintable * 100 > sample * 15
    }

    fun formatByteSize(bytes: Long): String = when {
        bytes < 1024L -> "${bytes} B"
        bytes < 1024L * 1024L -> String.format(Locale.US, "%.1f KB", bytes / 1024.0)
        else -> String.format(Locale.US, "%.1f MB", bytes / (1024.0 * 1024.0))
    }

    fun joinRelativePath(base: String, name: String): String {
        val cleanBase = base.trim('/')
        val cleanName = name.trim('/')
        return if (cleanBase.isEmpty()) cleanName else "$cleanBase/$cleanName"
    }

    fun buildAskAgentFilePrompt(
        filePath: String,
        startLine: Int?,
        endLine: Int?,
        selectedLines: List<String>,
        question: String,
    ): String {
        val loc = when {
            startLine != null && endLine != null && endLine > startLine -> "$filePath:L$startLine-L$endLine"
            startLine != null -> "$filePath:L$startLine"
            else -> filePath
        }
        val lang = CodeSyntaxHighlighter.langForFilename(filePath).takeIf { it != "text" && it != "code" }.orEmpty()
        val excerpt = MobileWireOps.redactMultilineSecrets(selectedLines.take(80).joinToString("\n"), 2400)
        return buildString {
            appendLine("请结合代码片段处理我的问题：")
            appendLine("- 位置：`$loc`")
            appendLine("- 要求：${question.trim()}")
            if (excerpt.isNotBlank()) {
                appendLine()
                appendLine("```$lang")
                appendLine(excerpt)
                append("```")
            }
        }
    }

    suspend fun sendFileQuestionToAgent(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspace: WorkspaceDto,
        filePath: String,
        startLine: Int?,
        endLine: Int?,
        selectedLines: List<String>,
        question: String,
    ): Pair<String, String> {
        require(question.trim().isNotEmpty()) { "请输入要询问或修改的要求" }
        val prompt = buildAskAgentFilePrompt(filePath, startLine, endLine, selectedLines, question)
        val sessions = runCatching {
            rpc.call(
                profile,
                "session.search",
                buildJsonObject { put("workspace_id", workspace.workspaceId); put("limit", 5) },
                SessionSearchResponse.serializer(),
            ).sessions
        }.getOrDefault(emptyList())
        val target = sessions.firstOrNull { it.sessionId.isNotBlank() }
        val (sessionId, title) = if (target != null) {
            target.sessionId to target.title.ifBlank { workspace.name }
        } else {
            val home = rpc.call(profile, "assistant.home.open", deserializer = AssistantHomeResponse.serializer())
            val sid = home.sessionId?.takeIf { it.isNotBlank() } ?: error("未找到关联会话且无法打开 Muse 助手")
            sid to "Muse 个人助手"
        }
        rpc.callRaw(
            profile,
            "session.chat.send",
            buildJsonObject {
                put("session_id", sessionId)
                put("text", prompt)
                put("mode", "queue")
                put("request_id", "file-${UUID.randomUUID()}")
                put("client_time_zone", TimeZone.getDefault().id)
            },
        )
        return sessionId to title
    }
}
