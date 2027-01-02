package ai.agentstudio.android

import ai.agentstudio.android.data.AgentListResponse
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.ScopedCookieJar
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.data.StudioRpcException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import okhttp3.Cookie
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** Kernel acceptance E41 (I22): Origin-scoped CookieJar, token handshake & 401 single retry. */
class StudioRpcClientTest {
    private lateinit var server: MockWebServer

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun authenticatesWithTokenCookieAndUnwrapsRpcResult() = runTest {
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("Set-Cookie", "dsh_session=ok_cookie; Path=/; HttpOnly")
                .setBody("ok"),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody("""{"result":{"ok":true,"value":{"runs":[{"run_id":"r1","backend":"codex","state":"running"}]}}}"""),
        )

        val origin = server.url("/").toString().trimEnd('/')
        val profile = ConsoleProfile(name = "Test", origin = origin, token = "tok_live")
        val client = StudioRpcClient()

        val res = client.call(profile, "agent.list", deserializer = AgentListResponse.serializer())
        assertEquals(1, res.runs.size)
        assertEquals("r1", res.runs.first().runId)

        val req1 = server.takeRequest()
        assertEquals("/?token=tok_live", req1.path)
        val req2 = server.takeRequest()
        assertEquals("/agent-studio-rpc/agent.list", req2.path)
        assertTrue(req2.getHeader("Cookie").orEmpty().contains("dsh_session=ok_cookie"))
    }

    @Test
    fun reauthenticatesOnceOnExpiredCookieAndMapsDomainErrors() = runTest {
        server.enqueue(MockResponse().setResponseCode(200).addHeader("Set-Cookie", "dsh_session=s1; Path=/"))
        server.enqueue(MockResponse().setResponseCode(401).setBody("expired"))
        server.enqueue(MockResponse().setResponseCode(200).addHeader("Set-Cookie", "dsh_session=s2; Path=/"))
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody("""{"result":{"ok":false,"error":{"code":"agent-studio/owner-only-governance","message":"owner required"}}}"""),
        )

        val origin = server.url("/").toString().trimEnd('/')
        val profile = ConsoleProfile(name = "Test", origin = origin, token = "tok2")
        val client = StudioRpcClient()

        val err = runCatching {
            client.call(profile, "agent.list", deserializer = AgentListResponse.serializer())
        }.exceptionOrNull()

        assertTrue(err is StudioRpcException)
        val rpcErr = err as StudioRpcException
        assertEquals("owner-only-governance", rpcErr.code)
        assertEquals(4, server.requestCount)
    }

    @Test
    fun scopedCookieJarIsolatesCookiesBySchemeHostAndPort() {
        val jar = ScopedCookieJar()
        val urlA = "http://10.147.18.30:3091/".toHttpUrl()
        val urlB = "http://10.147.18.30:3092/".toHttpUrl()
        val urlC = "https://10.147.18.30:3091/".toHttpUrl()
        val cookie = Cookie.parse(urlA, "dsh_session=isolated; Path=/; HttpOnly")!!
        jar.saveFromResponse(urlA, listOf(cookie))

        assertEquals(1, jar.loadForRequest(urlA).size)
        assertEquals(0, jar.loadForRequest(urlB).size)
        assertEquals(0, jar.loadForRequest(urlC).size)
    }

    @Test
    fun concurrentColdStartCallsPerformSingleInitialHandshake() = runBlocking {
        val authCalls = AtomicInteger(0)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                if (path.startsWith("/?token=")) {
                    authCalls.incrementAndGet()
                    Thread.sleep(60)
                    return MockResponse()
                        .setResponseCode(200)
                        .addHeader("Set-Cookie", "dsh_session=cold_once; Path=/; HttpOnly")
                        .setBody("ok")
                }
                if (request.getHeader("Cookie").orEmpty().contains("dsh_session=cold_once")) {
                    return MockResponse()
                        .setResponseCode(200)
                        .setBody("""{"result":{"ok":true,"value":{"runs":[{"run_id":"r-cold","backend":"codex","state":"running"}]}}}""")
                }
                return MockResponse().setResponseCode(401).setBody("missing cookie")
            }
        }

        val origin = server.url("/").toString().trimEnd('/')
        val profile = ConsoleProfile(name = "Cold", origin = origin, token = "tok_cold")
        val client = StudioRpcClient()

        val results = (1..4).map {
            async(Dispatchers.IO) {
                client.call(profile, "agent.list", deserializer = AgentListResponse.serializer())
            }
        }.awaitAll()

        assertEquals(4, results.size)
        assertTrue(results.all { it.runs.firstOrNull()?.runId == "r-cold" })
        assertEquals(1, authCalls.get())
    }

    @Test
    fun concurrent401StormSerializesIntoSingleReauthenticationPerOrigin() = runBlocking {
        val concurrency = 4
        val authCalls = AtomicInteger(0)
        val staleBarrier = CountDownLatch(concurrency)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                if (path.startsWith("/?token=")) {
                    authCalls.incrementAndGet()
                    Thread.sleep(60)
                    return MockResponse()
                        .setResponseCode(200)
                        .addHeader("Set-Cookie", "dsh_session=fresh_s2; Path=/; HttpOnly")
                        .setBody("ok")
                }
                val cookie = request.getHeader("Cookie").orEmpty()
                if (cookie.contains("dsh_session=stale_s1")) {
                    staleBarrier.countDown()
                    staleBarrier.await(3, TimeUnit.SECONDS)
                    return MockResponse().setResponseCode(401).setBody("expired")
                }
                if (cookie.contains("dsh_session=fresh_s2")) {
                    return MockResponse()
                        .setResponseCode(200)
                        .setBody("""{"result":{"ok":true,"value":{"runs":[{"run_id":"r-fresh","backend":"codex","state":"running"}]}}}""")
                }
                return MockResponse().setResponseCode(401).setBody("unexpected")
            }
        }

        val origin = server.url("/").toString().trimEnd('/')
        val profile = ConsoleProfile(name = "Storm", origin = origin, token = "tok_storm")
        val client = StudioRpcClient()
        val baseUrl = "$origin/".toHttpUrl()
        val stale = Cookie.parse(baseUrl, "dsh_session=stale_s1; Path=/; HttpOnly")!!
        client.cookieJar.saveFromResponse(baseUrl, listOf(stale))

        val results = (1..concurrency).map {
            async(Dispatchers.IO) {
                client.call(profile, "agent.list", deserializer = AgentListResponse.serializer())
            }
        }.awaitAll()

        assertEquals(concurrency, results.size)
        assertTrue(results.all { it.runs.firstOrNull()?.runId == "r-fresh" })
        assertEquals(1, authCalls.get())
    }
}
