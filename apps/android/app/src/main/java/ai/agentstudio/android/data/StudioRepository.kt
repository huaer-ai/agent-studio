package ai.agentstudio.android.data

import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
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
 * Canonical single-source-of-truth repository mapping every Agent Studio mobile screen
 * to live `/agent-studio-rpc/<method>` schemas (Q23 `android_api` branch module).
 */
class StudioRepository(val rpc: StudioRpcClient) {
    suspend fun verifyConnection(profile: ConsoleProfile): List<HostDto> {
        rpc.authenticate(profile)
        return parseList(rpc.callRaw(profile, "host.list"), "hosts", HostDto.serializer())
    }

    suspend fun loadInbox(profile: ConsoleProfile): InboxSnapshot = coroutineScope {
        val runsDef = async { runCatching { parseAgentRuns(rpc.callRaw(profile, "agent.list")) } }
        val triageDef = async {
            runCatching {
                rpc.call(profile, "triage.list", buildJsonObject { put("state", "open"); put("limit", 30) }, TriageListResponse.serializer()).items
            }
        }
        val cpDef = async {
            runCatching {
                rpc.call(profile, "checkpoint.list", buildJsonObject { put("state", "sleeping_awaiting_human"); put("limit", 20) }, CheckpointListResponse.serializer()).checkpoints
            }
        }
        val runsRes = runsDef.await()
        val triageRes = triageDef.await()
        val cpRes = cpDef.await()
        if (runsRes.isFailure && triageRes.isFailure && cpRes.isFailure) {
            throw runsRes.exceptionOrNull() ?: triageRes.exceptionOrNull() ?: cpRes.exceptionOrNull()!!
        }
        val approvals = runsRes.getOrDefault(emptyList()).filter { !it.pendingApprovalId.isNullOrBlank() && it.state == "running" }
        InboxSnapshot(approvals, triageRes.getOrDefault(emptyList()), cpRes.getOrDefault(emptyList()))
    }

    suspend fun decideApproval(profile: ConsoleProfile, runId: String, approvalId: String, decision: String) {
        val normalized = normalizeApprovalDecision(decision)
        val opId = ApprovalOpId.forApproval(runId, approvalId, normalized)
        rpc.callRaw(
            profile,
            "agent.control",
            buildJsonObject {
                put("op_id", opId); put("run_id", runId); put("command", "approve")
                put("approval_id", approvalId); put("decision", normalized)
            },
        )
    }

    suspend fun interruptRun(profile: ConsoleProfile, runId: String) {
        rpc.callRaw(
            profile,
            "agent.control",
            buildJsonObject {
                put("op_id", ApprovalOpId.forApproval(runId, "interrupt", "stop"))
                put("run_id", runId); put("command", "interrupt")
            },
        )
    }

    suspend fun resolveTriage(profile: ConsoleProfile, triageId: String, resolution: String) {
        val state = if (resolution.trim().lowercase() == "promoted") "promoted" else "dismissed"
        rpc.callRaw(profile, "triage.resolve", buildJsonObject { put("triage_id", triageId); put("state", state) })
    }

    suspend fun promoteTriage(profile: ConsoleProfile, triageId: String, mode: String = "assistant"): TriagePromoteResult {
        val el = rpc.callRaw(profile, "triage.promote", buildJsonObject { put("triage_id", triageId); put("mode", mode) })
        val obj = el as? JsonObject ?: return TriagePromoteResult(promoted = true, mode = mode)
        val promotedRef = obj["promoted_ref"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
        val sessionId = obj["session_id"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
            ?: promotedRef?.takeIf { !it.startsWith("wfr") && !it.startsWith("wf") }
        val workflowRunId = obj["workflow_run_id"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
            ?: promotedRef?.takeIf { it.startsWith("wfr") || it.startsWith("wf") }
        return TriagePromoteResult(
            promoted = obj["promoted"]?.jsonPrimitive?.booleanOrNull ?: true,
            mode = obj["mode"]?.jsonPrimitive?.contentOrNull ?: mode,
            sessionId = sessionId,
            workflowRunId = workflowRunId,
            needsAssistantSession = obj["needs_assistant_session"]?.jsonPrimitive?.booleanOrNull == true,
            message = obj["message"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        )
    }

    suspend fun actCheckpoint(profile: ConsoleProfile, checkpointId: String, resume: Boolean, allowHeadDrift: Boolean = false) {
        rpc.callRaw(
            profile,
            if (resume) "checkpoint.resume" else "checkpoint.cancel",
            buildJsonObject {
                put("checkpoint_id", checkpointId)
                if (resume && allowHeadDrift) put("allow_head_drift", true)
            },
        )
    }

    suspend fun loadProjects(profile: ConsoleProfile): List<ProjectDto> =
        rpc.call(profile, "project.list", deserializer = ProjectListResponse.serializer()).projects

    suspend fun loadTasks(profile: ConsoleProfile, includeClosed: Boolean = true): List<WorkTaskDto> =
        rpc.call(profile, "task.list", buildJsonObject { put("include_closed", includeClosed); put("limit", 150) }, TaskListResponse.serializer()).tasks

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
                put("title", title); put("status", status); put("priority", priority)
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
        val homeDef = async { runCatching { rpc.call(profile, "assistant.home.open", deserializer = AssistantHomeResponse.serializer()) } }
        val schedDef = async { runCatching { parseSchedules(rpc.callRaw(profile, "assistant.schedule.list")) } }
        val memDef = async { runCatching { parseMemories(rpc.callRaw(profile, "memory.list", buildJsonObject { put("limit", 40) })) } }
        val patrolDef = async { runCatching { rpc.call(profile, "assistant.patrol.status", deserializer = PatrolStatusResponse.serializer()).patrol } }
        val sessDef = async { runCatching { rpc.call(profile, "session.search", buildJsonObject { put("limit", 25) }, SessionSearchResponse.serializer()).sessions } }
        val homeRes = homeDef.await()
        val schedRes = schedDef.await()
        val memRes = memDef.await()
        val patrolRes = patrolDef.await()
        val sessRes = sessDef.await()
        if (homeRes.isFailure && schedRes.isFailure && memRes.isFailure && sessRes.isFailure) {
            throw homeRes.exceptionOrNull() ?: memRes.exceptionOrNull() ?: schedRes.exceptionOrNull() ?: sessRes.exceptionOrNull()!!
        }
        AssistantSnapshot(
            homeSessionId = homeRes.getOrNull()?.sessionId,
            schedules = schedRes.getOrDefault(emptyList()),
            memories = memRes.getOrDefault(emptyList()),
            patrol = patrolRes.getOrNull(),
            recentSessions = sessRes.getOrDefault(emptyList()),
        )
    }

    suspend fun saveSoulOrMemory(profile: ConsoleProfile, key: String, value: String, category: String = "fact") {
        rpc.callRaw(profile, "memory.put", buildJsonObject { put("scope", "global"); put("category", category); put("key", key); put("value", value) })
    }

    suspend fun togglePatrol(profile: ConsoleProfile, enabled: Boolean, intervalMinutes: Int = 15) {
        rpc.callRaw(profile, "assistant.patrol.set", buildJsonObject { put("enabled", enabled); put("interval_minutes", intervalMinutes) })
    }

    suspend fun createSchedule(profile: ConsoleProfile, title: String, prompt: String, everyMinutes: Int) {
        rpc.callRaw(
            profile,
            "assistant.schedule.create",
            buildJsonObject { put("title", title); put("prompt", prompt); put("kind", "every"); put("interval_minutes", everyMinutes.coerceIn(5, 10080)) },
        )
    }

    suspend fun toggleSchedule(profile: ConsoleProfile, id: String, enabled: Boolean) {
        rpc.callRaw(profile, "assistant.schedule.update", buildJsonObject { put("schedule_id", id); put("active", enabled) })
    }

    suspend fun loadChatHistory(profile: ConsoleProfile, sessionId: String, beforeSeq: Int? = null): ChatHistoryResponse =
        rpc.call(
            profile,
            "session.chat.history",
            buildJsonObject { put("session_id", sessionId); put("max_messages", 40); if (beforeSeq != null) put("before_seq", beforeSeq) },
            ChatHistoryResponse.serializer(),
        )

    suspend fun sendChatPrompt(
        profile: ConsoleProfile,
        sessionId: String,
        text: String,
        images: List<ChatImageUpload> = emptyList(),
        mode: String = "queue",
        requestId: String? = null,
    ) {
        val imgArray = JsonArray(images.map { img -> buildJsonObject { put("media_type", img.mediaType); put("data_base64", img.dataBase64); put("name", img.name) } })
        rpc.callRaw(
            profile,
            "session.chat.send",
            buildJsonObject {
                put("session_id", sessionId)
                if (text.isNotBlank()) put("text", text)
                if (images.isNotEmpty()) put("images", imgArray)
                put("mode", mode)
                if (!requestId.isNullOrBlank()) put("request_id", requestId)
                put("client_time_zone", TimeZone.getDefault().id)
            },
        )
    }

    suspend fun cancelChatTurn(profile: ConsoleProfile, sessionId: String) {
        rpc.callRaw(profile, "session.chat.cancel", buildJsonObject { put("session_id", sessionId) })
    }

    suspend fun loadWorkspaces(profile: ConsoleProfile): WorkspacesSnapshot = coroutineScope {
        val hostsDef = async { runCatching { parseList(rpc.callRaw(profile, "host.list"), "hosts", HostDto.serializer()) } }
        val wsDef = async { runCatching { parseList(rpc.callRaw(profile, "workspace.list", buildJsonObject { put("include_failed", true) }), "workspaces", WorkspaceDto.serializer()) } }
        val runsDef = async { runCatching { parseAgentRuns(rpc.callRaw(profile, "agent.list")) } }
        val wfDef = async {
            runCatching {
                val el = rpc.callRaw(profile, "workflow.list", buildJsonObject { put("limit", 25) })
                parseList(el, "runs", WorkflowRunDto.serializer()).ifEmpty { parseList(el, "workflows", WorkflowRunDto.serializer()) }
            }
        }
        val hostsRes = hostsDef.await()
        val wsRes = wsDef.await()
        val runsRes = runsDef.await()
        val wfRes = wfDef.await()
        if (hostsRes.isFailure && wsRes.isFailure && runsRes.isFailure) {
            throw wsRes.exceptionOrNull() ?: hostsRes.exceptionOrNull() ?: runsRes.exceptionOrNull()!!
        }
        WorkspacesSnapshot(hostsRes.getOrDefault(emptyList()), wsRes.getOrDefault(emptyList()), runsRes.getOrDefault(emptyList()), wfRes.getOrDefault(emptyList()))
    }

    suspend fun reconnectWorkspace(profile: ConsoleProfile, workspaceId: String) {
        rpc.callRaw(profile, "workspace.reconnect", buildJsonObject { put("workspace_id", workspaceId) })
    }

    suspend fun loadRunReplay(profile: ConsoleProfile, runId: String): List<RunReplayEntry> {
        val el = rpc.callRaw(profile, "agent.replay", buildJsonObject { put("run_id", runId); put("limit", 80) })
        val obj = el as? JsonObject ?: return emptyList()
        val arr = (obj["events"] as? JsonArray) ?: (obj["items"] as? JsonArray) ?: return emptyList()
        return arr.mapNotNull { item ->
            val ev = item as? JsonObject ?: return@mapNotNull null
            val kind = ev["kind"]?.jsonPrimitive?.contentOrNull.orEmpty()
            val seq = ev["seq"]?.jsonPrimitive?.contentOrNull?.toIntOrNull() ?: 0
            val dataObj = ev["data"] as? JsonObject
            val rawText = dataObj?.get("text")?.jsonPrimitive?.contentOrNull
                ?: dataObj?.get("delta")?.jsonPrimitive?.contentOrNull
                ?: dataObj?.get("message")?.jsonPrimitive?.contentOrNull
                ?: dataObj?.get("summary")?.jsonPrimitive?.contentOrNull
                ?: dataObj?.get("tool")?.jsonPrimitive?.contentOrNull
                ?: dataObj?.get("error")?.jsonPrimitive?.contentOrNull
                ?: ev["summary"]?.jsonPrimitive?.contentOrNull ?: dataObj?.toString() ?: ""
            if (kind.isBlank() && rawText.isBlank()) return@mapNotNull null
            RunReplayEntry(seq = seq, kind = kind.ifBlank { "event" }, text = ApprovalOpId.redactForNotification(rawText, 320))
        }
    }

    suspend fun loadGitStatus(profile: ConsoleProfile, workspaceId: String): GitStatusResponse =
        parseGitStatus(rpc.callRaw(profile, "git.status", buildJsonObject { put("workspace_id", workspaceId) }))

    suspend fun loadGitDiff(profile: ConsoleProfile, workspaceId: String, filePath: String, staged: Boolean = false, untracked: Boolean = false): GitDiffResponse =
        parseGitDiff(
            rpc.callRaw(profile, "git.diff", buildJsonObject { put("workspace_id", workspaceId); put("path", filePath); put("staged", staged); put("untracked", untracked) }),
            filePath,
        )

    suspend fun listTerminals(profile: ConsoleProfile, workspaceId: String): List<TerminalSessionDto> =
        rpc.call(profile, "terminal.list", buildJsonObject { put("workspace_id", workspaceId) }, TerminalListResponse.serializer()).terminals

    suspend fun openTerminal(profile: ConsoleProfile, workspaceId: String): JsonElement =
        rpc.callRaw(profile, "terminal.open", buildJsonObject { put("workspace_id", workspaceId); put("cols", 96); put("rows", 28) })

    suspend fun readTerminal(profile: ConsoleProfile, termId: String, afterSeq: Int = 0): TerminalReadResponse =
        parseTerminalRead(rpc.callRaw(profile, "terminal.read", buildJsonObject { put("term_id", termId); put("after_seq", afterSeq) }), termId, afterSeq)

    suspend fun writeTerminal(profile: ConsoleProfile, termId: String, data: String) {
        rpc.callRaw(profile, "terminal.write", buildJsonObject { put("term_id", termId); put("data", data) })
    }

    suspend fun signalTerminal(profile: ConsoleProfile, termId: String, signalName: String = "SIGINT") {
        rpc.callRaw(profile, "terminal.signal", buildJsonObject { put("term_id", termId); put("signal", signalName) })
    }

    suspend fun listPreviews(profile: ConsoleProfile, workspaceId: String): List<PreviewSessionDto> =
        parseList(rpc.callRaw(profile, "preview.list", buildJsonObject { put("workspace_id", workspaceId) }), "previews", PreviewSessionDto.serializer())

    suspend fun openPreview(profile: ConsoleProfile, workspaceId: String, port: Int): JsonElement =
        rpc.callRaw(profile, "preview.open", buildJsonObject { put("workspace_id", workspaceId); put("port", port) })

    suspend fun closePreview(profile: ConsoleProfile, previewId: String) {
        rpc.callRaw(profile, "preview.close", buildJsonObject { put("preview_id", previewId) })
    }

    private fun <T> parseList(el: JsonElement, key: String, serializer: DeserializationStrategy<T>): List<T> {
        val arr = when (el) {
            is JsonArray -> el
            is JsonObject -> (el[key] as? JsonArray) ?: return emptyList()
            else -> return emptyList()
        }
        return arr.mapNotNull { runCatching { rpc.json.decodeFromJsonElement(serializer, it) }.getOrNull() }
    }

    private fun parseAgentRuns(el: JsonElement): List<AgentRunDto> {
        val arr = (el as? JsonArray) ?: ((el as? JsonObject)?.get("runs") as? JsonArray) ?: return emptyList()
        return arr.mapNotNull { item ->
            val obj = item as? JsonObject ?: return@mapNotNull null
            val base = runCatching { rpc.json.decodeFromJsonElement(AgentRunDto.serializer(), obj) }.getOrNull() ?: return@mapNotNull null
            val paObj = obj["pending_approval"] as? JsonObject ?: return@mapNotNull base
            val toolName = paObj["tool_name"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
                ?: paObj["tool"]?.jsonPrimitive?.contentOrNull?.ifBlank { null } ?: base.pendingApproval?.tool
            val summary = paObj["summary"]?.jsonPrimitive?.contentOrNull?.ifBlank { null } ?: base.pendingApproval?.summary
            val detail = paObj["detail_text"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
                ?: paObj["command"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
                ?: paObj["file_path"]?.jsonPrimitive?.contentOrNull?.ifBlank { null } ?: base.pendingApproval?.command
            base.copy(pendingApproval = PendingApprovalDto(paObj["approval_id"]?.jsonPrimitive?.contentOrNull ?: base.pendingApprovalId, toolName, summary, detail))
        }
    }

    private fun parseMemories(el: JsonElement): List<MemoryItemDto> {
        val obj = el as? JsonObject ?: return emptyList()
        val arr = (obj["entries"] as? JsonArray) ?: (obj["items"] as? JsonArray) ?: (obj["memories"] as? JsonArray) ?: return emptyList()
        return arr.mapNotNull { runCatching { rpc.json.decodeFromJsonElement(MemoryItemDto.serializer(), it) }.getOrNull() }
    }

    private fun parseSchedules(el: JsonElement): List<AssistantScheduleDto> {
        val arr = (el as? JsonObject)?.get("schedules") as? JsonArray ?: return emptyList()
        return arr.mapIndexedNotNull { idx, item ->
            val s = item as? JsonObject ?: return@mapIndexedNotNull null
            val id = s["schedule_id"]?.jsonPrimitive?.contentOrNull?.ifBlank { null } ?: s["id"]?.jsonPrimitive?.contentOrNull?.ifBlank { null } ?: "sched-$idx"
            val active = s["active"]?.jsonPrimitive?.booleanOrNull ?: s["enabled"]?.jsonPrimitive?.booleanOrNull ?: (s["status"]?.jsonPrimitive?.contentOrNull == "active")
            AssistantScheduleDto(
                id = id, title = s["title"]?.jsonPrimitive?.contentOrNull.orEmpty(), prompt = s["prompt"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                enabled = active, scheduleLabel = s["schedule_label"]?.jsonPrimitive?.contentOrNull, nextRunAt = s["next_run_at"]?.jsonPrimitive?.contentOrNull,
            )
        }
    }

    private fun parseGitStatus(el: JsonElement): GitStatusResponse {
        val obj = el as? JsonObject ?: return GitStatusResponse()
        val branchEl = obj["branch"]
        val branchName = if (branchEl is JsonObject) {
            val head = branchEl["head"]?.jsonPrimitive?.contentOrNull.orEmpty()
            val oid = branchEl["oid"]?.jsonPrimitive?.contentOrNull.orEmpty()
            if (head.isNotBlank() && head != "(detached)") head else oid.take(8).ifBlank { "(detached)" }
        } else {
            branchEl?.jsonPrimitive?.contentOrNull.orEmpty()
        }
        val rawList = (obj["entries"] as? JsonArray) ?: (obj["files"] as? JsonArray) ?: JsonArray(emptyList())
        val out = ArrayList<GitStatusFileDto>()
        for (item in rawList) {
            val f = item as? JsonObject ?: continue
            val path = f["path"]?.jsonPrimitive?.contentOrNull.orEmpty()
            if (path.isBlank()) continue
            val kind = f["kind"]?.jsonPrimitive?.contentOrNull.orEmpty()
            val untracked = (f["untracked"]?.jsonPrimitive?.booleanOrNull == true) || kind == "untracked"
            val staged = f["staged"]?.jsonPrimitive?.booleanOrNull == true
            val unstaged = f["unstaged"]?.jsonPrimitive?.booleanOrNull ?: !staged
            val code = f["status"]?.jsonPrimitive?.contentOrNull?.ifBlank { null } ?: when (kind) {
                "added" -> "A"; "deleted" -> "D"; "renamed" -> "R"; "copied" -> "C"; "conflicted" -> "U"; "untracked" -> "?"; else -> "M"
            }
            if (staged && unstaged && !untracked) {
                out += GitStatusFileDto(path = path, status = code, staged = true, untracked = false)
                out += GitStatusFileDto(path = path, status = code, staged = false, untracked = false)
            } else {
                out += GitStatusFileDto(path = path, status = code, staged = staged, untracked = untracked)
            }
        }
        return GitStatusResponse(branch = branchName, files = out, entries = out)
    }

    private fun parseGitDiff(el: JsonElement, fallbackPath: String): GitDiffResponse {
        val obj = el as? JsonObject ?: return GitDiffResponse(path = fallbackPath)
        val path = obj["path"]?.jsonPrimitive?.contentOrNull?.ifBlank { null } ?: fallbackPath
        val body = obj["text"]?.jsonPrimitive?.contentOrNull ?: obj["diff"]?.jsonPrimitive?.contentOrNull ?: obj["patch"]?.jsonPrimitive?.contentOrNull ?: ""
        return GitDiffResponse(path = path, diff = body, patch = body)
    }

    private fun parseTerminalRead(el: JsonElement, termId: String, prevSeq: Int): TerminalReadResponse {
        val obj = el as? JsonObject ?: return TerminalReadResponse(termId = termId, seq = prevSeq)
        val chunks = obj["chunks"] as? JsonArray
        val termObj = obj["terminal"] as? JsonObject
        val state = termObj?.get("state")?.jsonPrimitive?.contentOrNull.orEmpty()
        val reset = obj["reset"]?.jsonPrimitive?.booleanOrNull == true
        if (chunks != null) {
            val sb = StringBuilder()
            var maxSeq = prevSeq
            for (c in chunks) {
                val cObj = c as? JsonObject ?: continue
                cObj["data"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotEmpty() }?.let { sb.append(it) }
                val s = cObj["seq"]?.jsonPrimitive?.intOrNull ?: 0
                if (s > maxSeq) maxSeq = s
            }
            val termLastSeq = termObj?.get("last_seq")?.jsonPrimitive?.intOrNull ?: 0
            if (termLastSeq > maxSeq) maxSeq = termLastSeq
            return TerminalReadResponse(termId = termId, output = sb.toString(), seq = maxSeq, closed = state == "exited" || state == "closed", reset = reset)
        }
        val flatText = obj["output"]?.jsonPrimitive?.contentOrNull ?: obj["text"]?.jsonPrimitive?.contentOrNull ?: ""
        val seq = obj["seq"]?.jsonPrimitive?.intOrNull ?: prevSeq
        return TerminalReadResponse(termId = termId, output = flatText, seq = maxOf(prevSeq, seq), closed = obj["closed"]?.jsonPrimitive?.booleanOrNull == true, reset = reset)
    }

    companion object {
        /** Server `agent.control` strictly accepts `"allow"` or `"deny"`. */
        fun normalizeApprovalDecision(raw: String): String = when (raw.trim().lowercase()) {
            "allow", "approve", "approved" -> "allow"
            else -> "deny"
        }
    }
}
