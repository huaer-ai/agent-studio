package ai.agentstudio.android.data

import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.TimeZone

data class InboxSnapshot(
    val pendingApprovalRuns: List<AgentRunDto> = emptyList(),
    val triageItems: List<TriageItemDto> = emptyList(),
    val checkpoints: List<CheckpointDto> = emptyList(),
)

data class WorkspacesSnapshot(
    val hosts: List<HostDto> = emptyList(),
    val workspaces: List<WorkspaceDto> = emptyList(),
    val runs: List<AgentRunDto> = emptyList(),
    val workflows: List<WorkflowRunDto> = emptyList(),
)

data class AssistantSnapshot(
    val homeSessionId: String? = null,
    val schedules: List<AssistantScheduleDto> = emptyList(),
    val memories: List<MemoryItemDto> = emptyList(),
    val patrol: PatrolStatusDto? = null,
    val recentSessions: List<SessionSummaryDto> = emptyList(),
)

/**
 * High-level repository mapping every Agent Studio mobile screen to real `/agent-studio-rpc/<method>` endpoints.
 */
class StudioRepository(val rpc: StudioRpcClient) {
    suspend fun verifyConnection(profile: ConsoleProfile): List<HostDto> {
        rpc.authenticate(profile)
        return rpc.call(profile, "host.list", deserializer = ListSerializer(HostDto.serializer()))
    }

    suspend fun loadInbox(profile: ConsoleProfile): InboxSnapshot = coroutineScope {
        val runsDef = async {
            runCatching { rpc.call(profile, "agent.list", deserializer = AgentListResponse.serializer()).runs }.getOrDefault(emptyList())
        }
        val triageDef = async {
            runCatching {
                rpc.call(
                    profile,
                    "triage.list",
                    buildJsonObject { put("state", "open"); put("limit", 30) },
                    TriageListResponse.serializer(),
                ).items
            }.getOrDefault(emptyList())
        }
        val cpDef = async {
            runCatching {
                rpc.call(
                    profile,
                    "checkpoint.list",
                    buildJsonObject { put("state", "sleeping_awaiting_human"); put("limit", 20) },
                    CheckpointListResponse.serializer(),
                ).checkpoints
            }.getOrDefault(emptyList())
        }
        val approvals = runsDef.await().filter { !it.pendingApprovalId.isNullOrBlank() && it.state == "running" }
        InboxSnapshot(approvals, triageDef.await(), cpDef.await())
    }

    suspend fun decideApproval(
        profile: ConsoleProfile,
        runId: String,
        approvalId: String,
        decision: String,
    ) {
        val opId = ApprovalOpId.forApproval(runId, approvalId, decision)
        rpc.callRaw(
            profile,
            "agent.control",
            buildJsonObject {
                put("op_id", opId)
                put("run_id", runId)
                put("command", "approve")
                put("approval_id", approvalId)
                put("decision", decision)
            },
        )
    }

    suspend fun interruptRun(profile: ConsoleProfile, runId: String) {
        rpc.callRaw(
            profile,
            "agent.control",
            buildJsonObject {
                put("op_id", ApprovalOpId.forApproval(runId, "interrupt", "stop"))
                put("run_id", runId)
                put("command", "interrupt")
            },
        )
    }

    suspend fun resolveTriage(profile: ConsoleProfile, triageId: String, resolution: String) {
        rpc.callRaw(
            profile,
            "triage.resolve",
            buildJsonObject { put("triage_id", triageId); put("resolution", resolution) },
        )
    }

    suspend fun actCheckpoint(profile: ConsoleProfile, checkpointId: String, resume: Boolean) {
        rpc.callRaw(
            profile,
            if (resume) "checkpoint.resume" else "checkpoint.cancel",
            buildJsonObject { put("checkpoint_id", checkpointId) },
        )
    }

    suspend fun loadProjects(profile: ConsoleProfile): List<ProjectDto> =
        rpc.call(profile, "project.list", deserializer = ProjectListResponse.serializer()).projects

    suspend fun loadTasks(profile: ConsoleProfile, includeClosed: Boolean = true): List<WorkTaskDto> =
        rpc.call(
            profile,
            "task.list",
            buildJsonObject { put("include_closed", includeClosed); put("limit", 150) },
            TaskListResponse.serializer(),
        ).tasks

    suspend fun createTask(
        profile: ConsoleProfile,
        title: String,
        status: String = "todo",
        priority: String = "normal",
        projectId: String? = null,
        environmentId: String? = null,
        notes: String? = null,
    ) {
        rpc.callRaw(
            profile,
            "task.create",
            buildJsonObject {
                put("title", title)
                put("status", status)
                put("priority", priority)
                if (!projectId.isNullOrBlank()) put("project_id", projectId)
                if (!environmentId.isNullOrBlank()) put("environment_id", environmentId)
                if (!notes.isNullOrBlank()) put("notes", notes)
            },
        )
    }

    suspend fun updateTask(
        profile: ConsoleProfile,
        taskId: String,
        status: String? = null,
        priority: String? = null,
        sessionId: String? = null,
        progressNote: String? = null,
    ) {
        rpc.callRaw(
            profile,
            "task.update",
            buildJsonObject {
                put("task_id", taskId)
                if (status != null) put("status", status)
                if (priority != null) put("priority", priority)
                if (sessionId != null) put("session_id", sessionId)
                if (progressNote != null) put("progress_note", progressNote)
            },
        )
    }

    suspend fun removeTask(profile: ConsoleProfile, taskId: String) {
        rpc.callRaw(profile, "task.remove", buildJsonObject { put("task_id", taskId) })
    }

    suspend fun loadAssistant(profile: ConsoleProfile): AssistantSnapshot = coroutineScope {
        val homeDef = async {
            runCatching { rpc.call(profile, "assistant.home.open", deserializer = AssistantHomeResponse.serializer()) }.getOrNull()
        }
        val schedDef = async {
            runCatching { rpc.call(profile, "assistant.schedule.list", deserializer = AssistantScheduleListResponse.serializer()).schedules }.getOrDefault(emptyList())
        }
        val memDef = async {
            runCatching { rpc.call(profile, "memory.list", buildJsonObject { put("limit", 40) }, MemoryListResponse.serializer()).allItems }.getOrDefault(emptyList())
        }
        val patrolDef = async {
            runCatching { rpc.call(profile, "assistant.patrol.status", deserializer = PatrolStatusResponse.serializer()).patrol }.getOrNull()
        }
        val sessDef = async {
            runCatching { rpc.call(profile, "session.search", buildJsonObject { put("limit", 25) }, SessionSearchResponse.serializer()).sessions }.getOrDefault(emptyList())
        }
        AssistantSnapshot(
            homeSessionId = homeDef.await()?.sessionId,
            schedules = schedDef.await(),
            memories = memDef.await(),
            patrol = patrolDef.await(),
            recentSessions = sessDef.await(),
        )
    }

    suspend fun saveSoulOrMemory(
        profile: ConsoleProfile,
        key: String,
        value: String,
        category: String = "fact",
    ) {
        rpc.callRaw(
            profile,
            "memory.put",
            buildJsonObject {
                put("scope", "global")
                put("category", category)
                put("key", key)
                put("value", value)
            },
        )
    }

    suspend fun togglePatrol(profile: ConsoleProfile, enabled: Boolean, intervalMinutes: Int = 15) {
        rpc.callRaw(
            profile,
            "assistant.patrol.set",
            buildJsonObject { put("enabled", enabled); put("interval_minutes", intervalMinutes) },
        )
    }

    suspend fun createSchedule(profile: ConsoleProfile, title: String, prompt: String, everyMinutes: Int) {
        rpc.callRaw(
            profile,
            "assistant.schedule.create",
            buildJsonObject {
                put("title", title)
                put("prompt", prompt)
                put("kind", "interval")
                put("every_minutes", everyMinutes)
            },
        )
    }

    suspend fun toggleSchedule(profile: ConsoleProfile, id: String, enabled: Boolean) {
        rpc.callRaw(
            profile,
            "assistant.schedule.update",
            buildJsonObject { put("id", id); put("enabled", enabled) },
        )
    }

    suspend fun loadChatHistory(profile: ConsoleProfile, sessionId: String, beforeSeq: Int? = null): ChatHistoryResponse =
        rpc.call(
            profile,
            "session.chat.history",
            buildJsonObject {
                put("session_id", sessionId)
                put("max_messages", 40)
                if (beforeSeq != null) put("before_seq", beforeSeq)
            },
            ChatHistoryResponse.serializer(),
        )

    suspend fun sendChatPrompt(
        profile: ConsoleProfile,
        sessionId: String,
        text: String,
        images: List<ChatImageUpload> = emptyList(),
        mode: String = "queue",
    ) {
        val imgArray = JsonArray(
            images.map { img ->
                buildJsonObject {
                    put("media_type", img.mediaType)
                    put("data_base64", img.dataBase64)
                    put("name", img.name)
                }
            },
        )
        rpc.callRaw(
            profile,
            "session.chat.send",
            buildJsonObject {
                put("session_id", sessionId)
                if (text.isNotBlank()) put("text", text)
                if (images.isNotEmpty()) put("images", imgArray)
                put("mode", mode)
                put("client_time_zone", TimeZone.getDefault().id)
            },
        )
    }

    suspend fun cancelChatTurn(profile: ConsoleProfile, sessionId: String) {
        rpc.callRaw(profile, "session.chat.cancel", buildJsonObject { put("session_id", sessionId) })
    }

    suspend fun loadWorkspaces(profile: ConsoleProfile): WorkspacesSnapshot = coroutineScope {
        val hostsDef = async { runCatching { rpc.call(profile, "host.list", deserializer = ListSerializer(HostDto.serializer())) }.getOrDefault(emptyList()) }
        val wsDef = async { runCatching { rpc.call(profile, "workspace.list", buildJsonObject { put("include_failed", true) }, ListSerializer(WorkspaceDto.serializer())) }.getOrDefault(emptyList()) }
        val runsDef = async { runCatching { rpc.call(profile, "agent.list", deserializer = AgentListResponse.serializer()).runs }.getOrDefault(emptyList()) }
        val wfDef = async { runCatching { rpc.call(profile, "workflow.list", buildJsonObject { put("limit", 25) }, WorkflowListResponse.serializer()).workflows }.getOrDefault(emptyList()) }
        WorkspacesSnapshot(hostsDef.await(), wsDef.await(), runsDef.await(), wfDef.await())
    }

    suspend fun loadGitStatus(profile: ConsoleProfile, workspaceId: String): GitStatusResponse =
        rpc.call(profile, "git.status", buildJsonObject { put("workspace_id", workspaceId) }, GitStatusResponse.serializer())

    suspend fun loadGitDiff(profile: ConsoleProfile, workspaceId: String, filePath: String, staged: Boolean = false, untracked: Boolean = false): GitDiffResponse =
        rpc.call(
            profile,
            "git.diff",
            buildJsonObject {
                put("workspace_id", workspaceId)
                put("path", filePath)
                put("staged", staged)
                put("untracked", untracked)
            },
            GitDiffResponse.serializer(),
        )

    suspend fun listTerminals(profile: ConsoleProfile, workspaceId: String): List<TerminalSessionDto> =
        rpc.call(profile, "terminal.list", buildJsonObject { put("workspace_id", workspaceId) }, TerminalListResponse.serializer()).terminals

    suspend fun openTerminal(profile: ConsoleProfile, workspaceId: String): JsonElement =
        rpc.callRaw(profile, "terminal.open", buildJsonObject { put("workspace_id", workspaceId); put("cols", 96); put("rows", 28) })

    suspend fun readTerminal(profile: ConsoleProfile, termId: String, afterSeq: Int = 0): TerminalReadResponse =
        rpc.call(profile, "terminal.read", buildJsonObject { put("term_id", termId); put("after_seq", afterSeq) }, TerminalReadResponse.serializer())

    suspend fun writeTerminal(profile: ConsoleProfile, termId: String, data: String) {
        rpc.callRaw(profile, "terminal.write", buildJsonObject { put("term_id", termId); put("data", data) })
    }

    suspend fun signalTerminal(profile: ConsoleProfile, termId: String, signalName: String = "SIGINT") {
        rpc.callRaw(profile, "terminal.signal", buildJsonObject { put("term_id", termId); put("signal", signalName) })
    }

    suspend fun listPreviews(profile: ConsoleProfile, workspaceId: String): List<PreviewSessionDto> =
        rpc.call(profile, "preview.list", buildJsonObject { put("workspace_id", workspaceId) }, PreviewListResponse.serializer()).previews

    suspend fun openPreview(profile: ConsoleProfile, workspaceId: String, port: Int): JsonElement =
        rpc.callRaw(profile, "preview.open", buildJsonObject { put("workspace_id", workspaceId); put("port", port) })

    suspend fun closePreview(profile: ConsoleProfile, previewId: String) {
        rpc.callRaw(profile, "preview.close", buildJsonObject { put("preview_id", previewId) })
    }
}
