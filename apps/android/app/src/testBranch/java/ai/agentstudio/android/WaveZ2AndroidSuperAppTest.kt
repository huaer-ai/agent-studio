package ai.agentstudio.android

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.data.StudioRpcException
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.service.WidgetStatusSnapshot
import ai.agentstudio.android.service.WidgetStatusStore
import ai.agentstudio.android.util.ApprovalAuditEventDto
import ai.agentstudio.android.util.CodeSyntaxHighlighter
import ai.agentstudio.android.util.MobileFilesOps
import ai.agentstudio.android.util.MobileTaskAutonomyOps
import ai.agentstudio.android.util.MobileWireOps
import ai.agentstudio.android.util.MobileWorkflowOps
import ai.agentstudio.android.util.ScriptRunDto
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
import java.util.Base64

/**
 * Wave Z2 Android unit & wire-contract tests (100% pure JVM):
 * - P0-3: Approval audit badge prioritizes decision=deny over outcome=approve
 * - P1-6 / P1-8: ScriptRunDto reads backend `output` & multiline secret redactor preserves newlines while stripping PEM/sk/Bearer/JWT
 * - P2-14: CodeSyntaxHighlighter Rust lifetime safety + filename language inference
 * - Z2-A: MobileFilesOps (`file.list`, `file.download` UTF-8 + binary guard, redacted Ask Agent prompt)
 * - Z2-B: MobileWorkflowOps (`playbook.list`, `workflow.{start,list,get,resume,cancel}`, head-drift detection, redacted artifacts)
 * - Z2-C: WidgetStatusStore sanitizer strips URLs/secrets, clamps counts, and formats relative timestamps
 */
class WaveZ2AndroidSuperAppTest {
    private val json = Json { ignoreUnknownKeys = true }

    private fun withMockServer(
        handler: (method: String, inputJson: String) -> String,
        block: suspend (StudioRpcClient, ConsoleProfile) -> Unit,
    ) = runBlocking {
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                if (path.startsWith("/?token=")) {
                    return MockResponse().setResponseCode(200)
                        .addHeader("Set-Cookie", "dsh_session=z2-cookie; Path=/; HttpOnly")
                        .setBody("ok")
                }
                val body = request.body.readUtf8()
                val reqObj = json.parseToJsonElement(body).jsonObject
                val method = reqObj["method"]?.jsonPrimitive?.content.orEmpty()
                val inputJson = reqObj["payload"]?.toString() ?: "{}"
                val valueJson = handler(method, inputJson)
                return MockResponse().setResponseCode(200)
                    .setBody("""{"result":{"ok":true,"value":$valueJson}}""")
            }
        }
        server.start()
        try {
            val origin = server.url("/").toString().trimEnd('/')
            val profile = ConsoleProfile(id = "c-z2", name = "WaveZ2", origin = origin, token = "tok-z2")
            block(StudioRpcClient(), profile)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `P0-3 formatAuditBadge prioritizes decision=deny even when outcome=approve`() {
        val deniedControl = ApprovalAuditEventDto(
            action = "agent.control",
            outcome = "approve",
            details = buildJsonObject { put("decision", "deny") },
        )
        assertEquals("已拒绝" to "denied", MobileTaskAutonomyOps.formatAuditBadge(deniedControl))

        val approvedControl = ApprovalAuditEventDto(
            action = "agent.control",
            outcome = "approve",
            details = buildJsonObject { put("decision", "allow") },
        )
        assertEquals("已批准" to "ok", MobileTaskAutonomyOps.formatAuditBadge(approvedControl))
    }

    @Test
    fun `P1-6 and P1-8 ScriptRunDto reads backend output and redactMultilineSecrets preserves newlines while redacting PEM and tokens`() {
        val dto = json.decodeFromString(
            ScriptRunDto.serializer(),
            """{"run_id":"sr_1","script_id":"test","status":"done","output":"PASS 42 tests"}""",
        )
        assertEquals("PASS 42 tests", dto.previewOutput)

        val secretLog = listOf(
            "line1: Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdef123456",
            "line2: api=sk_live_9876543210abcdef1234",
            "line3: -----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtruncated",
        ).joinToString("\n")
        val redacted = MobileWireOps.redactMultilineSecrets(secretLog, 2000)
        assertTrue("Expected newlines preserved", redacted.contains("\n"))
        assertFalse("Must redact JWT/Bearer", redacted.contains("eyJhbGciOiJIUzI1Ni"))
        assertFalse("Must redact sk_live key", redacted.contains("sk_live_9876543210"))
        assertFalse("Must redact truncated PEM body", redacted.contains("MIIEpAIBAAKCAQEAtruncated"))
        assertTrue("Expected [REDACTED] marker", redacted.contains("[REDACTED]"))
    }

    @Test
    fun `P2-14 CodeSyntaxHighlighter handles Rust lifetimes without eating trailing code and maps filenames`() {
        val rustCode = "fn borrow<'a>(s: &'a str) -> &'static str {\n    return \"ok\";\n}"
        val spans = CodeSyntaxHighlighter.tokenize(rustCode, "rust")
        val keywordSpans = spans.filter { it.kind == "keyword" }
        assertTrue("Expected 'return' keyword after Rust lifetimes", keywordSpans.any { rustCode.substring(it.start, it.end) == "return" })

        assertEquals("kotlin", CodeSyntaxHighlighter.langForFilename("StudioRootScreen.kt"))
        assertEquals("rust", CodeSyntaxHighlighter.langForFilename("src/main.rs"))
        assertEquals("ts", CodeSyntaxHighlighter.langForFilename("App.tsx"))
        assertEquals("dockerfile", CodeSyntaxHighlighter.langForFilename("Dockerfile"))
        assertEquals("text", CodeSyntaxHighlighter.langForFilename("README.md"))
    }

    @Test
    fun `Z2-A MobileFilesOps lists files, decodes UTF-8 chunks, flags binary NUL, and redacts Ask Agent prompt`() {
        val sampleText = "fun main() {\n    val key = \"sk_live_secret_1234567890\"\n}\n"
        val sampleB64 = Base64.getEncoder().encodeToString(sampleText.toByteArray(Charsets.UTF_8))
        val binaryB64 = Base64.getEncoder().encodeToString(byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x00, 0x0A))
        val capturedPrompts = mutableListOf<String>()

        withMockServer(
            handler = { method, inputJson ->
                val obj = json.parseToJsonElement(inputJson).jsonObject
                when (method) {
                    "file.list" -> """{"path":"src","entries":[{"name":"util","type":"directory","size":0},{"name":"Main.kt","type":"file","size":128}],"truncated":false}"""
                    "file.download" -> {
                        val path = obj["path"]?.jsonPrimitive?.content.orEmpty()
                        val b64 = if (path.endsWith(".png")) binaryB64 else sampleB64
                        """{"data":"$b64","offset":0,"length":52,"size":52,"eof":true}"""
                    }
                    "session.search" -> """{"sessions":[{"session_id":"sess-files","title":"Main Dev"}]}"""
                    "session.chat.send" -> {
                        capturedPrompts += obj["text"]?.jsonPrimitive?.content.orEmpty()
                        """{"ok":true}"""
                    }
                    else -> "{}"
                }
            },
        ) { rpc, profile ->
            val listed = MobileFilesOps.listFiles(rpc, profile, "ws-1", "src")
            assertEquals(2, listed.entries.size)
            assertTrue(listed.entries.first().isDir)

            val chunk = MobileFilesOps.downloadTextChunk(rpc, profile, "ws-1", "src/Main.kt")
            assertFalse(chunk.isBinary)
            assertEquals(sampleText, chunk.text)
            assertTrue(chunk.eof)

            val binChunk = MobileFilesOps.downloadTextChunk(rpc, profile, "ws-1", "assets/logo.png")
            assertTrue("PNG with NUL byte must be flagged binary", binChunk.isBinary)
            assertEquals("", binChunk.text)

            val ws = WorkspaceDto(workspaceId = "ws-1", name = "agent-studio", hostId = "h1", remoteRoot = "/repo")
            val (sid, title) = MobileFilesOps.sendFileQuestionToAgent(
                rpc = rpc,
                profile = profile,
                workspace = ws,
                filePath = "src/Main.kt",
                startLine = 1,
                endLine = 3,
                selectedLines = sampleText.lines(),
                question = "检查硬编码风险",
            )
            assertEquals("sess-files", sid)
            assertEquals("Main Dev", title)
            assertEquals(1, capturedPrompts.size)
            assertTrue(capturedPrompts.first().contains("src/Main.kt:L1-L3"))
            assertFalse("Ask Agent prompt must redact secret values", capturedPrompts.first().contains("sk_live_secret_1234567890"))
        }
    }

    @Test
    fun `Z2-B MobileWorkflowOps calls playbook and workflow RPCs, exposes redacted artifacts, and detects head drift`() {
        val seenMethods = mutableListOf<String>()
        var lastAllowDrift = false

        withMockServer(
            handler = { method, inputJson ->
                seenMethods += method
                val obj = json.parseToJsonElement(inputJson).jsonObject
                when (method) {
                    "playbook.list" -> """{"playbooks":[{"playbook_id":"default-general","name":"Default General","builtin":true,"stages":[{"id":"implement","name":"Implement","kind":"agent","role":"builder"},{"id":"verify","name":"Verify","kind":"verify_ro","role":"verifier"}],"constraints":{"max_budget_usd":10.0,"require_ro_verifier":true}}]}"""
                    "workflow.start" -> """{"idempotent_replay":false,"workflow":{"workflow_run_id":"wfr_1","op_id":"${obj["op_id"]?.jsonPrimitive?.content}","playbook_id":"default-general","goal":"Ship Z2","status":"running","started_at":"2027-01-02T12:00:00.000Z","updated_at":"2027-01-02T12:00:01.000Z","artifacts":{"_spent_usd":1.25,"summary":"token=ghp_1234567890abcdef1234567890"},"policy":{"effective_max_budget_usd":10.0},"stages":[{"stage_exec_id":"wfs_1","stage_id":"implement","stage_index":0,"kind":"agent","status":"running","attempt":1,"started_at":"2027-01-02T12:00:00.000Z"}]}}"""
                    "workflow.get" -> """{"workflow":{"workflow_run_id":"wfr_1","playbook_id":"default-general","goal":"Ship Z2","status":"sleeping_awaiting_human","started_at":"2027-01-02T12:00:00.000Z","updated_at":"2027-01-02T12:05:00.000Z","artifacts":{"_spent_usd":2.5,"notes":"Bearer supersecrettoken123"},"policy":{"effective_max_budget_usd":10.0},"stages":[{"stage_exec_id":"wfs_1","stage_id":"implement","stage_index":0,"kind":"agent","status":"completed","attempt":1,"remote_run_id":"run_9","started_at":"2027-01-02T12:00:00.000Z","finished_at":"2027-01-02T12:04:00.000Z"}]}}"""
                    "workflow.resume" -> {
                        lastAllowDrift = obj["allow_head_drift"]?.jsonPrimitive?.content == "true"
                        """{"workflow":{"workflow_run_id":"wfr_1","playbook_id":"default-general","goal":"Ship Z2","status":"running","stages":[]}}"""
                    }
                    "workflow.cancel" -> """{"workflow":{"workflow_run_id":"wfr_1","playbook_id":"default-general","goal":"Ship Z2","status":"cancelled","stages":[]}}"""
                    else -> "{}"
                }
            },
        ) { rpc, profile ->
            val pbs = MobileWorkflowOps.listPlaybooks(rpc, profile)
            assertEquals(1, pbs.size)
            assertEquals("default-general", pbs.first().playbookId)
            assertTrue(pbs.first().constraints.requireRoVerifier)

            val started = MobileWorkflowOps.startWorkflow(rpc, profile, "default-general", "Ship Z2", environmentId = "ws-1")
            assertEquals("wfr_1", started.workflow.workflowRunId)
            assertEquals(1.25, started.workflow.spentUsd, 0.001)
            val art = started.workflow.visibleArtifacts.toMap()
            assertFalse("Internal _spent_usd must be hidden from visibleArtifacts", art.containsKey("_spent_usd"))
            assertFalse("Artifact secrets must be redacted", art["summary"].orEmpty().contains("ghp_1234567890"))

            val detail = MobileWorkflowOps.getWorkflow(rpc, profile, "wfr_1")
            assertTrue(detail.isSleepingHuman)
            assertEquals("run_9", detail.stages.first().remoteRunId)

            val resumed = MobileWorkflowOps.resumeWorkflow(rpc, profile, "wfr_1", allowHeadDrift = true)
            assertTrue(lastAllowDrift)
            assertTrue(resumed.isActive)

            val cancelled = MobileWorkflowOps.cancelWorkflow(rpc, profile, "wfr_1")
            assertTrue(cancelled.isTerminal)
            assertEquals(listOf("playbook.list", "workflow.start", "workflow.get", "workflow.resume", "workflow.cancel"), seenMethods)
        }

        assertTrue(MobileWorkflowOps.isHeadDriftError(StudioRpcException("checkpoint-head-drift", "drift")))
        assertTrue(MobileWorkflowOps.isHeadDriftError("checkpoint-branch-drift"))
        assertFalse(MobileWorkflowOps.isHeadDriftError("budget-limit-exceeded"))
    }

    @Test
    fun `Z2-C WidgetStatusStore strips URLs and secrets, clamps counts, and formats relative time`() {
        val raw = WidgetStatusSnapshot(
            consoleName = "Prod https://10.0.0.1:3091/?token=abc123456789",
            sseState = "live",
            pendingApprovals = -3,
            activeRuns = 2,
            sleepingCheckpoints = -1,
            urgentTriage = 1,
            headline = "Bearer supersecretvalue999 sk_live_1234567890abcdef " + "x".repeat(120),
            updatedAtMs = -50L,
        )
        val safe = WidgetStatusStore.sanitizeWidgetSnapshot(raw)
        assertEquals("LIVE", safe.sseState)
        assertEquals(0, safe.pendingApprovals)
        assertEquals(2, safe.activeRuns)
        assertEquals(0, safe.sleepingCheckpoints)
        assertEquals(1, safe.urgentTriage)
        assertEquals(0L, safe.updatedAtMs)
        assertFalse("Widget name must not contain URL or token", safe.consoleName.contains("10.0.0.1"))
        assertFalse("Widget name must not contain token", safe.consoleName.contains("abc123456789"))
        assertFalse("Widget headline must not leak Bearer token", safe.headline.contains("supersecretvalue999"))
        assertFalse("Widget headline must not leak sk_live key", safe.headline.contains("sk_live_1234567890"))
        assertTrue("Widget headline capped <= 81 chars", safe.headline.length <= 81)

        assertEquals("未同步", WidgetStatusStore.formatRelativeTime(0L, 1_000_000L))
        assertEquals("刚刚", WidgetStatusStore.formatRelativeTime(990_000L, 1_000_000L))
        assertEquals("5 分钟前", WidgetStatusStore.formatRelativeTime(700_000L, 1_000_000L))
        assertEquals("在线", WidgetStatusStore.formatSseBadge("LIVE"))
    }
}
