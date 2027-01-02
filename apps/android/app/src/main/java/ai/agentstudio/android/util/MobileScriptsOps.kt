package ai.agentstudio.android.util

import ai.agentstudio.android.data.AssistantHomeResponse
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.SessionSearchResponse
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.data.WorkspaceDto
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.TimeZone
import java.util.UUID

@Serializable
data class WorkspaceScriptDto(
    val id: String = "",
    val name: String = "",
    val command: String = "",
    val source: String = "",
    @SerialName("preview_port") val previewPort: Int? = null,
)

@Serializable
data class ScriptRunDto(
    @SerialName("run_id") val runId: String = "",
    @SerialName("workspace_id") val workspaceId: String = "",
    @SerialName("script_id") val scriptId: String = "",
    val name: String = "",
    val command: String = "",
    val state: String = "running",
    @SerialName("preview_port") val previewPort: Int? = null,
    @SerialName("detected_port") val detectedPort: Int? = null,
    @SerialName("exit_code") val exitCode: Int? = null,
    val output: String = "",
    val tail: String = "",
) {
    val previewOutput: String get() = output.ifBlank { tail }
}

@Serializable
data class WorkspaceScriptsResponse(
    @SerialName("workspace_id") val workspaceId: String = "",
    val scripts: List<WorkspaceScriptDto> = emptyList(),
    val runs: List<ScriptRunDto> = emptyList(),
)

/**
 * Mobile bridge for Workspace Scripts (`workspace.scripts.{list,run,stop}`) and
 * 1-tap "Send Terminal Output to Agent" with mandatory secret redaction.
 */
object MobileScriptsOps {
    suspend fun listScripts(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
    ): WorkspaceScriptsResponse = rpc.call(
        profile,
        "workspace.scripts.list",
        buildJsonObject { put("workspace_id", workspaceId) },
        WorkspaceScriptsResponse.serializer(),
    )

    suspend fun runScript(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
        script: WorkspaceScriptDto,
    ) {
        rpc.callRaw(
            profile,
            "workspace.scripts.run",
            buildJsonObject {
                put("workspace_id", workspaceId)
                if (script.id.isNotBlank()) put("script_id", script.id)
                put("name", script.name.ifBlank { script.id })
                put("command", script.command)
                if (script.previewPort != null) put("preview_port", script.previewPort)
            },
        )
    }

    suspend fun stopScript(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        runId: String,
    ) {
        rpc.callRaw(
            profile,
            "workspace.scripts.stop",
            buildJsonObject { put("run_id", runId) },
        )
    }

    suspend fun sendTerminalTailToAgent(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspace: WorkspaceDto,
        rawTerminalOutput: String,
    ): Pair<String, String> {
        val redacted = MobileWireOps.redactMultilineSecrets(rawTerminalOutput.takeLast(2400).trim(), 2400)
        require(redacted.isNotBlank()) { "终端暂无可发送的输出内容" }

        val sessions = runCatching {
            rpc.call(
                profile,
                "session.search",
                buildJsonObject { put("workspace_id", workspace.workspaceId); put("limit", 5) },
                SessionSearchResponse.serializer(),
            ).sessions
        }.getOrDefault(emptyList())

        val targetSession = sessions.firstOrNull { it.sessionId.isNotBlank() }
        val (sessionId, title) = if (targetSession != null) {
            targetSession.sessionId to targetSession.title.ifBlank { workspace.name }
        } else {
            val home = rpc.call(profile, "assistant.home.open", deserializer = AssistantHomeResponse.serializer())
            val sid = home.sessionId?.takeIf { it.isNotBlank() } ?: error("未找到工作区会话且无法打开 Muse 助手")
            sid to "Muse 个人助手"
        }

        val prompt = buildString {
            appendLine("请帮我分析工作区「${workspace.name}」的终端输出并定位/修复问题：")
            appendLine()
            appendLine("```text")
            appendLine(redacted)
            append("```")
        }

        rpc.callRaw(
            profile,
            "session.chat.send",
            buildJsonObject {
                put("session_id", sessionId)
                put("text", prompt)
                put("mode", "queue")
                put("request_id", "term-${UUID.randomUUID()}")
                put("client_time_zone", TimeZone.getDefault().id)
            },
        )
        return sessionId to title
    }
}
