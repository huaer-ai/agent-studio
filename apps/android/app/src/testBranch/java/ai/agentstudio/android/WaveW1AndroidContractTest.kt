package ai.agentstudio.android

import ai.agentstudio.android.data.ChatMessageDto
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.PatrolStatusDto
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.data.TerminalSessionDto
import ai.agentstudio.android.data.TriageItemDto
import ai.agentstudio.android.data.WorkTaskDto
import ai.agentstudio.android.data.WorkflowRunDto
import ai.agentstudio.android.ui.workspaces.isAllowedPreviewRequest
import ai.agentstudio.android.ui.workspaces.resolvePreviewTargetUrl
import ai.agentstudio.android.util.MobileGitOps
import ai.agentstudio.android.util.MobileSessionOps
import ai.agentstudio.android.util.MobileWireOps
import ai.agentstudio.android.util.RaceDiffSummaryDto
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Wave W1 Android wire-contract, redirect-safety, and preview-confinement tests.
 */
class WaveW1AndroidContractTest {
    private val json = Json { ignoreUnknownKeys = true }

    private fun withMockServer(
        handler: (path: String, body: String) -> String,
        block: suspend (StudioRpcClient, ConsoleProfile) -> Unit,
    ) = runBlocking {
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                if (path.startsWith("/?token=")) {
                    return MockResponse().setResponseCode(200)
                        .addHeader("Set-Cookie", "dsh_session=w1-cookie; Path=/; HttpOnly")
                        .setBody("ok")
                }
                val body = request.body.readUtf8()
                val valueJson = handler(path, body)
                return MockResponse().setResponseCode(200)
                    .setBody("""{"result":{"ok":true,"value":$valueJson}}""")
            }
        }
        server.start()
        try {
            val origin = server.url("/").toString().trimEnd('/')
            val profile = ConsoleProfile(id = "c-w1", name = "WaveW1", origin = origin, token = "tok-w1")
            block(StudioRpcClient(), profile)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `RaceDiffSummaryDto and 6 aligned StudioModels DTOs deserialize live server payloads`() {
        val liveRaceDiff = json.decodeFromString(
            RaceDiffSummaryDto.serializer(),
            """{"total_files":3,"additions":42,"deletions":7}""",
        )
        assertEquals(3, liveRaceDiff.changedFiles)
        assertEquals(42, liveRaceDiff.addedLines)
        assertEquals(7, liveRaceDiff.deletions)

        val legacyRaceDiff = json.decodeFromString(
            RaceDiffSummaryDto.serializer(),
            """{"changed_files":2,"insertions":10,"deletions":1}""",
        )
        assertEquals(2, legacyRaceDiff.changedFiles)
        assertEquals(10, legacyRaceDiff.addedLines)

        val wf = json.decodeFromString(
            WorkflowRunDto.serializer(),
            """{"workflow_run_id":"wf-1","playbook_id":"default","status":"running","goal":"Ship","current_stage_id":"verify"}""",
        )
        assertEquals("verify", wf.currentStage)

        val term = json.decodeFromString(
            TerminalSessionDto.serializer(),
            """{"term_id":"tm-1","workspace_id":"ws-1","name":"dev-server","state":"running","detected_port":5173}""",
        )
        assertEquals("dev-server", term.title)

        val triage = json.decodeFromString(
            TriageItemDto.serializer(),
            """{"triage_id":"tr-1","priority":"urgent","state":"open","source_kind":"ci_failure","title":"Tests red","summary":"unit"}""",
        )
        assertEquals("ci_failure", triage.source)

        val task = json.decodeFromString(
            WorkTaskDto.serializer(),
            """{"task_id":"tk-1","title":"Ship W1","pr_binding_id":"pb-9","due_at":"2027-01-10"}""",
        )
        assertEquals("pb-9", task.prBindingId)
        assertEquals("2027-01-10", task.dueDate)

        val patrol = json.decodeFromString(
            PatrolStatusDto.serializer(),
            """{"enabled":true,"interval_minutes":15,"updated_at":"2027-01-02T01:00:00Z","next_run_at":"2027-01-02T01:15:00Z"}""",
        )
        assertEquals("2027-01-02T01:00:00Z", patrol.updatedAt)
        assertEquals("2027-01-02T01:15:00Z", patrol.nextRunAt)

        val msg = json.decodeFromString(
            ChatMessageDto.serializer(),
            """{"seq":9,"role":"assistant","text":"Done","reasoning":"Checked edge cases"}""",
        )
        assertEquals("Checked edge cases", msg.reasoning)
    }

    @Test
    fun `MobileWireOps disables redirects and preview helpers enforce Mode 5B rebase and traversal rejection`() {
        assertFalse(MobileWireOps.sharedHttpBase.followRedirects)
        assertFalse(MobileWireOps.sharedHttpBase.followSslRedirects)

        assertEquals(
            "https://studio.example.com/__agent-studio-preview/pv1/app?tab=1",
            resolvePreviewTargetUrl("http://127.0.0.1:3091/__agent-studio-preview/pv1/app?tab=1", "https://studio.example.com/"),
        )
        assertEquals(
            "https://studio.example.com/agent-studio-preview/pv2/",
            resolvePreviewTargetUrl("/agent-studio-preview/pv2/", "https://studio.example.com"),
        )
        assertEquals(
            "https://pv1.preview.example.com/dashboard",
            resolvePreviewTargetUrl("https://pv1.preview.example.com/dashboard", "https://studio.example.com"),
        )

        val origin = MobileWireOps.canonicalOrigin("https://studio.example.com")
        val prefix = "/__agent-studio-preview/pv1/"
        assertTrue(isAllowedPreviewRequest("https://studio.example.com/__agent-studio-preview/pv1/assets/app.js", origin, prefix))
        assertTrue(isAllowedPreviewRequest("https://studio.example.com/__agent-studio-preview/pv1", origin, prefix))
        assertFalse(isAllowedPreviewRequest("https://studio.example.com/__agent-studio-preview/pv1/../pv2/secret", origin, prefix))
        assertFalse(isAllowedPreviewRequest("https://studio.example.com/__agent-studio-preview/pv1/%2e%2e/agent-studio-rpc/", origin, prefix))
        assertFalse(isAllowedPreviewRequest("https://studio.example.com/__agent-studio-preview/pv1/%2fetc", origin, prefix))
        assertFalse(isAllowedPreviewRequest("https://studio.example.com/__agent-studio-preview/pv1\\..\\rpc", origin, prefix))
        assertFalse(isAllowedPreviewRequest("https://evil.example.com/__agent-studio-preview/pv1/", origin, prefix))
    }

    @Test
    fun `pr create parses needs_token compare_url and session fork forwards reasoning_effort`() {
        val captured = mutableMapOf<String, String>()
        withMockServer(
            handler = { path, body ->
                captured[path] = body
                when {
                    path.endsWith("/pr.create") -> """{"created":false,"needs_token":true,"pr_number":0,"branch":"feat/w1","base":"main","compare_url":"https://github.com/org/repo/compare/feat/w1?expand=1"}"""
                    path.endsWith("/session.fork") -> """{"session_id":"sess-fork-2","title":"Forked","carried_messages":6}"""
                    else -> """{"ok":true}"""
                }
            },
        ) { rpc, profile ->
            val created = MobileGitOps.createPr(rpc, profile, "ws-1", "Wave W1", "Body", draft = true)
            assertFalse(created.created)
            assertTrue(created.needsToken)
            assertEquals(0, created.number)
            assertEquals("https://github.com/org/repo/compare/feat/w1?expand=1", created.compareUrl)

            val forked = MobileSessionOps.forkSession(
                rpc = rpc,
                profile = profile,
                sessionId = "sess-1",
                title = "Forked",
                backend = "codex",
                model = "gpt-5.4",
                reasoningEffort = "high",
            )
            assertEquals("sess-fork-2", forked.sessionId)
            val forkPayload = Json.parseToJsonElement(captured["/agent-studio-rpc/session.fork"]!!)
                .jsonObject["payload"]!!.jsonObject
            assertEquals("high", forkPayload["reasoning_effort"]?.jsonPrimitive?.content)
        }
    }
}
