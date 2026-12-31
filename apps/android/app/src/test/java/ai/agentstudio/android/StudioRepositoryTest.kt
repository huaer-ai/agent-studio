package ai.agentstudio.android

import ai.agentstudio.android.data.ChatImageUpload
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.StudioRpcClient
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.test.runTest
import okhttp3.Response
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Kernel acceptance E42 (syncSseStream), E43 (manageWorkTask), E44 (sendChatPrompt):
 * Exercises StudioRepository & StudioRpcClient over a real loopback HTTP/SSE socket.
 */
class StudioRepositoryTest {
    private lateinit var server: HttpServer
    private val recordedCalls = CopyOnWriteArrayList<Pair<String, String>>()

    @Before
    fun setUp() {
        server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/") { ex ->
            val path = ex.requestURI.path
            val body = ex.requestBody.readBytes().toString(StandardCharsets.UTF_8)
            recordedCalls.add(path to body)

            when {
                path == "/" && ex.requestURI.rawQuery.orEmpty().contains("token=live_tok") -> {
                    ex.responseHeaders.add("Set-Cookie", "dsh_session=loopback_cookie; Path=/; HttpOnly")
                    sendJson(ex, 200, """{"ok":true}""")
                }
                path == "/agent-studio-events" -> {
                    ex.responseHeaders.add("Content-Type", "text/event-stream; charset=utf-8")
                    ex.sendResponseHeaders(200, 0)
                    ex.responseBody.use { out ->
                        out.write("event: snapshot\ndata: {\"runs\":[{\"run_id\":\"r9\",\"pending_approval_id\":\"a9\"}]}\n\n".toByteArray(StandardCharsets.UTF_8))
                        out.flush()
                    }
                }
                path == "/agent-studio-rpc/task.create" || path == "/agent-studio-rpc/task.update" -> {
                    sendJson(ex, 200, """{"result":{"ok":true,"value":{"task_id":"t-100"}}}""")
                }
                path == "/agent-studio-rpc/task.list" -> {
                    sendJson(
                        ex,
                        200,
                        """{"result":{"ok":true,"value":{"tasks":[{"task_id":"t-100","title":"Ship Android","status":"in_progress","priority":"high"}]}}}""",
                    )
                }
                path == "/agent-studio-rpc/session.chat.send" -> {
                    sendJson(ex, 200, """{"result":{"ok":true,"value":{"accepted":true,"image_count":1}}}""")
                }
                path == "/agent-studio-rpc/session.chat.history" -> {
                    sendJson(
                        ex,
                        200,
                        """{"result":{"ok":true,"value":{"session_id":"s-home","title":"Muse","running":false,"cursor":2,"has_more":false,"messages":[{"seq":1,"role":"user","text":"hello"}]}}}""",
                    )
                }
                else -> sendJson(ex, 404, """{"result":{"ok":false,"error":{"code":"not-found","message":"unknown"}}}""")
            }
        }
        server.start()
    }

    @After
    fun tearDown() {
        server.stop(0)
    }

    private fun sendJson(ex: com.sun.net.httpserver.HttpExchange, code: Int, json: String) {
        val bytes = json.toByteArray(StandardCharsets.UTF_8)
        ex.responseHeaders.add("Content-Type", "application/json; charset=utf-8")
        ex.sendResponseHeaders(code, bytes.size.toLong())
        ex.responseBody.use { it.write(bytes) }
    }

    private fun testProfile(): ConsoleProfile =
        ConsoleProfile(name = "Loopback", origin = "http://127.0.0.1:${server.address.port}", token = "live_tok")

    @Test
    fun e42StreamsAuthenticatedSseSnapshotEvents() = runTest {
        val rpc = StudioRpcClient()
        val profile = testProfile()
        rpc.authenticate(profile)

        val latch = CountDownLatch(1)
        var receivedData = ""
        val source = rpc.openEventStream(
            profile,
            object : EventSourceListener() {
                override fun onEvent(eventSource: EventSource, id: String?, type: String?, data: String) {
                    receivedData = data
                    latch.countDown()
                }

                override fun onFailure(eventSource: EventSource, t: Throwable?, response: Response?) {
                    latch.countDown()
                }
            },
        )
        assertTrue("Expected SSE snapshot within 5s", latch.await(5, TimeUnit.SECONDS))
        source.cancel()
        assertTrue(receivedData.contains("pending_approval_id"))
    }

    @Test
    fun e43CreatesUpdatesAndListsKanbanTasks() = runTest {
        val repo = StudioRepository(StudioRpcClient())
        val profile = testProfile()

        repo.createTask(profile, title = "Ship Android", status = "todo", priority = "high")
        repo.updateTask(profile, taskId = "t-100", status = "in_progress")
        val tasks = repo.loadTasks(profile)

        assertEquals(1, tasks.size)
        assertEquals("Ship Android", tasks.first().title)
        assertEquals("in_progress", tasks.first().status)
        assertTrue(recordedCalls.any { it.first == "/agent-studio-rpc/task.create" && it.second.contains("Ship Android") })
        assertTrue(recordedCalls.any { it.first == "/agent-studio-rpc/task.update" && it.second.contains("in_progress") })
    }

    @Test
    fun e44SendsMultimodalChatPromptAndReadsHistory() = runTest {
        val repo = StudioRepository(StudioRpcClient())
        val profile = testProfile()
        val img = ChatImageUpload(
            mediaType = "image/png",
            dataBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            name = "snap.png",
        )

        repo.sendChatPrompt(profile, sessionId = "s-home", text = "check screenshot", images = listOf(img))
        val history = repo.loadChatHistory(profile, sessionId = "s-home")

        assertEquals("Muse", history.title)
        assertEquals(1, history.messages.size)
        assertTrue(recordedCalls.any { it.first == "/agent-studio-rpc/session.chat.send" && it.second.contains("snap.png") })
    }
}
