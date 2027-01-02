package ai.agentstudio.android

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.data.StudioRpcException
import ai.agentstudio.android.service.WidgetStatusSnapshot
import ai.agentstudio.android.service.WidgetStatusStore
import ai.agentstudio.android.util.MarkdownParser
import ai.agentstudio.android.util.MobileFilesOps
import ai.agentstudio.android.util.MobileInboxParityOps
import ai.agentstudio.android.util.MobileWorkflowOps
import ai.agentstudio.android.util.OfflineOutboxStore
import ai.agentstudio.android.util.OutboxItem
import ai.agentstudio.android.util.QuietHoursConfig
import ai.agentstudio.android.util.VoiceTtsController
import ai.agentstudio.android.util.Vt100ScreenBuffer
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.LinkAnnotation
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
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
import java.io.IOException
import java.util.Base64

/**
 * Wave AA2 Android pure-JVM unit & wire-contract tests (zero android.content.Intent/Uri):
 * - AA2-0: Workflow ISO-8601 String timestamps, Widget extended URL strip, UTF-8 byte-stream chunk concat + version
 * - AA2-A: 2D VT100 terminal emulator (cursor addressing, erase, alt-screen ?1049h/l, split ESC chunks, SGR colors)
 * - AA2-B: Persistent OfflineOutboxStore helpers, Zero-GMS VoiceTtsController sanitizer, safe clickable LinkAnnotation.Url
 * - AA2-C: 7-bucket inbox.summary parity, agent.mark_read, git.branches/switch, file.search, CAS file.upload, quiet hours
 */
class WaveAA2AndroidSuperAppTest {
    private val json = Json { ignoreUnknownKeys = true }

    private fun withMockServer(
        handler: (method: String, inputJson: String) -> Pair<Int, String>,
        block: suspend (StudioRpcClient, ConsoleProfile) -> Unit,
    ) = runBlocking {
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                if (path.startsWith("/?token=")) {
                    return MockResponse().setResponseCode(200)
                        .addHeader("Set-Cookie", "dsh_session=aa2-cookie; Path=/; HttpOnly")
                        .setBody("ok")
                }
                val body = request.body.readUtf8()
                val reqObj = json.parseToJsonElement(body).jsonObject
                val method = reqObj["method"]?.jsonPrimitive?.content.orEmpty()
                val inputJson = reqObj["payload"]?.toString() ?: "{}"
                val (code, respBody) = handler(method, inputJson)
                return MockResponse().setResponseCode(code).setBody(respBody)
            }
        }
        server.start()
        try {
            val origin = server.url("/").toString().trimEnd('/')
            val profile = ConsoleProfile(id = "c-aa2", name = "WaveAA2", origin = origin, token = "tok-aa2")
            block(StudioRpcClient(), profile)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `AA2-A Vt100ScreenBuffer handles 2D cursor moves, erase, alt-screen 1049, split ESC, and SGR colors`() {
        val vt = Vt100ScreenBuffer(cols = 40, rows = 6, maxScrollback = 50)
        // Normal output + charset designation ESC ( B (must not print 'B')
        vt.feed("hello\u001B(B world\r\nsecond line")
        assertTrue(vt.plainText().startsWith("hello world\nsecond line"))

        // Cursor positioning & overwrite + erase to end of line
        vt.feed("\u001B[1;7HVT100\u001B[K")
        assertEquals("hello VT100", vt.plainText().lines().first())

        // Enter alternate screen (vim/htop), draw overlay, then exit back to primary buffer
        vt.feed("\u001B[?1049h\u001B[2;3H\u001B[1;38;2;255;128;0mVIM-MODE\u001B[0m")
        assertTrue(vt.inAltScreen)
        val altRendered = vt.renderAnnotatedString(Color.White)
        assertTrue(altRendered.text.contains("VIM-MODE"))
        assertTrue("Expected truecolor SGR span in alt screen", altRendered.spanStyles.isNotEmpty())

        vt.feed("\u001B[?1049l")
        assertFalse(vt.inAltScreen)
        assertEquals("hello VT100", vt.plainText().lines().first())

        // Split escape sequence across two feed() calls must not corrupt text
        vt.feed("\r\n\u001B[32")
        vt.feed("mOK-SPLIT\u001B[0m")
        assertTrue(vt.plainText().contains("OK-SPLIT"))
    }

    @Test
    fun `AA2-B OfflineOutboxStore deduplicates, caps at MAX_ITEMS, redacts errors, and classifies transient errors`() {
        var list = emptyList<OutboxItem>()
        val item1 = OutboxItem(id = "ob-1", consoleId = "c1", kind = OfflineOutboxStore.KIND_CHAT_SEND, targetId = "s1", body = "hi")
        list = OfflineOutboxStore.enqueueInto(list, item1)
        list = OfflineOutboxStore.enqueueInto(list, item1.copy(body = "hi updated"))
        assertEquals(1, list.size)
        assertEquals("hi updated", list.first().body)

        list = OfflineOutboxStore.markAttemptIn(list, "ob-1", "failed Bearer supersecret999999")
        assertEquals(1, list.first().attempts)
        assertFalse(list.first().lastError.orEmpty().contains("supersecret999999"))

        val roundTrip = OfflineOutboxStore.decodeList(OfflineOutboxStore.encodeList(list))
        assertEquals(list, roundTrip)

        var big = list
        for (i in 1..80) {
            big = OfflineOutboxStore.enqueueInto(big, OutboxItem(id = "ob-x-$i", consoleId = "c1", kind = OfflineOutboxStore.KIND_TASK_CREATE, title = "T$i"))
        }
        assertEquals(OfflineOutboxStore.MAX_ITEMS, big.size)

        assertTrue(OfflineOutboxStore.isQueueableOfflineError(IOException("timeout")))
        assertTrue(OfflineOutboxStore.isQueueableOfflineError(StudioRpcException("unavailable", "503", httpStatus = 503)))
        assertFalse(OfflineOutboxStore.isQueueableOfflineError(StudioRpcException("unauthorized", "401", httpStatus = 401)))
        assertFalse(OfflineOutboxStore.isQueueableOfflineError(StudioRpcException("invalid-input", "400", httpStatus = 400)))
    }

    @Test
    fun `AA2-B VoiceTtsController strips code fences and secrets, and MarkdownParser attaches safe LinkAnnotation only`() {
        val rawMd = """
            已完成修复！详见 [PR #449](https://github.com/huaer-ai/agent-studio/pull/449)
            ```kotlin
            val token = "sk_live_secret_1234567890"
            ```
            状态 Bearer mysecrettoken12345 已脱敏。
        """.trimIndent()
        val speech = VoiceTtsController.prepareSpeechText(rawMd)
        assertTrue(VoiceTtsController.containsCjk(speech))
        assertTrue(speech.contains("PR #449"))
        assertTrue(speech.contains("代码片段已略"))
        assertFalse(speech.contains("sk_live_secret_1234567890"))
        assertFalse(speech.contains("mysecrettoken12345"))
        assertFalse(speech.contains("https://"))

        val safeMd = MarkdownParser.formatInline(
            "看 [文档](https://example.com/docs) 与裸链 https://studio.local/app. 以及 [恶意](javascript:alert(1))",
            Color.DarkGray,
            Color.Blue,
        )
        val links = safeMd.getLinkAnnotations(0, safeMd.length)
        assertEquals(2, links.size)
        val urls = links.map { (it.item as LinkAnnotation.Url).url }
        assertTrue(urls.contains("https://example.com/docs"))
        assertTrue(urls.contains("https://studio.local/app"))
        assertFalse(urls.any { it.startsWith("javascript:") })
    }

    @Test
    fun `AA2-0 and AA2-C MobileFilesOps handles split UTF-8 CJK chunks, version, file search, and CAS file upload`() {
        val cjkText = "你好世界🚀Agent Studio 代码编辑测试\n第二行内容"
        val fullBytes = cjkText.toByteArray(Charsets.UTF_8)
        // Deliberately split right inside a 3-byte CJK / 4-byte emoji UTF-8 sequence!
        val splitIdx = 7
        val part1 = fullBytes.copyOfRange(0, splitIdx)
        val part2 = fullBytes.copyOfRange(splitIdx, fullBytes.size)
        val seenVersions = mutableListOf<String>()
        val uploadCalls = mutableListOf<String>()
        var uploadedB64 = ""

        withMockServer(
            handler = { method, inputJson ->
                val obj = json.parseToJsonElement(inputJson).jsonObject
                when (method) {
                    "file.download" -> {
                        val off = obj["offset"]?.jsonPrimitive?.content?.toLongOrNull() ?: 0L
                        obj["version"]?.jsonPrimitive?.content?.let { seenVersions += it }
                        val slice = if (off == 0L) part1 else part2
                        val eof = off > 0L
                        val b64 = Base64.getEncoder().encodeToString(slice)
                        200 to """{"result":{"ok":true,"value":{"data":"$b64","offset":$off,"length":${slice.size},"size":${fullBytes.size},"version":"v-42","eof":$eof}}}"""
                    }
                    "file.search" -> {
                        200 to """{"result":{"ok":true,"value":{"query":"Studio","files":["src/App.kt"],"matches":[{"path":"src/App.kt","line":12,"text":"val name = \"Studio\""}],"truncated":false}}}"""
                    }
                    "file.upload.begin" -> {
                        uploadCalls += "begin:${obj["path"]?.jsonPrimitive?.content}/${obj["name"]?.jsonPrimitive?.content}:overwrite=${obj["overwrite"]?.jsonPrimitive?.content}"
                        200 to """{"result":{"ok":true,"value":{"upload_id":"up-1","chunk_bytes":65536}}}"""
                    }
                    "file.upload.chunk" -> {
                        uploadCalls += "chunk"
                        uploadedB64 += obj["data"]?.jsonPrimitive?.content.orEmpty()
                        200 to """{"result":{"ok":true,"value":{"written":10}}}"""
                    }
                    "file.upload.commit" -> {
                        uploadCalls += "commit"
                        200 to """{"result":{"ok":true,"value":{"size":18}}}"""
                    }
                    else -> 200 to """{"result":{"ok":true,"value":{}}}"""
                }
            },
        ) { rpc, profile ->
            val c1 = MobileFilesOps.downloadTextChunk(rpc, profile, "ws-1", "docs/readme.txt", offset = 0L)
            assertFalse(c1.eof)
            assertEquals(JsonPrimitive("v-42"), c1.version)

            val c2 = MobileFilesOps.downloadTextChunk(rpc, profile, "ws-1", "docs/readme.txt", offset = c1.length.toLong(), version = c1.version)
            assertTrue(c2.eof)
            assertEquals(listOf("v-42"), seenVersions)

            val (combinedText, isBin) = MobileFilesOps.decodeUtf8Bytes(c1.rawBytes + c2.rawBytes)
            assertFalse(isBin)
            assertEquals(cjkText, combinedText)

            val search = MobileFilesOps.searchWorkspace(rpc, profile, "ws-1", "Studio")
            assertEquals(listOf("src/App.kt"), search.files)
            assertEquals(12, search.matches.first().line)

            val written = MobileFilesOps.saveFileCas(rpc, profile, "ws-1", "src/App.kt", "fun ok() = true\n", expectedVersion = JsonPrimitive("v-42"))
            assertEquals(18L, written)
            assertEquals(2, seenVersions.size)
            assertEquals(listOf("begin:src/App.kt:overwrite=true", "chunk", "commit"), uploadCalls)
            assertEquals("fun ok() = true\n", String(Base64.getDecoder().decode(uploadedB64), Charsets.UTF_8))
        }
    }

    @Test
    fun `AA2-0 and AA2-C WidgetStatusStore strips custom schemes, QuietHours wraps midnight, and MobileInboxParityOps parses 7 buckets and branches`() {
        val snap = WidgetStatusStore.sanitizeWidgetSnapshot(
            WidgetStatusSnapshot(
                consoleName = "Box agentstudio://pair?token=secret123",
                headline = "wss://10.0.0.1/term ssh://root@host/repo ok",
            ),
        )
        assertFalse(snap.consoleName.contains("secret123"))
        assertFalse(snap.headline.contains("10.0.0.1"))
        assertFalse(snap.headline.contains("root@host"))

        val qh = QuietHoursConfig(enabled = true, startHour = 23, endHour = 7)
        assertTrue(qh.isQuietAtHour(23))
        assertTrue(qh.isQuietAtHour(2))
        assertFalse(qh.isQuietAtHour(7))
        assertFalse(qh.isQuietAtHour(14))

        val seenMethods = mutableListOf<String>()
        withMockServer(
            handler = { method, _ ->
                seenMethods += method
                when (method) {
                    "inbox.summary" -> 200 to """{"result":{"ok":true,"value":{"prs":[{"binding_id":"pb_1","pr_number":449,"repo":"huaer-ai/agent-studio","branch":"feat/aa1","ci_state":"failing","state":"open"}],"tasks":[{"task_id":"t_1","title":"Review AA2","status":"waiting_human","session_id":"sess-1"}],"unread":[{"run_id":"r_1","backend":"codex","state":"completed","label":"Build green","session_id":"sess-2"}],"autopilot":[{"ap_run_id":"ap_1","state":"awaiting_human","summary":"Ready"}],"unread_total":1}}}"""
                    "git.branches" -> 200 to """{"result":{"ok":true,"value":{"branches":[{"name":"main","ref":"refs/heads/main","remote":false,"current":true,"commit":"1d75615","subject":"Merge Wave Z2"}]}}}"""
                    "git.switch" -> 200 to """{"result":{"ok":true,"value":{"repository":true}}}"""
                    "agent.mark_read" -> 200 to """{"result":{"ok":true,"value":{"run":{"run_id":"r_1"}}}}"""
                    else -> 200 to """{"result":{"ok":true,"value":{}}}"""
                }
            },
        ) { rpc, profile ->
            val parity = MobileInboxParityOps.loadParitySummary(rpc, profile)
            assertEquals(1, parity.prs.size)
            assertEquals(449, parity.prs.first().prNumber)
            assertEquals(1, parity.tasks.size)
            assertEquals(1, parity.unread.size)
            assertEquals(1, parity.autopilot.size)
            assertEquals(4, parity.extraCount)

            MobileInboxParityOps.markRunRead(rpc, profile, "r_1")
            val branches = MobileInboxParityOps.listBranches(rpc, profile, "ws-1")
            assertEquals("main", branches.first().name)
            MobileInboxParityOps.switchBranch(rpc, profile, "ws-1", "feat/new", create = true)
            assertEquals(listOf("inbox.summary", "agent.mark_read", "git.branches", "git.switch"), seenMethods)
        }
    }

    @Test
    fun `AA2-0 MobileWorkflowOps decodes real backend ISO-8601 String timestamps without crash`() {
        withMockServer(
            handler = { method, _ ->
                if (method == "workflow.list") {
                    200 to """{"result":{"ok":true,"value":{"workflows":[{"workflow_run_id":"wfr_iso","playbook_id":"default-general","goal":"ISO test","status":"completed","started_at":"2027-01-02T14:00:00.000Z","finished_at":"2027-01-02T14:05:12.000Z","updated_at":"2027-01-02T14:05:12.000Z","stages":[{"stage_exec_id":"s1","stage_id":"implement","stage_index":0,"kind":"agent","status":"completed","started_at":"2027-01-02T14:00:01.000Z","finished_at":"2027-01-02T14:05:10.000Z"}]}]}}}"""
                } else {
                    200 to """{"result":{"ok":true,"value":{}}}"""
                }
            },
        ) { rpc, profile ->
            val list = MobileWorkflowOps.listWorkflows(rpc, profile)
            assertEquals(1, list.size)
            assertEquals("2027-01-02T14:00:00.000Z", list.first().startedAt)
            assertEquals("2027-01-02T14:05:10.000Z", list.first().stages.first().finishedAt)
        }
    }
}
