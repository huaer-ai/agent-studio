package ai.agentstudio.android

import androidx.compose.ui.graphics.Color
import ai.agentstudio.android.data.AgentRunDto
import ai.agentstudio.android.data.ApprovalOpId
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.InboxSnapshot
import ai.agentstudio.android.data.PendingApprovalDto
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.util.AnsiTextParser
import ai.agentstudio.android.util.AppUpdater
import ai.agentstudio.android.util.ConsoleChannel
import ai.agentstudio.android.util.ConsoleChannelStore
import ai.agentstudio.android.util.DiffHunkParser
import ai.agentstudio.android.util.DiffLineKind
import ai.agentstudio.android.util.LocalSnapshotCache
import ai.agentstudio.android.util.MarkdownParser
import ai.agentstudio.android.util.MdBlock
import ai.agentstudio.android.util.MobileMoatOps
import ai.agentstudio.android.util.MobileWireOps
import ai.agentstudio.android.util.TerminalWsClient
import ai.agentstudio.android.util.TerminalWsEvent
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
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Wave S live-schema wire-contract & branch utility test suite.
 * Uses exact server response payloads from packages/dsh-agent-studio/ to prevent mock drift.
 */
class WaveSWireContractTest {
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
                        .addHeader("Set-Cookie", "dsh_session=live-cookie; Path=/; HttpOnly")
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
            val profile = ConsoleProfile(id = "c1", name = "Test", origin = origin, token = "tok-secret")
            block(StudioRpcClient(), profile)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `real server schemas for approval, git, terminal, preview, memory, schedule and triage all align`() {
        val capturedPayloads = mutableMapOf<String, String>()
        withMockServer(
            handler = { path, body ->
                capturedPayloads[path] = body
                when {
                    path.endsWith("/agent.list") -> """{"runs":[{"run_id":"r1","environment_id":"e1","backend":"codex","state":"running","pending_approval_id":"ap1","pending_approval":{"approval_id":"ap1","tool_name":"shell","summary":"Run tests","detail_text":"npm test"}}]}"""
                    path.endsWith("/triage.list") -> """{"items":[{"triage_id":"t1","priority":"urgent","state":"open","title":"CI failed","summary":"unit failed"}]}"""
                    path.endsWith("/checkpoint.list") -> """{"checkpoints":[]}"""
                    path.endsWith("/git.status") -> """{"repository":true,"branch":{"head":"feat/wave-s","oid":"abc1234","upstream":"origin/feat/wave-s","ahead":1,"behind":0,"detached":false},"entries":[{"path":"src/a.kt","index":"M","worktree":"M","kind":"modified","staged":true,"unstaged":true},{"path":"new.txt","index":".","worktree":"?","kind":"untracked","staged":false,"unstaged":true}]}"""
                    path.endsWith("/git.diff") -> """{"path":"src/a.kt","staged":false,"text":"--- a/src/a.kt\n+++ b/src/a.kt\n@@ -1,2 +1,3 @@\n val a = 1\n+++x\n val b = 2\n","truncated":false}"""
                    path.endsWith("/terminal.read") -> """{"terminal":{"term_id":"tm1","state":"running","last_seq":5},"chunks":[{"seq":4,"data":"hello "},{"seq":5,"data":"world\n"}],"reset":false}"""
                    path.endsWith("/preview.list") -> """[{"preview_id":"pv1","workspace_id":"w1","target_port":3000,"url":"/agent-studio-preview/pv1/"}]"""
                    path.endsWith("/memory.list") -> """{"entries":[{"memory_id":"m1","scope":"global","category":"preference","key":"assistant_soul","value":"Concise"}]}"""
                    path.endsWith("/assistant.schedule.list") -> """{"available":true,"schedules":[{"schedule_id":"sc1","title":"Daily","prompt":"Check PRs","active":true,"schedule_label":"Every 60m"},{"schedule_id":"sc2","title":"Nightly","prompt":"Audit","active":false}]}"""
                    path.endsWith("/assistant.home.open") -> """{"session_id":"home-1"}"""
                    path.endsWith("/assistant.patrol.status") -> """{"patrol":{"enabled":true,"interval_minutes":15}}"""
                    path.endsWith("/session.search") -> """{"sessions":[]}"""
                    else -> """{"ok":true}"""
                }
            },
        ) { rpc, profile ->
            val repo = StudioRepository(rpc)
            // 1. Inbox approval detail + allow normalization + unified canonical SHA-256 op_id (I24/Q23)
            val inbox = repo.loadInbox(profile)
            assertEquals(1, inbox.pendingApprovalRuns.size)
            assertEquals("shell", inbox.pendingApprovalRuns[0].pendingApproval?.tool)
            assertEquals("npm test", inbox.pendingApprovalRuns[0].pendingApproval?.command)

            repo.decideApproval(profile, "r1", "ap1", "approve")
            val approvePayload = Json.parseToJsonElement(capturedPayloads["/agent-studio-rpc/agent.control"]!!)
                .jsonObject["payload"]!!.jsonObject
            assertEquals("allow", approvePayload["decision"]?.jsonPrimitive?.content)
            val expectedOpId = ApprovalOpId.forApproval("r1", "ap1", "allow")
            assertEquals(expectedOpId, approvePayload["op_id"]?.jsonPrimitive?.content)
            assertEquals(expectedOpId, MobileWireOps.deterministicApprovalOpId("r1", "ap1", "approve"))
            assertTrue(expectedOpId.startsWith("android:"))
            assertEquals(48, expectedOpId.length)

            // 2. Triage resolve sends `state`, not `resolution`
            repo.resolveTriage(profile, "t1", "archived")
            val triagePayload = Json.parseToJsonElement(capturedPayloads["/agent-studio-rpc/triage.resolve"]!!)
                .jsonObject["payload"]!!.jsonObject
            assertEquals("dismissed", triagePayload["state"]?.jsonPrimitive?.content)
            assertFalse(triagePayload.containsKey("resolution"))

            // 3. Git status object branch + dual staged/unstaged split + untracked kind
            val gitStatus = repo.loadGitStatus(profile, "w1")
            assertEquals("feat/wave-s", gitStatus.branch)
            assertEquals(3, gitStatus.allFiles.size)
            assertTrue(gitStatus.allFiles.any { it.path == "src/a.kt" && it.staged })
            assertTrue(gitStatus.allFiles.any { it.path == "src/a.kt" && !it.staged })
            assertTrue(gitStatus.allFiles.any { it.path == "new.txt" && it.untracked })

            // 4. Git diff parses `text` field
            val diff = repo.loadGitDiff(profile, "w1", "src/a.kt")
            assertTrue(diff.unifiedDiff.contains("+++x"))

            // 5. Terminal read parses `chunks` array
            val term = repo.readTerminal(profile, "tm1", afterSeq = 3)
            assertEquals("hello world\n", term.content)
            assertEquals(5, term.seq)
            assertFalse(term.closed)

            // 6. Preview list parses top-level JSON array
            val previews = repo.listPreviews(profile, "w1")
            assertEquals(1, previews.size)
            assertEquals(3000, previews[0].targetPort)

            // 7. Assistant memories (`entries`) & schedules (`schedule_id`/`active`/`every`/`interval_minutes`)
            val assistant = repo.loadAssistant(profile)
            assertEquals(1, assistant.memories.size)
            assertEquals("Concise", assistant.memories[0].value)
            assertEquals(2, assistant.schedules.size)
            assertEquals("sc1", assistant.schedules[0].id)
            assertTrue(assistant.schedules[0].enabled)
            assertEquals("sc2", assistant.schedules[1].id)
            assertFalse(assistant.schedules[1].enabled)

            repo.createSchedule(profile, "Ping", "Check status", 30)
            val createSchedPayload = Json.parseToJsonElement(capturedPayloads["/agent-studio-rpc/assistant.schedule.create"]!!)
                .jsonObject["payload"]!!.jsonObject
            assertEquals("every", createSchedPayload["kind"]?.jsonPrimitive?.content)
            assertEquals("30", createSchedPayload["interval_minutes"]?.jsonPrimitive?.content)

            repo.toggleSchedule(profile, "sc1", false)
            val toggleSchedPayload = Json.parseToJsonElement(capturedPayloads["/agent-studio-rpc/assistant.schedule.update"]!!)
                .jsonObject["payload"]!!.jsonObject
            assertEquals("sc1", toggleSchedPayload["schedule_id"]?.jsonPrimitive?.content)
            assertEquals("false", toggleSchedPayload["active"]?.jsonPrimitive?.content)
        }
    }

    @Test
    fun `security guards block HTTPS-to-HTTP failover downgrade, unsafe URLs, and unredacted secrets`() {
        assertFalse(ConsoleChannelStore.isSafeFailoverTarget("https://studio.example.com", "http://192.168.1.50:3091"))
        assertTrue(ConsoleChannelStore.isSafeFailoverTarget("https://studio.example.com", "https://backup.example.com"))
        assertTrue(ConsoleChannelStore.isSafeFailoverTarget("http://10.0.0.5:3091", "http://10.0.0.6:3091"))

        val filtered = ConsoleChannelStore.filterAutoFailoverCandidates(
            activeOrigin = "https://studio.example.com",
            channels = listOf(
                ConsoleChannel("https://studio.example.com", "primary"),
                ConsoleChannel("http://192.168.1.50:3091", "lan"),
                ConsoleChannel("https://backup.example.com", "backup"),
            ),
            excludeOrigin = "https://studio.example.com",
        )
        assertEquals(listOf("https://backup.example.com"), filtered.map { it.origin })

        assertTrue(MobileWireOps.isSafeHttpUrl("https://github.com/org/repo/pull/1"))
        assertFalse(MobileWireOps.isSafeHttpUrl("javascript:alert(1)"))
        assertFalse(MobileWireOps.isSafeHttpUrl("intent://evil"))

        assertEquals("https://example.com:443", MobileWireOps.canonicalOrigin("https://example.com/a"))
        assertNotEquals(
            MobileWireOps.canonicalOrigin("https://example.com:443"),
            MobileWireOps.canonicalOrigin("http://example.com:8080"),
        )

        val scrubbed = MobileWireOps.redactSecrets(
            "curl -H 'Authorization: Bearer secret_token_123456' https://u:pass@host/?api_key=abc glpat-abcdefghijklm OPENAI_API_KEY=sk-1234567890abcdef",
            400,
        )
        assertFalse(scrubbed.contains("secret_token_123456"))
        assertFalse(scrubbed.contains("u:pass"))
        assertFalse(scrubbed.contains("glpat-"))
        assertFalse(scrubbed.contains("sk-1234567890abcdef"))
        assertEquals("", MobileWireOps.redactSecrets("anything", 0))

        val sanitizedInbox = LocalSnapshotCache.sanitizeInboxForCache(
            InboxSnapshot(
                pendingApprovalRuns = listOf(
                    AgentRunDto(
                        runId = "r1",
                        pendingApproval = PendingApprovalDto(command = "export GITHUB_TOKEN=ghp_1234567890abcdef"),
                    ),
                ),
            ),
        )
        val cachedCmd = sanitizedInbox.pendingApprovalRuns.first().pendingApproval?.command.orEmpty()
        assertFalse(cachedCmd.contains("ghp_1234567890abcdef"))
    }

    @Test
    fun `diff hunk, ANSI 256-color and Markdown parsers handle real edge cases`() {
        val diff = "--- a/foo.cpp\n+++ b/foo.cpp\n@@ -1,2 +1,3 @@\n int x = 0;\n+++x;\n---y;\n"
        val hunks = DiffHunkParser.parse(diff)
        assertEquals(1, hunks.size)
        assertEquals(DiffLineKind.ADD, hunks[0].lines[1].kind)
        assertEquals(DiffLineKind.DEL, hunks[0].lines[2].kind)
        val casHash = DiffHunkParser.computeHunkCasHash(diff, 0)
        assertNotNull(casHash)
        assertEquals(24, casHash!!.length)

        val ansi = AnsiTextParser.toAnnotatedString("old\u001B[2J\u001B[38;5;31mprogress 10%\rprogress 100%\u001B[0m", Color.White)
        assertEquals("progress 100%", ansi.text)
        assertTrue(ansi.spanStyles.isNotEmpty())

        val md = MarkdownParser.parseBlocks(
            "# Title\n---\n- [x] Done\n| A | B |\n| - | - |\n| 1 | 2 |\nCheck [docs](https://example.com) and ~~old~~",
        )
        assertTrue(md.any { it is MdBlock.Heading })
        assertTrue(md.any { it is MdBlock.Divider })
        assertTrue(md.any { it is MdBlock.TaskItem && it.checked })
        assertTrue(md.any { it is MdBlock.Table && it.headers == listOf("A", "B") && it.rows.size == 1 })
        val inline = MarkdownParser.formatInline("See [link](https://example.com) ~~del~~", Color.Gray, Color.Blue)
        assertEquals("See link del", inline.text)
    }

    @Test
    fun `Wave T terminal WS URL and frame parser and self-hosted APK release checker work end-to-end`() {
        assertEquals(
            "wss://studio.example.com/agent-studio-terminal/ws?term_id=term_1&after_seq=12",
            TerminalWsClient.buildWsUrl("https://studio.example.com/", "term_1", 12),
        )
        assertEquals(
            "ws://10.0.0.2:3091/agent-studio-terminal/ws?term_id=t%201&after_seq=0",
            TerminalWsClient.buildWsUrl("http://10.0.0.2:3091", "t 1", -3),
        )

        val initEv = TerminalWsClient.parseFrame(
            """{"type":"init","terminal":{"term_id":"t1","state":"running","last_seq":4,"detected_port":3000},"chunks":[{"seq":3,"data":"hi "},{"seq":4,"data":"pty"}]}""",
        ) as TerminalWsEvent.Init
        assertEquals("hi pty", initEv.content)
        assertEquals(4, initEv.lastSeq)
        assertTrue(initEv.running)
        assertEquals(3000, initEv.detectedPort)

        val chunkEv = TerminalWsClient.parseFrame(
            """{"type":"chunk","seq":5,"data":"listening\n","detected_port":5173}""",
        ) as TerminalWsEvent.Chunk
        assertEquals(5, chunkEv.seq)
        assertEquals("listening\n", chunkEv.data)
        assertEquals(5173, chunkEv.detectedPort)

        val exitEv = TerminalWsClient.parseFrame(
            """{"type":"exit","terminal":{"exit_code":0,"signal":null}}""",
        ) as TerminalWsEvent.Exited
        assertEquals(0, exitEv.exitCode)

        val unsafeMeta = AppUpdater.parseReleaseJson(
            """{"available":true,"version_code":300,"version_name":"0.2.200-lite","size_bytes":2500000,"sha256":"ABCDEF","download_path":"//evil.example/a.apk"}""",
        )
        assertEquals("/agent-studio/android.apk", unsafeMeta.downloadPath)
        assertEquals("abcdef", unsafeMeta.sha256)
        assertTrue(AppUpdater.isNewerRelease(250, unsafeMeta))
        assertFalse(AppUpdater.isNewerRelease(300, unsafeMeta))

        // Live MockWebServer check for /agent-studio/android-release.json with cookie auth
        runBlocking {
            val server = MockWebServer()
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val p = request.path.orEmpty()
                    if (p.startsWith("/?token=")) {
                        return MockResponse().setResponseCode(200)
                            .addHeader("Set-Cookie", "dsh_session=ok; Path=/; HttpOnly")
                            .setBody("ok")
                    }
                    if (p == "/agent-studio/android-release.json") {
                        return MockResponse().setResponseCode(200).setBody(
                            """{"available":true,"version_code":999,"version_name":"0.2.899-lite","filename":"app.apk","size_bytes":2400000,"sha256":"${"a".repeat(64)}","download_path":"/agent-studio/android.apk"}""",
                        )
                    }
                    return MockResponse().setResponseCode(404)
                }
            }
            server.start()
            try {
                val origin = server.url("/").toString().trimEnd('/')
                val profile = ConsoleProfile(id = "c-upd", name = "Upd", origin = origin, token = "tok")
                val rel = AppUpdater.checkRelease(StudioRpcClient(), profile)
                assertTrue(rel.available)
                assertEquals(999, rel.versionCode)
                assertEquals("0.2.899-lite", rel.versionName)
                assertEquals("a".repeat(64), rel.sha256)
            } finally {
                server.shutdown()
            }
        }
    }

    @Test
    fun `Wave U1 enforces tokenless readyz probe, fail-closed loaders, and real triage promote RPC`() {
        runBlocking {
            // 1. Tokenless /readyz probe (SEC-P0-2): never sends /?token=
            val probeServer = MockWebServer()
            val probePaths = mutableListOf<String>()
            probeServer.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val p = request.path.orEmpty()
                    probePaths += p
                    return if (p == "/readyz") {
                        MockResponse().setResponseCode(200).setBody("""{"ok":true,"status":"ready"}""")
                    } else {
                        MockResponse().setResponseCode(404)
                    }
                }
            }
            probeServer.start()
            try {
                val origin = probeServer.url("/").toString().trimEnd('/')
                val res = ConsoleChannelStore.probeOriginUnauthenticated(
                    rpc = StudioRpcClient(),
                    activeOrigin = origin,
                    channel = ConsoleChannel(origin = origin, label = "LAN"),
                )
                assertTrue(res.reachable)
                assertEquals(listOf("/readyz"), probePaths)
                assertTrue(probePaths.none { it.contains("token=") })
                // Also verify HTTPS->HTTP downgrade is refused by default
                val blocked = ConsoleChannelStore.probeOriginUnauthenticated(
                    rpc = StudioRpcClient(),
                    activeOrigin = "https://studio.example.com",
                    channel = ConsoleChannel(origin = origin, label = "LAN"),
                )
                assertFalse(blocked.reachable)
            } finally {
                probeServer.shutdown()
            }

            // 2. Fail-closed loadInboxLive / loadWorkspacesLive throw when all core RPCs return 500 (UX-P0-1)
            val errServer = MockWebServer()
            errServer.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val p = request.path.orEmpty()
                    if (p.startsWith("/?token=")) {
                        return MockResponse().setResponseCode(200)
                            .addHeader("Set-Cookie", "dsh_session=ok; Path=/; HttpOnly")
                    }
                    return MockResponse().setResponseCode(500).setBody("""{"error":"down"}""")
                }
            }
            errServer.start()
            try {
                val origin = errServer.url("/").toString().trimEnd('/')
                val profile = ConsoleProfile(id = "c-err", name = "Err", origin = origin, token = "tok")
                val repo = StudioRepository(StudioRpcClient())
                assertTrue(runCatching { repo.loadInbox(profile) }.isFailure)
                assertTrue(runCatching { repo.loadWorkspaces(profile) }.isFailure)
                assertTrue(runCatching { repo.loadAssistant(profile) }.isFailure)
            } finally {
                errServer.shutdown()
            }

            // 3. Real triage.promote RPC + agent.replay log parsing (UX-P0-5 / P1-6)
            val captured = mutableMapOf<String, String>()
            withMockServer(
                handler = { path, body ->
                    captured[path] = body
                    when {
                        path.endsWith("/triage.promote") -> """{"promoted":true,"mode":"assistant","session_id":"sess-promote-1"}"""
                        path.endsWith("/agent.replay") -> """{"events":[{"seq":1,"kind":"tool","data":{"text":"Authorization: Bearer secret_token_xyz999"}}]}"""
                        else -> """{"ok":true}"""
                    }
                },
            ) { rpc, profile ->
                val repo = StudioRepository(rpc)
                val promoted = repo.promoteTriage(profile, "tri-1", "assistant")
                assertTrue(promoted.promoted)
                assertEquals("sess-promote-1", promoted.sessionId)
                val reqPayload = Json.parseToJsonElement(captured["/agent-studio-rpc/triage.promote"]!!)
                    .jsonObject["payload"]!!.jsonObject
                assertEquals("tri-1", reqPayload["triage_id"]?.jsonPrimitive?.content)
                assertEquals("assistant", reqPayload["mode"]?.jsonPrimitive?.content)

                val replay = repo.loadRunReplay(profile, "run-1")
                assertEquals(1, replay.size)
                assertFalse(replay[0].text.contains("secret_token_xyz999"))
            }
        }
    }

    @Test
    fun `Wave V1 parses race verifier verdicts, recommended winner, and calls race verify and decision card RPCs`() {
        val captured = mutableMapOf<String, String>()
        withMockServer(
            handler = { path, body ->
                captured[path] = body
                when {
                    path.endsWith("/race.list") -> """{"workspace_id":"ws-1","races":[{"race_id":"race-1","workspace_id":"ws-1","prompt":"Fix auth","status":"completed","recommended_candidate_id":"cand-2","candidates":[{"id":"cand-1","label":"Codex","backend":"codex","state":"completed","ws_ready":true,"verifier_result":{"verdict":"fail","summary":"2 tests failed","findings":["token leak"],"exit_code":1,"cost_usd":0.02,"backend":"codex"}},{"id":"cand-2","label":"Claude","backend":"claude-code","state":"completed","ws_ready":true,"verifier_result":{"verdict":"pass","summary":"All 42 tests passed","findings":[],"exit_code":0,"cost_usd":0.01,"backend":"codex"}}]}]}"""
                    path.endsWith("/race.verify") -> """{"race_id":"race-1","workspace_id":"ws-1","recommended_candidate_id":"cand-2","results":[{"candidate_id":"cand-2","verdict":"pass"}]}"""
                    path.endsWith("/race.decision_card") -> """{"race_id":"race-1","workspace_id":"ws-1","recommended_candidate_id":"cand-2","title":"竞速决策卡","summary":"推荐采纳：Claude"}"""
                    else -> """{"ok":true}"""
                }
            },
        ) { rpc, profile ->
            val races = MobileMoatOps.listRaces(rpc, profile, "ws-1")
            assertEquals(1, races.size)
            assertEquals("cand-2", races[0].recommendedCandidateId)
            assertEquals("fail", races[0].candidates[0].verifierResult?.verdict)
            assertEquals("pass", races[0].candidates[1].verifierResult?.verdict)

            val verified = MobileMoatOps.verifyRace(rpc, profile, "ws-1", "race-1", candidateId = "cand-2", backend = "codex")
            assertEquals("cand-2", verified.recommendedCandidateId)
            assertEquals(1, verified.results.size)
            val verifyPayload = Json.parseToJsonElement(captured["/agent-studio-rpc/race.verify"]!!)
                .jsonObject["payload"]!!.jsonObject
            assertEquals("race-1", verifyPayload["race_id"]?.jsonPrimitive?.content)
            assertEquals("cand-2", verifyPayload["candidate_id"]?.jsonPrimitive?.content)

            val card = MobileMoatOps.emitRaceDecisionCard(rpc, profile, "ws-1", "race-1")
            assertEquals("cand-2", card.recommendedCandidateId)
            assertTrue(card.summary.contains("Claude"))
        }
    }
}
