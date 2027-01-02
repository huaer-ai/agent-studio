package ai.agentstudio.android

import ai.agentstudio.android.data.ChatImageMetaDto
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.data.WorkTaskDto
import ai.agentstudio.android.util.ApprovalAuditEventDto
import ai.agentstudio.android.util.ChatImageLoader
import ai.agentstudio.android.util.CodeSyntaxHighlighter
import ai.agentstudio.android.util.MobileTaskAutonomyOps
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
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64
import java.util.concurrent.atomic.AtomicInteger

/**
 * Wave X2 Android unit & wire-contract tests (X2-A..X2-C):
 * - Multi-language CodeSyntaxHighlighter tokenization & AnnotatedString spans
 * - Authenticated session.chat.image fetch + RAM-only LRU caching & console eviction
 * - Multica Task Autonomy RPCs (task.detail.get, task.subtask.mutate, task.comment.add, task.dispatch)
 * - Muse.ai Approval History RPC (audit.list category=approvals) & secret redaction
 */
class WaveX2AndroidSurpassTest {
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
                        .addHeader("Set-Cookie", "dsh_session=x2-cookie; Path=/; HttpOnly")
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
            val profile = ConsoleProfile(id = "c-x2", name = "WaveX2", origin = origin, token = "tok-x2")
            block(StudioRpcClient(), profile)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `CodeSyntaxHighlighter highlights Kotlin, Python, JSON, and Diff with length cap`() {
        val ktCode = """
            @Composable
            fun greet(name: String): Int {
                // hello
                val msg = "Hi ${'$'}name"
                return 42
            }
        """.trimIndent()
        val ktSpans = CodeSyntaxHighlighter.tokenize(ktCode, "kotlin")
        assertTrue(ktSpans.any { it.kind == "annotation" })
        assertTrue(ktSpans.any { it.kind == "keyword" })
        assertTrue(ktSpans.any { it.kind == "comment" })
        assertTrue(ktSpans.any { it.kind == "string" })
        assertTrue(ktSpans.any { it.kind == "number" })
        assertTrue(ktSpans.any { it.kind == "type" })

        val annotated = CodeSyntaxHighlighter.highlight(ktCode, "kotlin", dark = true)
        assertEquals(ktCode, annotated.text)
        assertTrue(annotated.spanStyles.isNotEmpty())

        val pySpans = CodeSyntaxHighlighter.tokenize("# comment\ndef run():\n    return True", "python")
        assertTrue(pySpans.any { it.kind == "comment" })
        assertTrue(pySpans.any { it.kind == "keyword" })

        val jsonSpans = CodeSyntaxHighlighter.tokenize("""{"ok": true, "count": 7, "name": "studio"}""", "json")
        assertTrue(jsonSpans.any { it.kind == "key" })
        assertTrue(jsonSpans.any { it.kind == "keyword" })
        assertTrue(jsonSpans.any { it.kind == "number" })
        assertTrue(jsonSpans.any { it.kind == "string" })

        val diffSpans = CodeSyntaxHighlighter.tokenize("@@ -1,2 +1,2 @@\n-old\n+new", "diff")
        assertTrue(diffSpans.any { it.kind == "diff_hunk" })
        assertTrue(diffSpans.any { it.kind == "diff_del" })
        assertTrue(diffSpans.any { it.kind == "diff_add" })

        val huge = "val x = 1\n".repeat(2500)
        val hugeAnnotated = CodeSyntaxHighlighter.highlight(huge, "kt", dark = true)
        assertEquals(huge.length, hugeAnnotated.text.length)
        assertTrue(hugeAnnotated.spanStyles.all { it.end <= 12_000 })
    }

    @Test
    fun `ChatImageLoader fetches session chat image once and serves LRU cache until cleared`() {
        ChatImageLoader.clearCache()
        val sampleBytes = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4)
        val b64 = Base64.getEncoder().encodeToString(sampleBytes)
        val hits = AtomicInteger(0)
        var capturedPayload: String = ""

        withMockServer(
            handler = { path, body ->
                assertTrue(path.endsWith("/agent-studio-rpc/session.chat.image"))
                hits.incrementAndGet()
                capturedPayload = body
                """{"session_id":"sess-img","seq":5,"index":1,"name":"shot.png","media_type":"image/png","data_base64":"$b64"}"""
            },
        ) { rpc, profile ->
            val first = ChatImageLoader.fetchHistoryImageBytes(rpc, profile, "sess-img", 5, 1)
            assertTrue(first.isSuccess)
            assertArrayEquals(sampleBytes, first.getOrThrow())
            assertEquals(1, hits.get())

            val parsedReq = json.parseToJsonElement(capturedPayload).jsonObject["payload"]!!.jsonObject
            assertEquals("sess-img", parsedReq["session_id"]?.jsonPrimitive?.content)
            assertEquals("5", parsedReq["seq"]?.jsonPrimitive?.content)
            assertEquals("1", parsedReq["index"]?.jsonPrimitive?.content)

            // Second call must hit RAM LRU cache with zero extra network requests
            val second = ChatImageLoader.fetchHistoryImageBytes(rpc, profile, "sess-img", 5, 1)
            assertTrue(second.isSuccess)
            assertArrayEquals(sampleBytes, second.getOrThrow())
            assertEquals(1, hits.get())

            // Console eviction drops cached bytes for removed console
            ChatImageLoader.clearConsole(profile.id)
            assertEquals(null, ChatImageLoader.getCached(profile.id, "sess-img", 5, 1))
        }
    }

    @Test
    fun `MobileTaskAutonomyOps round-trips detail, subtasks, comments, dispatch and approval history`() {
        val seenMethods = mutableListOf<String>()
        withMockServer(
            handler = { path, body ->
                val method = path.substringAfter("/agent-studio-rpc/")
                seenMethods += method
                val payload = json.parseToJsonElement(body).jsonObject["payload"]!!.jsonObject
                when (method) {
                    "task.detail.get" -> {
                        assertEquals("t-99", payload["task_id"]?.jsonPrimitive?.content)
                        """{
                          "task":{"task_id":"t-99","title":"Ship X2","status":"in_progress","priority":"high","assignee_label":"codex @ repo","subtask_total":2,"subtask_done":1,"comment_count":1},
                          "assignee":{"workspace_id":"ws-1","workspace_name":"repo","backend":"codex","model":"gpt-5","label":"codex @ repo"},
                          "auto_review_gate":true,
                          "subtasks":[{"id":"st-1","title":"Write tests","done":true},{"id":"st-2","title":"Deploy","done":false}],
                          "comments":[{"id":"cm-1","author_kind":"agent","author_label":"Codex","body":"Started run","run_id":"r-1","created_at":"2027-01-02T10:00:00Z"}],
                          "runs":[{"run_id":"r-1","session_id":"s-1","backend":"codex","model":"gpt-5","state":"completed","cost_usd":0.125,"last_text":"All tests pass"}],
                          "artifacts":[{"id":"art-1","label":"verify","text":"PASS 44/44"}],
                          "total_cost_usd":0.125
                        }"""
                    }
                    "task.subtask.mutate" -> {
                        assertEquals("add", payload["action"]?.jsonPrimitive?.content)
                        assertEquals("Verify APK", payload["title"]?.jsonPrimitive?.content)
                        """{"task_id":"t-99","subtasks":[{"id":"st-1","title":"Write tests","done":true},{"id":"st-3","title":"Verify APK","done":false}]}"""
                    }
                    "task.comment.add" -> {
                        assertEquals("Looks good", payload["body"]?.jsonPrimitive?.content)
                        """{"task_id":"t-99","comment":{"id":"cm-2","author_kind":"owner","author_label":"我","body":"Looks good"},"comments":[{"id":"cm-2","author_kind":"owner","author_label":"我","body":"Looks good"}]}"""
                    }
                    "task.dispatch" -> {
                        assertEquals("ws-1", payload["workspace_id"]?.jsonPrimitive?.content)
                        assertEquals("claude-code", payload["backend"]?.jsonPrimitive?.content)
                        assertEquals("true", payload["auto_review_gate"]?.jsonPrimitive?.content)
                        """{"task":{"task_id":"t-99","title":"Ship X2","status":"in_progress","session_id":"s-2"},"run_id":"r-2","session_id":"s-2","assignee":{"workspace_id":"ws-1","workspace_name":"repo","backend":"claude-code","label":"claude-code @ repo"}}"""
                    }
                    "audit.list" -> {
                        assertEquals("approvals", payload["category"]?.jsonPrimitive?.content)
                        """{"events":[{"event_id":"ev-1","action":"agent.control","resource_id":"run-7","outcome":"approved","details":{"decision":"allow","command":"curl -H 'Authorization: Bearer super_secret_tok_999' https://api.example.com"},"created_at":"2027-01-02T09:55:00Z"}],"has_more":true,"next_before_created_at":"2027-01-02T09:55:00Z","total_count":12}"""
                    }
                    else -> "{}"
                }
            },
        ) { rpc, profile ->
            val bundle = MobileTaskAutonomyOps.loadTaskDetail(rpc, profile, "t-99")
            assertEquals("codex @ repo", bundle.assignee?.label)
            assertEquals(2, bundle.subtasks.size)
            assertEquals(1, bundle.comments.size)
            assertEquals(1, bundle.runs.size)
            assertEquals(1, bundle.artifacts.size)
            assertEquals(0.125, bundle.totalCostUsd, 0.0001)

            val updatedSubs = MobileTaskAutonomyOps.mutateSubtask(rpc, profile, "t-99", "add", title = "Verify APK")
            assertEquals(2, updatedSubs.size)
            assertEquals("Verify APK", updatedSubs.last().title)

            val comments = MobileTaskAutonomyOps.addTaskComment(rpc, profile, "t-99", "Looks good")
            assertEquals("Looks good", comments.single().body)

            val dispatch = MobileTaskAutonomyOps.dispatchTaskAgent(rpc, profile, "t-99", "ws-1", "claude-code", extraPrompt = "Run CI", autoReviewGate = true)
            assertEquals("r-2", dispatch.runId)
            assertEquals("s-2", dispatch.sessionId)

            val history = MobileTaskAutonomyOps.loadApprovalHistory(rpc, profile, limit = 40)
            assertTrue(history.hasMore)
            assertEquals("2027-01-02T09:55:00Z", history.nextBeforeCreatedAt)
            val ev = history.events.single()
            assertEquals("已批准" to "ok", MobileTaskAutonomyOps.formatAuditBadge(ev))
            val redacted = MobileTaskAutonomyOps.formatAuditSummary(ev)
            assertFalse("Approval history summary must strip Bearer secrets", redacted.contains("super_secret_tok_999"))
            assertTrue(redacted.contains("[REDACTED]"))
        }
        assertEquals(listOf("task.detail.get", "task.subtask.mutate", "task.comment.add", "task.dispatch", "audit.list"), seenMethods)
    }

    @Test
    fun `WorkTaskDto and ChatImageMetaDto deserialize Wave X1 enriched metadata`() {
        val task = json.decodeFromString(
            WorkTaskDto.serializer(),
            """{"task_id":"t-1","title":"Check","status":"waiting_human","assignee_label":"codex @ app","subtask_total":4,"subtask_done":3,"comment_count":5}""",
        )
        assertEquals("codex @ app", task.assigneeLabel)
        assertEquals(4, task.subtaskTotal)
        assertEquals(3, task.subtaskDone)
        assertEquals(5, task.commentCount)

        val img = json.decodeFromString(
            ChatImageMetaDto.serializer(),
            """{"index":2,"name":"ui.png","media_type":"image/png","attachment_id":"att-2"}""",
        )
        assertEquals(2, img.index)
        assertEquals("att-2", img.attachmentId)

        val ev = ApprovalAuditEventDto(
            eventId = "e2",
            action = "checkpoint.resume",
            outcome = "ok",
            details = buildJsonObject { put("title", "Deploy staging") },
            createdAt = "2027-01-02T10:00:00Z",
        )
        assertEquals("检查点已恢复" to "accent", MobileTaskAutonomyOps.formatAuditBadge(ev))
        assertEquals("Deploy staging", MobileTaskAutonomyOps.formatAuditSummary(ev))
    }
}
