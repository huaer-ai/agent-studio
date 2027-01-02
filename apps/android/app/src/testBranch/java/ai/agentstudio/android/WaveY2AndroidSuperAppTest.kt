package ai.agentstudio.android

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.util.ApprovalAuditEventDto
import ai.agentstudio.android.util.CodeSyntaxHighlighter
import ai.agentstudio.android.util.MobileScriptsOps
import ai.agentstudio.android.util.MobileTaskAutonomyOps
import ai.agentstudio.android.util.WorkspaceScriptDto
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Wave Y2 Android unit & wire-contract tests:
 * - CodeSyntaxHighlighter non-backtracking regex safety on 10k-char escaped string, plaintext skip & JSONC comments
 * - Approval history denied vs failed tone separation, `approve` outcome mapping & local timestamp formatter
 * - StudioRepository.sendChatPrompt deterministic `request_id` idempotency contract
 * - MobileScriptsOps (`workspace.scripts.{list,run,stop}`) & secret-redacted `sendTerminalTailToAgent`
 * - MobileTaskAutonomyOps `createTaskReturningId` & `triggerPrFix` RPC contracts
 */
class WaveY2AndroidSuperAppTest {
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
                        .addHeader("Set-Cookie", "dsh_session=y2-cookie; Path=/; HttpOnly")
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
            val profile = ConsoleProfile(id = "c-y2", name = "WaveY2", origin = origin, token = "tok-y2")
            block(StudioRpcClient(), profile)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `CodeSyntaxHighlighter handles 10k escaped string without StackOverflow, skips plaintext, supports JSONC`() {
        val longEscaped = "val s = \"" + "a\\\"".repeat(3_500) + "\""
        val spans = CodeSyntaxHighlighter.tokenize(longEscaped, "kotlin")
        assertTrue("Expected string token on long escaped literal", spans.any { it.kind == "string" })

        assertTrue(CodeSyntaxHighlighter.tokenize("function foo() { return 1; }", "text").isEmpty())
        assertTrue(CodeSyntaxHighlighter.tokenize("## Markdown **bold**", "markdown").isEmpty())
        assertTrue(CodeSyntaxHighlighter.tokenize("plain log line 123", "log").isEmpty())

        val jsoncSpans = CodeSyntaxHighlighter.tokenize("// config note\n{\"enabled\": true}", "jsonc")
        assertTrue("Expected comment span in jsonc", jsoncSpans.any { it.kind == "comment" })
        assertTrue("Expected key span in jsonc", jsoncSpans.any { it.kind == "key" })
        assertTrue("Expected keyword span in jsonc", jsoncSpans.any { it.kind == "keyword" })
    }

    @Test
    fun `MobileTaskAutonomyOps separates denied vs failed audit badges and formats timestamps`() {
        val approved = ApprovalAuditEventDto(action = "agent.control", outcome = "approve")
        assertEquals("已批准" to "ok", MobileTaskAutonomyOps.formatAuditBadge(approved))

        val denied = ApprovalAuditEventDto(
            action = "agent.control",
            outcome = "denied",
            details = buildJsonObject { put("decision", "deny") },
        )
        assertEquals("已拒绝" to "denied", MobileTaskAutonomyOps.formatAuditBadge(denied))

        val failed = ApprovalAuditEventDto(action = "im.callback.failed", outcome = "error")
        assertEquals("执行失败" to "failed", MobileTaskAutonomyOps.formatAuditBadge(failed))

        val local = MobileTaskAutonomyOps.formatLocalTimestamp("2027-01-02T10:30:00Z")
        assertTrue("Expected MM-dd HH:mm local timestamp, got $local", Regex("\\d{2}-\\d{2} \\d{2}:\\d{2}").matches(local))
        assertEquals("", MobileTaskAutonomyOps.formatLocalTimestamp(null))
    }

    @Test
    fun `StudioRepository sendChatPrompt transmits idempotent request_id`() {
        var capturedRequestId = ""
        withMockServer({ path, body ->
            if (path.endsWith("/session.chat.send")) {
                val payload = json.parseToJsonElement(body).jsonObject["payload"]!!.jsonObject
                capturedRequestId = payload["request_id"]?.jsonPrimitive?.content.orEmpty()
                """{"accepted":true}"""
            } else {
                """{}"""
            }
        }) { rpc, profile ->
            val repo = StudioRepository(rpc)
            repo.sendChatPrompt(profile, "sess-1", "hello", requestId = "local-req-42")
            assertEquals("local-req-42", capturedRequestId)
        }
    }

    @Test
    fun `MobileScriptsOps manages workspace scripts and redacts secrets when sending terminal tail to Agent`() {
        var sentPrompt = ""
        var sentSessionId = ""
        var stoppedRunId = ""
        withMockServer({ path, body ->
            val payload = json.parseToJsonElement(body).jsonObject["payload"]!!.jsonObject
            when {
                path.endsWith("/workspace.scripts.list") -> """
                    {
                      "workspace_id": "ws-1",
                      "scripts": [{"id":"sc-test","name":"test","command":"npm test","source":"package.json"}],
                      "runs": [{"run_id":"srun-1","workspace_id":"ws-1","script_id":"sc-test","name":"dev","command":"npm run dev","state":"running","detected_port":3000,"tail":"ready"}]
                    }
                """.trimIndent()
                path.endsWith("/workspace.scripts.run") -> """{"run_id":"srun-2","state":"running"}"""
                path.endsWith("/workspace.scripts.stop") -> {
                    stoppedRunId = payload["run_id"]?.jsonPrimitive?.content.orEmpty()
                    """{"stopped":true}"""
                }
                path.endsWith("/session.search") -> """
                    {"sessions":[{"session_id":"sess-ws-1","title":"API Debug","workspace_id":"ws-1"}]}
                """.trimIndent()
                path.endsWith("/session.chat.send") -> {
                    sentSessionId = payload["session_id"]?.jsonPrimitive?.content.orEmpty()
                    sentPrompt = payload["text"]?.jsonPrimitive?.content.orEmpty()
                    """{"accepted":true}"""
                }
                else -> """{}"""
            }
        }) { rpc, profile ->
            val listed = MobileScriptsOps.listScripts(rpc, profile, "ws-1")
            assertEquals(1, listed.scripts.size)
            assertEquals("test", listed.scripts.first().name)
            assertEquals(3000, listed.runs.first().detectedPort)

            MobileScriptsOps.runScript(rpc, profile, "ws-1", WorkspaceScriptDto(id = "sc-test", name = "test", command = "npm test"))
            MobileScriptsOps.stopScript(rpc, profile, "srun-1")
            assertEquals("srun-1", stoppedRunId)

            val ws = WorkspaceDto(workspaceId = "ws-1", name = "backend-api")
            val secretLog = "ERROR: request failed with Authorization: Bearer sk-ant-secret1234567890abcdef and ghp_0123456789abcdef0123456789abcdef0123"
            val (sid, title) = MobileScriptsOps.sendTerminalTailToAgent(rpc, profile, ws, secretLog)
            assertEquals("sess-ws-1", sid)
            assertEquals("API Debug", title)
            assertEquals("sess-ws-1", sentSessionId)
            assertTrue(sentPrompt.contains("backend-api"))
            assertFalse("Raw API secret leaked in terminal prompt", sentPrompt.contains("sk-ant-secret1234567890abcdef"))
            assertFalse("Raw GitHub PAT leaked in terminal prompt", sentPrompt.contains("ghp_0123456789abcdef0123456789abcdef0123"))
        }
    }

    @Test
    fun `MobileTaskAutonomyOps createTaskReturningId and triggerPrFix wire contracts`() {
        var fixBindingId = ""
        withMockServer({ path, body ->
            val payload = json.parseToJsonElement(body).jsonObject["payload"]!!.jsonObject
            when {
                path.endsWith("/task.create") -> """{"task":{"task_id":"task-created-99","title":"Fix build"}}"""
                path.endsWith("/pr.trigger_fix") -> {
                    fixBindingId = payload["binding_id"]?.jsonPrimitive?.content.orEmpty()
                    """{"triggered":true}"""
                }
                else -> """{}"""
            }
        }) { rpc, profile ->
            val createdId = MobileTaskAutonomyOps.createTaskReturningId(rpc, profile, title = "Fix build", notes = "CI failed")
            assertEquals("task-created-99", createdId)

            MobileTaskAutonomyOps.triggerPrFix(rpc, profile, "prb-77")
            assertEquals("prb-77", fixBindingId)
        }
    }
}
