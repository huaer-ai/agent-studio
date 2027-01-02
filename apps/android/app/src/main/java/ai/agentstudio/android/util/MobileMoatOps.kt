package ai.agentstudio.android.util

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.RpcRequestEnvelope
import ai.agentstudio.android.data.RpcResponseEnvelope
import ai.agentstudio.android.data.SessionSearchResponse
import ai.agentstudio.android.data.SessionSummaryDto
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.data.StudioRpcException
import ai.agentstudio.android.data.UsageSummaryDto as RunUsageDto
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.UUID
import java.util.concurrent.TimeUnit

@Serializable
data class RaceDiffSummaryDto(
    @SerialName("total_files") val totalFiles: Int = 0,
    @SerialName("changed_files") val legacyChangedFiles: Int = 0,
    val additions: Int = 0,
    val insertions: Int = 0,
    val deletions: Int = 0,
) {
    val changedFiles: Int get() = if (totalFiles > 0) totalFiles else legacyChangedFiles
    val addedLines: Int get() = if (additions > 0) additions else insertions
}

@Serializable
data class RaceCandidateVerifierDto(
    val verdict: String = "needs_human",
    val summary: String = "",
    val findings: List<String> = emptyList(),
    @SerialName("exit_code") val exitCode: Int = 0,
    @SerialName("cost_usd") val costUsd: Double = 0.0,
    val backend: String = "",
    @SerialName("verified_at") val verifiedAt: String = "",
)

@Serializable
data class RaceCandidateDto(
    val id: String = "",
    val label: String = "",
    val backend: String = "",
    val model: String = "",
    @SerialName("workspace_id") val workspaceId: String? = null,
    val branch: String = "",
    @SerialName("run_id") val runId: String? = null,
    val state: String = "unknown",
    @SerialName("ws_ready") val wsReady: Boolean = false,
    @SerialName("spawn_error") val spawnError: String? = null,
    val removed: Boolean = false,
    @SerialName("usage_summary") val usageSummary: RunUsageDto? = null,
    @SerialName("diff_summary") val diffSummary: RaceDiffSummaryDto? = null,
    @SerialName("verifier_result") val verifierResult: RaceCandidateVerifierDto? = null,
)

@Serializable
data class ParallelRaceDto(
    @SerialName("race_id") val raceId: String = "",
    @SerialName("workspace_id") val workspaceId: String = "",
    val prompt: String = "",
    val status: String = "running",
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("adopted_candidate_id") val adoptedCandidateId: String? = null,
    @SerialName("recommended_candidate_id") val recommendedCandidateId: String? = null,
    @SerialName("decision_card_triage_id") val decisionCardTriageId: String? = null,
    @SerialName("cleaned_at") val cleanedAt: String? = null,
    val candidates: List<RaceCandidateDto> = emptyList(),
)

@Serializable
data class RaceVerifyResponseDto(
    @SerialName("race_id") val raceId: String = "",
    @SerialName("recommended_candidate_id") val recommendedCandidateId: String? = null,
    val results: List<kotlinx.serialization.json.JsonObject> = emptyList(),
)

@Serializable
data class RaceDecisionCardDto(
    @SerialName("race_id") val raceId: String = "",
    @SerialName("recommended_candidate_id") val recommendedCandidateId: String? = null,
    val title: String = "",
    val summary: String = "",
)

@Serializable
data class RaceListDto(
    @SerialName("workspace_id") val workspaceId: String = "",
    val races: List<ParallelRaceDto> = emptyList(),
)

@Serializable
data class RaceDiffResultDto(
    @SerialName("race_id") val raceId: String = "",
    @SerialName("candidate_id") val candidateId: String = "",
    val branch: String = "",
    val diff: String = "",
    val truncated: Boolean = false,
    @SerialName("status_lines") val statusLines: List<String> = emptyList(),
)

@Serializable
data class RaceAdoptResultDto(
    @SerialName("race_id") val raceId: String = "",
    @SerialName("adopted_candidate_id") val adoptedCandidateId: String = "",
    @SerialName("applied_files") val appliedFiles: List<String> = emptyList(),
    @SerialName("cleaned_losers") val cleanedLosers: List<String> = emptyList(),
)

@Serializable
data class VerifierResultDto(
    @SerialName("verifier_env_id") val verifierEnvId: String = "",
    @SerialName("verifier_run_id") val verifierRunId: String = "",
    @SerialName("workspace_read_only") val workspaceReadOnly: Boolean = true,
    @SerialName("exit_code") val exitCode: Int = 0,
    @SerialName("cost_usd") val costUsd: Double = 0.0,
    val verdict: String = "needs_human",
    val summary: String = "",
    val findings: List<String> = emptyList(),
    @SerialName("commands_run") val commandsRun: List<String> = emptyList(),
    @SerialName("parse_error") val parseError: Boolean = false,
)

/**
 * Branch-layer mobile RPC helpers for Wave O:
 * Parallel Race multi-model worktree comparison, ephemeral :ro Verifier audits,
 * cross-host session search, and Muse memory/schedule/digest management.
 */
object MobileMoatOps {
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    suspend fun listRaces(rpc: StudioRpcClient, profile: ConsoleProfile, workspaceId: String): List<ParallelRaceDto> =
        rpc.call(
            profile,
            "race.list",
            buildJsonObject { put("workspace_id", workspaceId) },
            RaceListDto.serializer(),
        ).races

    suspend fun startRace(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
        prompt: String,
        backends: List<String>,
    ): ParallelRaceDto =
        rpc.call(
            profile,
            "race.start",
            buildJsonObject {
                put("workspace_id", workspaceId)
                put("prompt", prompt.trim())
                put(
                    "candidates",
                    JsonArray(
                        backends.map { b ->
                            buildJsonObject { put("backend", b) }
                        },
                    ),
                )
            },
            ParallelRaceDto.serializer(),
        )

    suspend fun loadCandidateDiff(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
        raceId: String,
        candidateId: String,
    ): RaceDiffResultDto =
        rpc.call(
            profile,
            "race.diff",
            buildJsonObject {
                put("workspace_id", workspaceId)
                put("race_id", raceId)
                put("candidate_id", candidateId)
            },
            RaceDiffResultDto.serializer(),
        )

    suspend fun adoptCandidate(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
        raceId: String,
        candidateId: String,
        cleanupLosers: Boolean = true,
    ): RaceAdoptResultDto =
        rpc.call(
            profile,
            "race.adopt",
            buildJsonObject {
                put("workspace_id", workspaceId)
                put("race_id", raceId)
                put("candidate_id", candidateId)
                put("cleanup_losers", cleanupLosers)
                put("confirm", true)
            },
            RaceAdoptResultDto.serializer(),
        )

    suspend fun cleanupRace(rpc: StudioRpcClient, profile: ConsoleProfile, workspaceId: String, raceId: String) {
        rpc.callRaw(
            profile,
            "race.cleanup",
            buildJsonObject {
                put("workspace_id", workspaceId)
                put("race_id", raceId)
            },
        )
    }

    /** Wave V1: Run :ro Verifier directly against one or all candidates in a Parallel Race & emit Morning Decision Card. */
    suspend fun verifyRace(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
        raceId: String,
        candidateId: String? = null,
        backend: String = "codex",
        prompt: String = "",
        emitDecisionCard: Boolean = true,
    ): RaceVerifyResponseDto = callLongRpc(
        rpc = rpc,
        profile = profile,
        method = "race.verify",
        payload = buildJsonObject {
            put("workspace_id", workspaceId)
            put("race_id", raceId)
            if (!candidateId.isNullOrBlank()) put("candidate_id", candidateId)
            if (backend.isNotBlank()) put("backend", backend)
            if (prompt.isNotBlank()) put("prompt", prompt.trim())
            put("emit_decision_card", emitDecisionCard)
        },
        deserializer = RaceVerifyResponseDto.serializer(),
        readTimeoutSec = 240L,
    )

    suspend fun emitRaceDecisionCard(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
        raceId: String,
    ): RaceDecisionCardDto = rpc.call(
        profile,
        "race.decision_card",
        buildJsonObject {
            put("workspace_id", workspaceId)
            put("race_id", raceId)
        },
        RaceDecisionCardDto.serializer(),
    )

    /**
     * Runs an ephemeral Linux VFS :ro + --network none Verifier container using a 180s read timeout
     * while reusing StudioRpcClient's origin-scoped cookie jar.
     */
    suspend fun runReadOnlyVerifier(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        workspaceId: String,
        backend: String,
        prompt: String,
    ): VerifierResultDto = callLongRpc(
        rpc = rpc,
        profile = profile,
        method = "verifier.run",
        payload = buildJsonObject {
            put("workspace_id", workspaceId)
            put("backend", backend)
            if (prompt.isNotBlank()) put("prompt", prompt.trim())
        },
        deserializer = VerifierResultDto.serializer(),
        readTimeoutSec = 180L,
    )

    private suspend fun <T> callLongRpc(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        method: String,
        payload: kotlinx.serialization.json.JsonObject,
        deserializer: kotlinx.serialization.DeserializationStrategy<T>,
        readTimeoutSec: Long,
    ): T = withContext(Dispatchers.IO) {
        if (!rpc.cookieJar.hasCookiesFor(profile.origin)) {
            rpc.authenticate(profile)
        }
        val longClient = MobileWireOps.sharedHttpBase.newBuilder()
            .cookieJar(rpc.cookieJar)
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(readTimeoutSec, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .build()

        suspend fun executeOnce(): Pair<Int, String> {
            val env = RpcRequestEnvelope(
                rpcId = "long-${UUID.randomUUID()}",
                method = method,
                payload = payload,
            )
            val bodyStr = rpc.json.encodeToString(RpcRequestEnvelope.serializer(), env)
            val req = Request.Builder()
                .url("${profile.origin}/agent-studio-rpc/$method")
                .post(bodyStr.toRequestBody(jsonMediaType))
                .build()
            return longClient.newCall(req).execute().use { resp ->
                resp.code to (resp.body?.string().orEmpty())
            }
        }

        var (code, raw) = executeOnce()
        if (code == 401 || code == 403) {
            rpc.cookieJar.clearHost(profile.origin)
            rpc.authenticate(profile)
            val retry = executeOnce()
            code = retry.first
            raw = retry.second
        }
        if (code !in 200..299) {
            throw StudioRpcException("http-$code", "$method 请求失败 (HTTP $code)", code)
        }
        val envelope = rpc.json.decodeFromString(RpcResponseEnvelope.serializer(), raw)
        val res = envelope.result
        val valueEl = res?.value
        if (res == null || !res.ok || valueEl == null) {
            val rawCode = res?.error?.code ?: "rpc-failed"
            val errCode = rawCode.removePrefix("agent-studio/")
            val errMsg = res?.error?.message ?: "$method 执行失败"
            throw StudioRpcException(errCode, errMsg, code)
        }
        rpc.json.decodeFromJsonElement(deserializer, valueEl)
    }

    suspend fun searchSessions(rpc: StudioRpcClient, profile: ConsoleProfile, query: String): List<SessionSummaryDto> =
        rpc.call(
            profile,
            "session.search",
            buildJsonObject {
                if (query.isNotBlank()) put("query", query.trim())
                put("limit", 30)
            },
            SessionSearchResponse.serializer(),
        ).sessions

    suspend fun deleteSchedule(rpc: StudioRpcClient, profile: ConsoleProfile, scheduleId: String) {
        rpc.callRaw(profile, "assistant.schedule.delete", buildJsonObject { put("schedule_id", scheduleId) })
    }

    suspend fun removeMemory(rpc: StudioRpcClient, profile: ConsoleProfile, memoryId: String) {
        rpc.callRaw(profile, "memory.remove", buildJsonObject { put("memory_id", memoryId) })
    }

    suspend fun pushMorningDigest(rpc: StudioRpcClient, profile: ConsoleProfile) {
        rpc.callRaw(profile, "triage.digest.push", buildJsonObject {})
    }
}
