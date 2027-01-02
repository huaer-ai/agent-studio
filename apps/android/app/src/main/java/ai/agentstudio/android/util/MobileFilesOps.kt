package ai.agentstudio.android.util

import ai.agentstudio.android.data.AssistantHomeResponse
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.SessionSearchResponse
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.data.WorkspaceDto
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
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
    val isOther: Boolean get() = type == "other"
}

@Serializable
data class FileListResponseDto(
    val path: String = "",
    val entries: List<WorkspaceFileEntryDto> = emptyList(),
    val truncated: Boolean = false,
)

@Serializable
data class FileSearchMatchDto(
    val path: String = "",
    val line: Int = 0,
    val text: String = "",
)

@Serializable
data class FileSearchResponseDto(
    val query: String = "",
    val files: List<String> = emptyList(),
    val matches: List<FileSearchMatchDto> = emptyList(),
    val truncated: Boolean = false,
)

data class FileChunkDto(
    val text: String = "",
    val rawBytes: ByteArray = ByteArray(0),
    val version: JsonElement? = null,
    val isBinary: Boolean = false,
    val offset: Long = 0L,
    val length: Int = 0,
    val size: Long = 0L,
    val eof: Boolean = true,
)

/**
 * Wave Z2-A + AA2: Remote workspace file explorer, workspace-wide search, chunked UTF-8 reader,
 * and CAS-protected quick file save over `file.list`, `file.search`, `file.download`, and `file.upload.*`.
 */
object MobileFilesOps {
    const val DEFAULT_CHUNK_BYTES = 131_072 // 128 KiB
    const val MAX_QUICK_EDIT_BYTES = 262_144 // 256 KiB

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

    suspend fun searchWorkspace(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
        query: String,
        mode: String = "both",
        limit: Int = 40,
    ): FileSearchResponseDto = rpc.call(
        profile,
        "file.search",
        buildJsonObject {
            put("workspace_id", workspaceId)
            put("query", query.trim().take(200))
            put("mode", mode)
            put("limit", limit.coerceIn(1, 80))
        },
        FileSearchResponseDto.serializer(),
    )

    suspend fun downloadTextChunk(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
        path: String,
        offset: Long = 0L,
        length: Int = DEFAULT_CHUNK_BYTES,
        version: JsonElement? = null,
    ): FileChunkDto {
        val el = rpc.callRaw(
            profile,
            "file.download",
            buildJsonObject {
                put("workspace_id", workspaceId)
                put("path", path.trim('/'))
                put("offset", offset.coerceAtLeast(0L))
                put("length", length.coerceIn(1024, 524_288))
                if (version != null) put("version", version)
            },
        )
        val obj = el as? JsonObject ?: error("文件内容响应格式无效")
        val b64 = obj["data"]?.jsonPrimitive?.contentOrNull.orEmpty()
        val respOffset = obj["offset"]?.jsonPrimitive?.longOrNull ?: offset
        val respLen = obj["length"]?.jsonPrimitive?.intOrNull ?: 0
        val totalSize = obj["size"]?.jsonPrimitive?.longOrNull ?: (respOffset + respLen)
        val eof = obj["eof"]?.jsonPrimitive?.booleanOrNull ?: true
        val respVersion = obj["version"] ?: version
        val bytes = withContext(Dispatchers.Default) {
            if (b64.isEmpty()) ByteArray(0) else Base64.getDecoder().decode(b64)
        }
        val (decodedText, binary) = withContext(Dispatchers.Default) { decodeUtf8Bytes(bytes) }
        return FileChunkDto(
            text = decodedText,
            rawBytes = bytes,
            version = respVersion,
            isBinary = binary,
            offset = respOffset,
            length = bytes.size,
            size = totalSize,
            eof = eof,
        )
    }

    /** Decode accumulated raw UTF-8 byte stream safely across arbitrary chunk boundaries (AA2-0 P1-7). */
    fun decodeUtf8Bytes(bytes: ByteArray): Pair<String, Boolean> {
        if (bytes.isEmpty()) return "" to false
        val binary = isLikelyBinary(bytes)
        return if (binary) "" to true else String(bytes, Charsets.UTF_8) to false
    }

    /** CAS-protected quick text save via `file.download` version check + `file.upload.{begin,chunk,commit}` (Q4). */
    suspend fun saveFileCas(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
        path: String,
        content: String,
        expectedVersion: JsonElement? = null,
    ): Long {
        val cleanPath = path.trim('/')
        require(cleanPath.isNotEmpty() && !cleanPath.contains("..")) { "文件路径无效" }
        val bytes = content.toByteArray(Charsets.UTF_8)
        require(bytes.size <= MAX_QUICK_EDIT_BYTES) { "移动端快速编辑上限为 256 KB，请使用桌面端编辑大文件" }
        // Q4 CAS check: verify remote file version before overwriting if caller has a version token.
        if (expectedVersion != null) {
            rpc.callRaw(
                profile,
                "file.download",
                buildJsonObject {
                    put("workspace_id", workspaceId)
                    put("path", cleanPath)
                    put("offset", 0L)
                    put("length", 1)
                    put("version", expectedVersion)
                },
            )
        }
        val slash = cleanPath.lastIndexOf('/')
        val dir = if (slash >= 0) cleanPath.substring(0, slash) else ""
        val name = if (slash >= 0) cleanPath.substring(slash + 1) else cleanPath
        val beginEl = rpc.callRaw(
            profile,
            "file.upload.begin",
            buildJsonObject {
                put("workspace_id", workspaceId)
                put("path", dir)
                put("name", name)
                put("size", bytes.size)
                put("overwrite", true)
            },
        )
        val beginObj = beginEl as? JsonObject ?: error("上传会话创建失败")
        val uploadId = beginObj["upload_id"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
            ?: error("服务端未返回 upload_id")
        val chunkLimit = (beginObj["chunk_bytes"]?.jsonPrimitive?.intOrNull ?: 262_144).coerceIn(4096, 524_288)
        try {
            var offset = 0
            while (offset < bytes.size) {
                val end = (offset + chunkLimit).coerceAtMost(bytes.size)
                val slice = bytes.copyOfRange(offset, end)
                val b64 = withContext(Dispatchers.Default) { Base64.getEncoder().encodeToString(slice) }
                rpc.callRaw(
                    profile,
                    "file.upload.chunk",
                    buildJsonObject {
                        put("upload_id", uploadId)
                        put("offset", offset)
                        put("data", b64)
                    },
                )
                offset = end
            }
            val commitEl = rpc.callRaw(
                profile,
                "file.upload.commit",
                buildJsonObject { put("upload_id", uploadId) },
            )
            val commitObj = commitEl as? JsonObject
            return commitObj?.get("size")?.jsonPrimitive?.longOrNull ?: bytes.size.toLong()
        } catch (err: Throwable) {
            runCatching {
                rpc.callRaw(profile, "file.upload.abort", buildJsonObject { put("upload_id", uploadId) })
            }
            throw err
        }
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
