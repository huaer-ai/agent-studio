package ai.agentstudio.android.util

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.HostDto
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.data.WorkflowRunDto
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.data.WorkspacesSnapshot
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

data class TriagePromoteResult(
    val promoted: Boolean = false,
    val mode: String = "assistant",
    val sessionId: String? = null,
    val workflowRunId: String? = null,
    val needsAssistantSession: Boolean = false,
    val message: String = "",
)

data class RunReplayEntry(
    val seq: Int = 0,
    val kind: String = "",
    val text: String = "",
)

/**
 * Extended Wave U1 live RPC wrappers kept modular to keep MobileWireOps concise:
 * - Fail-closed `loadWorkspacesLive` (never wipes cache on offline/401)
 * - Real `promoteTriageLive` calling `triage.promote` (UX-P0-5)
 * - `reconnectWorkspaceLive` & `loadRunReplayLive` (`agent.replay`) for WorkspacesScreen (P1-6)
 */
object MobileLiveOps {
    suspend fun loadWorkspacesLive(rpc: StudioRpcClient, profile: ConsoleProfile): WorkspacesSnapshot = coroutineScope {
        val hostsDef = async { runCatching { parseList(rpc, rpc.callRaw(profile, "host.list"), "hosts", HostDto.serializer()) } }
        val wsDef = async { runCatching { parseList(rpc, rpc.callRaw(profile, "workspace.list"), "workspaces", WorkspaceDto.serializer()) } }
        val runsDef = async { runCatching { MobileWireOps.parseAgentRuns(rpc, rpc.callRaw(profile, "agent.list")) } }
        val wfDef = async {
            runCatching {
                parseList(rpc, rpc.callRaw(profile, "workflow.list", buildJsonObject { put("limit", 15) }), "runs", WorkflowRunDto.serializer())
            }
        }
        val hostsRes = hostsDef.await()
        val wsRes = wsDef.await()
        val runsRes = runsDef.await()
        val wfRes = wfDef.await()
        if (hostsRes.isFailure && wsRes.isFailure && runsRes.isFailure) {
            throw wsRes.exceptionOrNull() ?: hostsRes.exceptionOrNull() ?: runsRes.exceptionOrNull()!!
        }
        WorkspacesSnapshot(
            hosts = hostsRes.getOrDefault(emptyList()),
            workspaces = wsRes.getOrDefault(emptyList()),
            runs = runsRes.getOrDefault(emptyList()),
            workflows = wfRes.getOrDefault(emptyList()),
        )
    }

    suspend fun promoteTriageLive(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        triageId: String,
        mode: String = "assistant",
    ): TriagePromoteResult {
        val el = rpc.callRaw(
            profile,
            "triage.promote",
            buildJsonObject {
                put("triage_id", triageId)
                put("mode", mode)
            },
        )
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

    suspend fun reconnectWorkspaceLive(rpc: StudioRpcClient, profile: ConsoleProfile, workspaceId: String) {
        rpc.callRaw(profile, "workspace.reconnect", buildJsonObject { put("workspace_id", workspaceId) })
    }

    suspend fun loadRunReplayLive(rpc: StudioRpcClient, profile: ConsoleProfile, runId: String): List<RunReplayEntry> {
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
                ?: ev["summary"]?.jsonPrimitive?.contentOrNull
                ?: dataObj?.toString()
                ?: ""
            if (kind.isBlank() && rawText.isBlank()) return@mapNotNull null
            RunReplayEntry(seq = seq, kind = kind.ifBlank { "event" }, text = MobileWireOps.redactSecrets(rawText, 320))
        }
    }

    private fun <T> parseList(
        rpc: StudioRpcClient,
        el: JsonElement,
        key: String,
        serializer: kotlinx.serialization.DeserializationStrategy<T>,
    ): List<T> {
        val arr = when (el) {
            is JsonArray -> el
            is JsonObject -> (el[key] as? JsonArray) ?: return emptyList()
            else -> return emptyList()
        }
        return arr.mapNotNull { item -> runCatching { rpc.json.decodeFromJsonElement(serializer, item) }.getOrNull() }
    }
}
