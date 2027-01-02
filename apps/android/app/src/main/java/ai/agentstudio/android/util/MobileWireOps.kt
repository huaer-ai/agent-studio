package ai.agentstudio.android.util

import ai.agentstudio.android.data.AgentRunDto
import ai.agentstudio.android.data.AssistantHomeResponse
import ai.agentstudio.android.data.AssistantScheduleDto
import ai.agentstudio.android.data.AssistantSnapshot
import ai.agentstudio.android.data.CheckpointDto
import ai.agentstudio.android.data.CheckpointListResponse
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.GitDiffResponse
import ai.agentstudio.android.data.GitStatusFileDto
import ai.agentstudio.android.data.GitStatusResponse
import ai.agentstudio.android.data.InboxSnapshot
import ai.agentstudio.android.data.MemoryItemDto
import ai.agentstudio.android.data.PatrolStatusResponse
import ai.agentstudio.android.data.PendingApprovalDto
import ai.agentstudio.android.data.PreviewSessionDto
import ai.agentstudio.android.data.SessionSearchResponse
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.data.TriageListResponse
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import java.net.URI
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

data class LiveTerminalReadResult(
    val content: String,
    val lastSeq: Int,
    val closed: Boolean,
    val reset: Boolean,
)

/**
 * Shared OkHttp pool + live server-exact wire adapters for all Android branch screens (Wave S).
 * Bridges exact server JSON schemas without mutating protected `android_data` kernel files.
 */
object MobileWireOps {
    val sharedHttpBase: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .build()
    }

    private val SECRET_SCRUB_PATTERNS = listOf(
        Regex("([?&](?:token|key|api_key|access_token|secret|auth|password)=)[^&\\s]+", RegexOption.IGNORE_CASE),
        Regex("((?:Bearer|Basic|Token)\\s+)[A-Za-z0-9._\\-+/=]{8,}", RegexOption.IGNORE_CASE),
        Regex("(https?://)[^/\\s@:]+:[^/\\s@]+@", RegexOption.IGNORE_CASE),
        Regex("\\b((?:OPENAI|ANTHROPIC|GEMINI|DEEPSEEK|GITHUB|GITLAB|AWS|SLACK|API|PRIVATE|ACCESS|AUTH|SECRET)[A-Z0-9_]*=)[^\\s'\";]+"),
        Regex("\\b(sk-[A-Za-z0-9_\\-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_\\-]{12,}|AIza[0-9A-Za-z_\\-]{20,}|xox[baprs]-[0-9A-Za-z\\-]{12,}|AKIA[0-9A-Z]{16})\\b"),
        Regex("\\beyJ[A-Za-z0-9_\\-]{10,}\\.[A-Za-z0-9_\\-]{10,}\\.[A-Za-z0-9_\\-]{10,}\\b"),
    )

    fun sha256Hex(input: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }

    /** Deterministic SHA-256 idempotent op_id for approval decisions (I24). */
    fun deterministicApprovalOpId(runId: String, approvalId: String, decision: String): String {
        val normalized = normalizeApprovalDecision(decision)
        val hash = sha256Hex("android-v2|$runId|$approvalId|$normalized").take(40)
        return "android:$hash"
    }

    /** Server `agent.control` strictly accepts `"allow"` or `"deny"`. */
    fun normalizeApprovalDecision(raw: String): String = when (raw.trim().lowercase()) {
        "allow", "approve", "approved" -> "allow"
        else -> "deny"
    }

    fun redactSecrets(raw: String?, maxChars: Int = 240): String {
        if (raw.isNullOrBlank() || maxChars <= 0) return ""
        var text = raw.replace(Regex("\\s+"), " ").trim()
        for (pat in SECRET_SCRUB_PATTERNS) {
            text = pat.replace(text) { m ->
                val prefix = if (m.groupValues.size > 1) m.groupValues[1] else ""
                when {
                    prefix.equals("http://", ignoreCase = true) || prefix.equals("https://", ignoreCase = true) ->
                        "$prefix[REDACTED]@"
                    prefix.isNotEmpty() && !m.value.startsWith("sk-") && !m.value.startsWith("gh") &&
                        !m.value.startsWith("glpat-") && !m.value.startsWith("AIza") &&
                        !m.value.startsWith("xox") && !m.value.startsWith("AKIA") ->
                        "$prefix[REDACTED]"
                    else -> "[REDACTED]"
                }
            }
        }
        return if (text.length > maxChars) {
            if (maxChars == 1) "…" else "${text.take(maxChars - 1)}…"
        } else {
            text
        }
    }

    fun isSafeHttpUrl(rawUrl: String?): Boolean {
        val trimmed = rawUrl?.trim().orEmpty()
        if (trimmed.isEmpty()) return false
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return false
        val scheme = uri.scheme?.lowercase().orEmpty()
        return (scheme == "http" || scheme == "https") && !uri.host.isNullOrBlank()
    }

    fun canonicalOrigin(rawUrl: String?): String? {
        val uri = runCatching { URI(rawUrl?.trim().orEmpty()) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase().orEmpty()
        val host = uri.host?.lowercase().orEmpty()
        if ((scheme != "http" && scheme != "https") || host.isEmpty()) return null
        val effectivePort = if (uri.port != -1) uri.port else if (scheme == "https") 443 else 80
        return "$scheme://$host:$effectivePort"
    }

    suspend fun loadInboxLive(rpc: StudioRpcClient, profile: ConsoleProfile): InboxSnapshot = coroutineScope {
        val runsDef = async { runCatching { parseAgentRuns(rpc, rpc.callRaw(profile, "agent.list")) } }
        val triageDef = async {
            runCatching {
                rpc.call(
                    profile,
                    "triage.list",
                    buildJsonObject { put("state", "open"); put("limit", 30) },
                    TriageListResponse.serializer(),
                ).items
            }
        }
        val cpDef = async {
            runCatching {
                rpc.call(
                    profile,
                    "checkpoint.list",
                    buildJsonObject { put("state", "sleeping_awaiting_human"); put("limit", 20) },
                    CheckpointListResponse.serializer(),
                ).checkpoints
            }
        }
        val runsRes = runsDef.await()
        val triageRes = triageDef.await()
        val cpRes = cpDef.await()
        // UX-P0-1: Fail closed when ALL core RPCs fail (offline / 401) so screens never overwrite cache with empty lists.
        if (runsRes.isFailure && triageRes.isFailure && cpRes.isFailure) {
            throw runsRes.exceptionOrNull() ?: triageRes.exceptionOrNull() ?: cpRes.exceptionOrNull()!!
        }
        val approvals = runsRes.getOrDefault(emptyList()).filter { !it.pendingApprovalId.isNullOrBlank() && it.state == "running" }
        InboxSnapshot(approvals, triageRes.getOrDefault(emptyList()), cpRes.getOrDefault(emptyList()))
    }

    suspend fun decideApprovalLive(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        runId: String,
        approvalId: String,
        rawDecision: String,
    ) {
        val decision = normalizeApprovalDecision(rawDecision)
        val opId = deterministicApprovalOpId(runId, approvalId, decision)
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

    suspend fun resolveTriageLive(rpc: StudioRpcClient, profile: ConsoleProfile, triageId: String, rawState: String) {
        val state = when (rawState.trim().lowercase()) {
            "promoted" -> "promoted"
            else -> "dismissed"
        }
        rpc.callRaw(
            profile,
            "triage.resolve",
            buildJsonObject {
                put("triage_id", triageId)
                put("state", state)
            },
        )
    }

    suspend fun actCheckpointLive(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        checkpointId: String,
        resume: Boolean,
        allowHeadDrift: Boolean = false,
    ) {
        rpc.callRaw(
            profile,
            if (resume) "checkpoint.resume" else "checkpoint.cancel",
            buildJsonObject {
                put("checkpoint_id", checkpointId)
                if (resume && allowHeadDrift) put("allow_head_drift", true)
            },
        )
    }

    suspend fun loadAssistantLive(rpc: StudioRpcClient, profile: ConsoleProfile): AssistantSnapshot = coroutineScope {
        val homeDef = async { runCatching { rpc.call(profile, "assistant.home.open", deserializer = AssistantHomeResponse.serializer()) } }
        val schedDef = async { runCatching { parseSchedules(rpc.callRaw(profile, "assistant.schedule.list")) } }
        val memDef = async { runCatching { parseMemories(rpc, rpc.callRaw(profile, "memory.list", buildJsonObject { put("limit", 40) })) } }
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

    suspend fun createScheduleLive(rpc: StudioRpcClient, profile: ConsoleProfile, title: String, prompt: String, intervalMinutes: Int) {
        rpc.callRaw(
            profile,
            "assistant.schedule.create",
            buildJsonObject {
                put("title", title)
                put("prompt", prompt)
                put("kind", "every")
                put("interval_minutes", intervalMinutes.coerceIn(5, 10080))
            },
        )
    }

    suspend fun toggleScheduleLive(rpc: StudioRpcClient, profile: ConsoleProfile, scheduleId: String, active: Boolean) {
        rpc.callRaw(
            profile,
            "assistant.schedule.update",
            buildJsonObject {
                put("schedule_id", scheduleId)
                put("active", active)
            },
        )
    }

    suspend fun loadGitStatusLive(rpc: StudioRpcClient, profile: ConsoleProfile, workspaceId: String): GitStatusResponse {
        val el = rpc.callRaw(profile, "git.status", buildJsonObject { put("workspace_id", workspaceId) })
        return parseGitStatusElement(el)
    }

    suspend fun loadGitDiffLive(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
        filePath: String,
        staged: Boolean = false,
        untracked: Boolean = false,
    ): GitDiffResponse {
        val el = rpc.callRaw(
            profile,
            "git.diff",
            buildJsonObject {
                put("workspace_id", workspaceId)
                put("path", filePath)
                put("staged", staged)
                put("untracked", untracked)
            },
        )
        return parseGitDiffElement(el, filePath)
    }

    suspend fun readTerminalLive(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        termId: String,
        afterSeq: Int = 0,
    ): LiveTerminalReadResult {
        val el = rpc.callRaw(
            profile,
            "terminal.read",
            buildJsonObject {
                put("term_id", termId)
                put("after_seq", afterSeq)
            },
        )
        return parseTerminalReadElement(el, afterSeq)
    }

    suspend fun listPreviewsLive(rpc: StudioRpcClient, profile: ConsoleProfile, workspaceId: String): List<PreviewSessionDto> {
        val el = rpc.callRaw(profile, "preview.list", buildJsonObject { put("workspace_id", workspaceId) })
        return parsePreviewListElement(rpc, el)
    }

    internal fun parseAgentRuns(rpc: StudioRpcClient, el: JsonElement): List<AgentRunDto> {
        val arr = when (el) {
            is JsonArray -> el
            is JsonObject -> el["runs"] as? JsonArray ?: return emptyList()
            else -> return emptyList()
        }
        return arr.mapNotNull { item ->
            val obj = item as? JsonObject ?: return@mapNotNull null
            val base = runCatching { rpc.json.decodeFromJsonElement(AgentRunDto.serializer(), obj) }.getOrNull()
                ?: return@mapNotNull null
            val paObj = obj["pending_approval"] as? JsonObject ?: return@mapNotNull base
            val toolName = paObj["tool_name"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
                ?: paObj["tool"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
                ?: base.pendingApproval?.tool
            val summary = paObj["summary"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
                ?: base.pendingApproval?.summary
            val detail = paObj["detail_text"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
                ?: paObj["command"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
                ?: paObj["file_path"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
                ?: base.pendingApproval?.command
            base.copy(
                pendingApproval = PendingApprovalDto(
                    approvalId = paObj["approval_id"]?.jsonPrimitive?.contentOrNull ?: base.pendingApprovalId,
                    tool = toolName,
                    summary = summary,
                    command = detail,
                ),
            )
        }
    }

    internal fun parseMemories(rpc: StudioRpcClient, el: JsonElement): List<MemoryItemDto> {
        val obj = el as? JsonObject ?: return emptyList()
        val arr = (obj["entries"] as? JsonArray)
            ?: (obj["items"] as? JsonArray)
            ?: (obj["memories"] as? JsonArray)
            ?: return emptyList()
        return arr.mapNotNull { item ->
            runCatching { rpc.json.decodeFromJsonElement(MemoryItemDto.serializer(), item) }.getOrNull()
        }
    }

    internal fun parseSchedules(el: JsonElement): List<AssistantScheduleDto> {
        val obj = el as? JsonObject ?: return emptyList()
        val arr = obj["schedules"] as? JsonArray ?: return emptyList()
        return arr.mapIndexedNotNull { idx, item ->
            val s = item as? JsonObject ?: return@mapIndexedNotNull null
            val id = s["schedule_id"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
                ?: s["id"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
                ?: "sched-$idx"
            val active = s["active"]?.jsonPrimitive?.booleanOrNull
                ?: s["enabled"]?.jsonPrimitive?.booleanOrNull
                ?: (s["status"]?.jsonPrimitive?.contentOrNull == "active")
            AssistantScheduleDto(
                id = id,
                title = s["title"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                prompt = s["prompt"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                enabled = active,
                scheduleLabel = s["schedule_label"]?.jsonPrimitive?.contentOrNull,
                nextRunAt = s["next_run_at"]?.jsonPrimitive?.contentOrNull,
            )
        }
    }

    internal fun parseGitStatusElement(el: JsonElement): GitStatusResponse {
        val obj = el as? JsonObject ?: return GitStatusResponse()
        val branchEl = obj["branch"]
        val branchName = when (branchEl) {
            is JsonObject -> {
                val head = branchEl["head"]?.jsonPrimitive?.contentOrNull.orEmpty()
                val oid = branchEl["oid"]?.jsonPrimitive?.contentOrNull.orEmpty()
                if (head.isNotBlank() && head != "(detached)") head else oid.take(8).ifBlank { "(detached)" }
            }
            else -> branchEl?.jsonPrimitive?.contentOrNull.orEmpty()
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
                "added" -> "A"
                "deleted" -> "D"
                "renamed" -> "R"
                "copied" -> "C"
                "conflicted" -> "U"
                "untracked" -> "?"
                else -> "M"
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

    internal fun parseGitDiffElement(el: JsonElement, fallbackPath: String): GitDiffResponse {
        val obj = el as? JsonObject ?: return GitDiffResponse(path = fallbackPath)
        val path = obj["path"]?.jsonPrimitive?.contentOrNull?.ifBlank { null } ?: fallbackPath
        val body = obj["text"]?.jsonPrimitive?.contentOrNull
            ?: obj["diff"]?.jsonPrimitive?.contentOrNull
            ?: obj["patch"]?.jsonPrimitive?.contentOrNull
            ?: ""
        return GitDiffResponse(path = path, diff = body, patch = body)
    }

    internal fun parseTerminalReadElement(el: JsonElement, prevSeq: Int): LiveTerminalReadResult {
        val obj = el as? JsonObject ?: return LiveTerminalReadResult("", prevSeq, closed = false, reset = false)
        val chunks = obj["chunks"] as? JsonArray
        val termObj = obj["terminal"] as? JsonObject
        val state = termObj?.get("state")?.jsonPrimitive?.contentOrNull.orEmpty()
        val reset = obj["reset"]?.jsonPrimitive?.booleanOrNull == true
        if (chunks != null) {
            val sb = StringBuilder()
            var maxSeq = prevSeq
            for (c in chunks) {
                val cObj = c as? JsonObject ?: continue
                val data = cObj["data"]?.jsonPrimitive?.contentOrNull.orEmpty()
                if (data.isNotEmpty()) sb.append(data)
                val s = cObj["seq"]?.jsonPrimitive?.intOrNull ?: 0
                if (s > maxSeq) maxSeq = s
            }
            val termLastSeq = termObj?.get("last_seq")?.jsonPrimitive?.intOrNull ?: 0
            if (termLastSeq > maxSeq) maxSeq = termLastSeq
            return LiveTerminalReadResult(
                content = sb.toString(),
                lastSeq = maxSeq,
                closed = state == "exited" || state == "closed",
                reset = reset,
            )
        }
        val flatText = obj["output"]?.jsonPrimitive?.contentOrNull
            ?: obj["text"]?.jsonPrimitive?.contentOrNull
            ?: ""
        val seq = obj["seq"]?.jsonPrimitive?.intOrNull ?: prevSeq
        val closed = obj["closed"]?.jsonPrimitive?.booleanOrNull == true
        return LiveTerminalReadResult(flatText, maxOf(prevSeq, seq), closed, reset)
    }

    internal fun parsePreviewListElement(rpc: StudioRpcClient, el: JsonElement): List<PreviewSessionDto> {
        val arr = when (el) {
            is JsonArray -> el
            is JsonObject -> el["previews"] as? JsonArray ?: return emptyList()
            else -> return emptyList()
        }
        return arr.mapNotNull { item ->
            runCatching { rpc.json.decodeFromJsonElement(PreviewSessionDto.serializer(), item) }.getOrNull()
        }
    }
}
